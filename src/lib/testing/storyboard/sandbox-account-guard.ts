/**
 * Blocks every request a storyboard could apply to a production account.
 *
 * A seller without `comply_test_controller` has nothing that checks a test
 * request targets a sandbox account, so in a storyboard that requires
 * `fixture_account_resolution_runner` the runner checks instead. The guard is
 * default-deny: a request goes out only when every account position in its
 * schema names an account the seller has confirmed as sandbox.
 *
 * Spec: runner-output-contract.yaml > sandbox_account_guard (DR-0041).
 */
import { activeToolCallGuard, type GuardedToolCall, type ToolCallGuard } from '../../protocols/tool-call-guard';
import { getRequestSchemaAccountPaths, getRequestSchemaEntityPaths } from '../../validation/schema-loader';
import { transportHttpStatusOf } from '../../errors';
import { FixtureBindingRegistry, type AccountBinding } from './fixture-resolution';
import {
  accountBelongsToAnotherBrand,
  isDedicatedToBrand,
  isPlainObject,
  referenceIdentifiesFixture,
  type AccountFixture,
} from './account-fixtures';

/** Thrown before dispatch. The request never reached the seller. */
export class SandboxAccountBlockedError extends Error {
  readonly name = 'SandboxAccountBlockedError';
  constructor(
    message: string,
    /** The blocked reference as sent, or `"account"` when the request names none. */
    readonly expected: unknown
  ) {
    super(message);
  }
}

export interface SandboxGuardIncident {
  kind: 'blocked' | 'response_account' | 'revoked';
  toolName: string;
  detail: string;
  expected: unknown;
}

/** An account a sandbox `sync_accounts` request may have opened outside the sandbox. */
export interface ProvisioningProblem {
  /** Absent when the seller gave no ID, or no result arrived. */
  accountId?: string;
  handle?: string;
  /** The seller is still working on the request, so its task result replaces this. */
  taskId?: string;
  detail: string;
}

interface AccountPolicy {
  confirmedReference(value: unknown): boolean;
  /** `list_accounts` may also name an account that is waiting for confirmation. */
  listFilter(value: unknown): boolean;
  accountString(value: unknown): boolean;
  controllerAccount(value: Record<string, unknown>): boolean;
  seedHandle(value: unknown): boolean;
  declaresSandbox: boolean;
}

/** The call that started an async task. Its result is checked as that call's response. */
interface StartedTask {
  toolName: string;
  args: Record<string, unknown>;
  release: string | undefined;
  /** The account reference as sent. */
  account: unknown;
}

interface Blocked {
  reason: string;
  expected: unknown;
}

const MISSING = 'account';
/** Runner probes that never send an AdCP task call. */
const READ_ONLY_PROBES: ReadonlySet<string> = new Set([
  'protected_resource_metadata',
  'oauth_auth_server_metadata',
  'assert_contribution',
  'fetch_brand_jwks',
  'assert_jwks_purpose',
]);
const TASK_POLL_TOOLS: ReadonlySet<string> = new Set(['get_task_status', 'tasks_get', 'tasks/get']);
const ACCOUNT_FREE_READS: ReadonlySet<string> = new Set([
  'list_products',
  'list_collections',
  'list_creative_formats',
  'list_transformers',
]);

export function isReadOnlyProbe(task: string): boolean {
  return READ_ONLY_PROBES.has(task);
}

/**
 * Whether a request relies on a catalog stored under an account: it names a
 * `catalog_id`, or carries a catalog without its own `items` or `url`.
 */
function usesStoredCatalog(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(usesStoredCatalog);
  if (!isPlainObject(value)) return false;
  if (value.catalog_id !== undefined) return true;
  const selfContained = (catalog: unknown) =>
    isPlainObject(catalog) && (Array.isArray(catalog.items) || typeof catalog.url === 'string');
  if (value.asset_type === 'catalog' && !selfContained(value)) return true;
  if (value.catalog !== undefined && !selfContained(value.catalog)) return true;
  return Object.values(value).some(usesStoredCatalog);
}

function isInlinePreview(args: Record<string, unknown>): boolean {
  const previews = args.requests === undefined ? [args] : args.requests;
  if (!Array.isArray(previews) || previews.length === 0) return false;
  return [args, ...previews].every(
    (preview, index) =>
      isPlainObject(preview) &&
      preview.creative_id === undefined &&
      preview.variant_id === undefined &&
      (isPlainObject(preview.creative_manifest) || (index === 0 && args.requests !== undefined))
  );
}

function mayOmitAccount(toolName: string, args: Record<string, unknown>): boolean {
  const { context: _context, ext: _ext, ...body } = args;
  if (usesStoredCatalog(body)) return false;
  if (ACCOUNT_FREE_READS.has(toolName)) return true;
  if (toolName === 'get_products') return args.buying_mode === 'wholesale' && args.refine === undefined;
  if (toolName === 'get_signals') return args.discovery_mode === 'wholesale';
  return toolName === 'preview_creative' && isInlinePreview(args);
}

function asksToLeaveSandbox(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(asksToLeaveSandbox);
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(
    ([key, item]) => (key === 'disable_sandbox' && item !== false && item !== undefined) || asksToLeaveSandbox(item)
  );
}

/** Every present value at `path`, and every object that could hold its last field but doesn't. */
function readPositions(root: unknown, path: readonly string[]): { values: unknown[]; missing: number } {
  const found = { values: [] as unknown[], missing: 0 };
  const walk = (value: unknown, index: number): void => {
    if (index === path.length) {
      found.values.push(value);
      return;
    }
    const segment = path[index]!;
    if (segment === '*') {
      if (Array.isArray(value)) value.forEach(item => walk(item, index + 1));
      return;
    }
    if (isPlainObject(value) && Object.hasOwn(value, segment) && value[segment] !== undefined) {
      walk(value[segment], index + 1);
    } else if (index === path.length - 1) {
      found.missing++;
    }
  };
  walk(root, 0);
  return found;
}

function schemaToolName(toolName: string): string {
  return toolName.replaceAll('/', '_');
}

function checkRequest(
  toolName: string,
  args: Record<string, unknown>,
  release: string | undefined,
  policy: AccountPolicy
): Blocked | undefined {
  if (asksToLeaveSandbox(args)) {
    return { reason: 'the request asks the seller to leave its sandbox', expected: 'disable_sandbox' };
  }
  if (toolName === 'get_adcp_capabilities') return undefined;
  if (toolName === 'list_accounts') {
    if (args.sandbox !== true) return { reason: 'list_accounts must set sandbox: true', expected: MISSING };
    if (args.account !== undefined && !policy.listFilter(args.account)) {
      return { reason: 'the list_accounts filter names an unconfirmed account', expected: args.account };
    }
    return undefined;
  }
  if (toolName === 'comply_test_controller') return checkControllerRequest(args, release, policy);

  const name = schemaToolName(toolName);
  const positions = getRequestSchemaAccountPaths(name, release);
  if (!positions) return { reason: `no AdCP ${release} request schema is known for this task`, expected: MISSING };
  if (toolName === 'sync_accounts') {
    const acceptsReference = positions.some(path => path.join('.') === 'accounts.*.account');
    return checkSyncAccounts(args, acceptsReference, policy);
  }

  const optional = mayOmitAccount(toolName, args);
  let named = 0;
  for (const path of positions) {
    const { values, missing } = readPositions(args, path);
    const rejected = values.find(value => !policy.confirmedReference(value));
    if (rejected !== undefined || values.includes(undefined)) {
      return { reason: `${path.join('.')} is not a confirmed sandbox account`, expected: rejected };
    }
    named += values.length;
    const required = path.at(-1) === 'account' && (path.length === 1 || path.at(-2) === '*');
    if (required && missing > 0 && !optional) {
      return { reason: `the request omits ${path.join('.')}, which its schema accepts`, expected: MISSING };
    }
  }
  // A schema that doesn't define the field can't vouch for what the seller does with it.
  if (
    args.account !== undefined &&
    !positions.some(path => path.length === 1) &&
    !policy.confirmedReference(args.account)
  ) {
    return { reason: 'account is not a confirmed sandbox account', expected: args.account };
  }
  const badString = findUnconfirmedAccountString(name, args, release, positions, policy);
  if (badString) return badString;
  if (named === 0 && !optional) {
    return {
      reason:
        positions.length === 0
          ? 'this task has no account field, so the seller could apply it to any account'
          : 'the request names no account',
      expected: MISSING,
    };
  }
  return undefined;
}

function findUnconfirmedAccountString(
  name: string,
  args: Record<string, unknown>,
  release: string | undefined,
  references: readonly (readonly string[])[],
  policy: AccountPolicy
): Blocked | undefined {
  const inReference = (path: readonly string[]) =>
    references.some(reference => reference.every((segment, index) => path[index] === segment));
  for (const { path, xEntity } of getRequestSchemaEntityPaths(name, release)) {
    if (xEntity !== 'account' || inReference(path)) continue;
    const rejected = readPositions(args, path).values.find(value => !policy.accountString(value));
    if (rejected !== undefined) {
      return { reason: `${path.join('.')} is not a confirmed sandbox account`, expected: rejected };
    }
  }
  return undefined;
}

function checkControllerRequest(
  args: Record<string, unknown>,
  release: string | undefined,
  policy: AccountPolicy
): Blocked | undefined {
  const account = args.account;
  if (!isPlainObject(account) || account.sandbox !== true) {
    return { reason: 'comply_test_controller must set account.sandbox: true', expected: account ?? MISSING };
  }
  if (!policy.controllerAccount(account)) {
    return { reason: 'comply_test_controller names an unconfirmed account', expected: account };
  }
  if (args.scenario === 'seed_account') {
    const handle = isPlainObject(args.params) ? args.params.account_id : undefined;
    return policy.seedHandle(handle)
      ? undefined
      : { reason: 'seed_account names no account fixture', expected: handle ?? MISSING };
  }
  return findUnconfirmedAccountString('comply_test_controller', args, release, [], policy);
}

function checkSyncAccounts(
  args: Record<string, unknown>,
  acceptsReference: boolean,
  policy: AccountPolicy
): Blocked | undefined {
  if (!policy.declaresSandbox) {
    return {
      reason: 'the seller does not declare account.sandbox: true, so it could open a production account',
      expected: MISSING,
    };
  }
  if (args.delete_missing !== undefined && args.delete_missing !== false) {
    return { reason: 'delete_missing deactivates accounts the request does not list', expected: 'delete_missing' };
  }
  if (args.accounts === undefined) return undefined;
  if (!Array.isArray(args.accounts)) return { reason: 'accounts must be an array', expected: MISSING };
  for (const entry of args.accounts) {
    if (!isPlainObject(entry)) return { reason: 'an accounts entry is not an object', expected: entry };
    if (entry.sandbox !== undefined && entry.sandbox !== true) {
      return { reason: 'an accounts entry does not set sandbox: true', expected: entry };
    }
    if (entry.account !== undefined) {
      if (!acceptsReference || !policy.confirmedReference(entry.account)) {
        return { reason: 'an accounts entry names an unconfirmed account', expected: entry.account };
      }
    } else if (entry.sandbox !== true) {
      return { reason: 'a provisioning entry does not set sandbox: true', expected: MISSING };
    }
  }
  return undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Every AdCP payload in an MCP or A2A response, whichever envelope carries it. */
export function responsePayloads(response: unknown): Record<string, unknown>[] {
  if (!isPlainObject(response)) return [];
  const found: Record<string, unknown>[] = [];
  const add = (value: unknown) => {
    if (isPlainObject(value)) found.push(value);
  };
  if (isPlainObject(response.structuredContent) || Array.isArray(response.content)) {
    add(response.structuredContent);
    if (Array.isArray(response.content)) {
      for (const item of response.content) {
        if (isPlainObject(item) && typeof item.text === 'string') add(parseJson(item.text));
      }
    }
    return found;
  }
  const parts = (holder: unknown) => {
    if (!isPlainObject(holder) || !Array.isArray(holder.parts)) return;
    for (const part of holder.parts) {
      if (!isPlainObject(part)) continue;
      if (part.data !== undefined) add(part.data);
      else if (typeof part.text === 'string') add(parseJson(part.text));
    }
  };
  const task = isPlainObject(response.result) ? response.result : response;
  for (const holder of [task, task.task, task.message].filter(isPlainObject)) {
    parts(holder);
    if (isPlainObject(holder.status)) parts(holder.status.message);
    if (Array.isArray(holder.artifacts)) holder.artifacts.forEach(parts);
  }
  if (found.length === 0) add(task);
  return found.map(payload => (isPlainObject(payload.response) ? payload.response : payload));
}

interface InspectedPayload {
  body: Record<string, unknown>;
  /** The seller says the call failed, so the payload proves nothing about where it was applied. */
  failed: boolean;
}

/**
 * Only an explicit failure counts. `rejected` and `canceled` are also states of
 * a media buy or creative in a successful response.
 */
function isFailedPayload(payload: Record<string, unknown>): boolean {
  if (isPlainObject(payload.adcp_error) || payload.status === 'failed') return true;
  const data = Object.keys(payload).filter(
    key => !['errors', 'context', 'ext', 'status', 'message', 'success'].includes(key)
  );
  return Array.isArray(payload.errors) && payload.errors.length > 0 && data.length === 0;
}

function inspectedPayloads(response: unknown): InspectedPayload[] {
  const failed = isPlainObject(response) && (response.isError === true || response.error !== undefined);
  return responsePayloads(response).map(body => ({ body, failed: failed || isFailedPayload(body) }));
}

/** Account references a request names, wherever its schema or a list filter puts them. */
function namedReferences(toolName: string, args: Record<string, unknown>, release: string | undefined): unknown[] {
  const positions =
    toolName === 'comply_test_controller'
      ? [['account']]
      : (getRequestSchemaAccountPaths(schemaToolName(toolName), release) ?? []);
  return positions.flatMap(path => readPositions(args, path).values);
}

/** Account fields that say whose account it is. Other fields hold values that many accounts share. */
const IDENTIFYING_FIELDS = [
  'account_id',
  'name',
  'advertiser',
  'brand',
  'operator',
  'operator_unit',
  'billing_entity',
  'billing_proxy',
];
const SHARED_FIELDS: ReadonlySet<string> = new Set(['countries', 'country', 'industries']);

function stringLeaves(value: unknown, skip: ReadonlySet<string> = new Set()): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(item => stringLeaves(item, skip));
  if (!isPlainObject(value)) return [];
  return Object.entries(value).flatMap(([key, item]) => (skip.has(key) ? [] : stringLeaves(item, skip)));
}

function identifyingText(account: Record<string, unknown>): string[] {
  const addresses = stringLeaves(account).filter(text => /^[a-z][a-z0-9+.-]*:\/\/|@/i.test(text));
  return [...IDENTIFYING_FIELDS.flatMap(field => stringLeaves(account[field], SHARED_FIELDS)), ...addresses];
}

/** The account ID in a response. The schema wants a string, but a number identifies an account as well. */
export function accountIdOf(value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

const HTTP_REFUSED: ReadonlySet<number> = new Set([400, 401, 403, 404, 405, 406, 415, 422, 429]);

export class SandboxAccountGuard implements ToolCallGuard {
  /** Account bindings for the run. Other fixture types are added to the same registry. */
  readonly bindings = new FixtureBindingRegistry();
  private readonly confirmed = new Set<string>();
  /** Left the confirmed set. They can't rejoin during the run. */
  private readonly revoked = new Set<string>();
  /** `sync_accounts` said sandbox; `list_accounts` has not confirmed it yet. */
  private readonly pending = new Set<string>();
  private readonly seeded: AccountFixture[] = [];
  private readonly foreign = new Map<string, string>();
  /** What each account in a response said about itself, by account ID. `''` holds accounts without one. */
  private readonly accountText = new Map<string, Set<string>>();
  private readonly authored: ReadonlySet<string>;
  /** Accounts a request named, or a provisioning row returned. Reportable, reduced unless confirmed. */
  private readonly involved = new Set<string>();
  private readonly reportable = new Set<string>();
  private readonly tasks = new Map<string, StartedTask>();
  /** Context keys whose value came from inside an account record, with that account's ID. */
  private readonly captured = new Map<string, string>();
  private incidents: SandboxGuardIncident[] = [];
  private problems: ProvisioningProblem[] = [];
  private stop: string | undefined;
  private declaresSandbox = false;
  private listsAccounts: boolean;

  constructor(
    readonly fixtures: readonly AccountFixture[],
    /** The storyboard. Text it authored is never treated as another account's. */
    authored: unknown,
    seller: { tools?: readonly string[]; capabilities?: unknown } = {}
  ) {
    this.authored = new Set(stringLeaves(authored));
    this.listsAccounts = seller.tools?.includes('list_accounts') === true;
    this.noteCapabilities(seller.capabilities);
  }

  /** Reason the storyboard may send nothing more, once an account turned out not to be sandbox. */
  get stopped(): string | undefined {
    return this.stop;
  }

  get sellerListsAccounts(): boolean {
    return this.listsAccounts;
  }

  isConfirmed(accountId: string): boolean {
    return this.confirmed.has(accountId);
  }

  pendingAccountIds(): string[] {
    return [...this.pending];
  }

  takeIncidents(): SandboxGuardIncident[] {
    const taken = this.incidents;
    this.incidents = [];
    return taken;
  }

  get provisioningProblems(): readonly ProvisioningProblem[] {
    return this.problems;
  }

  takeProvisioningProblems(): ProvisioningProblem[] {
    const taken = this.problems;
    this.problems = [];
    return taken;
  }

  noteSeller(seller: { tools?: readonly string[]; capabilities?: unknown }): void {
    if (seller.tools) this.listsAccounts = seller.tools.includes('list_accounts');
    if (seller.capabilities !== undefined) this.noteCapabilities(seller.capabilities);
  }

  /** Pin a resolved account fixture, so requests may name it. */
  bind(binding: AccountBinding): void {
    const { fixture, strategy, accountId } = binding;
    if (this.revoked.has(accountId)) throw new Error('the resolved account is no longer reported as sandbox');
    if (strategy === 'seed') this.seeded.push(fixture);
    if (fixture.sandbox) this.confirmed.add(accountId);
    this.reportable.add(accountId);
    this.bindings.bindAccount(binding);
  }

  /** Carry over what an earlier phase of the same run learned about accounts that are not its own. */
  adopt(earlier: SandboxAccountGuard): void {
    if (earlier === this) return;
    for (const [id, reason] of earlier.foreign) if (!this.foreign.has(id)) this.foreign.set(id, reason);
    for (const [id, text] of earlier.accountText) {
      this.accountText.set(id, new Set([...text, ...(this.accountText.get(id) ?? [])]));
    }
    for (const id of earlier.involved) this.involved.add(id);
    for (const id of earlier.revoked) this.revoked.add(id);
    for (const [key, id] of earlier.captured) this.captured.set(key, id);
  }

  /** Record that a context value was read from inside an account record. */
  noteCapture(key: string, accountId: string | undefined): void {
    if (accountId === undefined) this.captured.delete(key);
    else this.captured.set(key, accountId);
  }

  /** Whether a context value came from an account that stays out of evidence. */
  isForeignCapture(key: string): boolean {
    const id = this.captured.get(key);
    return id !== undefined && this.isForeign(id);
  }

  /** Account IDs evidence may show in full, only reduced, or not at all. */
  evidenceFor(accountId: string): 'full' | 'reduced' | 'omit' {
    if (this.reportable.has(accountId) && !this.revoked.has(accountId)) return 'full';
    // A seller's own account can have the same ID as an unresolved fixture handle.
    const named = this.involved.has(accountId) || this.fixtures.some(fixture => fixture.handle === accountId);
    return named ? 'reduced' : 'omit';
  }

  /** Why an omitted account is not one of the run's own, for counts in evidence. */
  exclusionReason(accountId: string): string {
    return this.foreign.get(accountId) ?? 'not_confirmed';
  }

  /** Whether the account belongs to somebody else and stays out of evidence. */
  isForeign(accountId: string): boolean {
    return this.foreign.has(accountId) && this.evidenceFor(accountId) === 'omit';
  }

  isAuthored(text: unknown): boolean {
    return typeof text === 'string' && this.authored.has(text);
  }

  /** IDs, names and other values that identify an account evidence must not show in full. */
  foreignAccountText(): Set<string> {
    const text = new Set([...this.foreign.keys()].filter(id => this.isForeign(id)));
    const shown = new Set<string>();
    for (const [id, values] of this.accountText) {
      const evidence = id === '' ? 'omit' : this.evidenceFor(id);
      for (const value of values) {
        // A reduced record still shows its ID.
        if (evidence === 'full' || (evidence === 'reduced' && value === id)) shown.add(value);
        else text.add(value);
      }
    }
    for (const value of [...text]) if (shown.has(value) || this.authored.has(value)) text.delete(value);
    return text;
  }

  private noteText(account: Record<string, unknown>): void {
    const id = accountIdOf(account.account_id) ?? '';
    const known = this.accountText.get(id) ?? new Set<string>();
    for (const value of identifyingText(account)) if (value.length > 3) known.add(value);
    this.accountText.set(id, known);
  }

  /**
   * Keep accounts named in `value` out of evidence unless they are the run's
   * own. For places where the seller may legitimately mention another account.
   */
  noteForEvidence(value: unknown): void {
    if (Array.isArray(value)) {
      value.forEach(item => this.noteForEvidence(item));
      return;
    }
    if (!isPlainObject(value)) return;
    const id = accountIdOf(value.account_id);
    if (id !== undefined && !this.confirmed.has(id) && !this.authored.has(id)) {
      if (!this.foreign.has(id)) this.foreign.set(id, 'not_confirmed');
      this.noteText(value);
    }
    Object.values(value).forEach(item => this.noteForEvidence(item));
  }

  /** Check a request without sending it, as if every sandbox fixture had resolved. */
  static preflight(
    fixtures: readonly AccountFixture[],
    toolName: string,
    args: Record<string, unknown>,
    release: string | undefined
  ): Blocked | undefined {
    const placeholder = (value: unknown): boolean =>
      typeof value === 'string'
        ? /\$context\.|\{\{|\$generate:/.test(value)
        : isPlainObject(value) && Object.values(value).some(placeholder);
    const reference = (value: unknown) =>
      placeholder(value) ||
      fixtures.filter(fixture => fixture.sandbox && referenceIdentifiesFixture(value, fixture)).length === 1;
    const handle = (value: unknown) => placeholder(value) || fixtures.some(fixture => fixture.handle === value);
    return checkRequest(toolName, args, release, {
      confirmedReference: reference,
      listFilter: reference,
      accountString: handle,
      controllerAccount: () => true,
      seedHandle: handle,
      declaresSandbox: true,
    });
  }

  before(call: GuardedToolCall): Record<string, unknown> {
    let args = call.args;
    const release = releaseOf(call);
    let blocked: Blocked | undefined;
    if (this.stop) {
      blocked = { reason: this.stop, expected: MISSING };
    } else {
      if (TASK_POLL_TOOLS.has(call.toolName)) args = this.addPolledAccount(call, release);
      blocked = checkRequest(call.toolName, args, release, this.policy());
    }
    if (blocked) {
      const detail = `${call.toolName} was not sent: ${blocked.reason}`;
      this.incidents.push({ kind: 'blocked', toolName: call.toolName, detail, expected: blocked.expected });
      for (const id of accountIds(blocked.expected)) this.involved.add(id);
      throw new SandboxAccountBlockedError(detail, blocked.expected);
    }
    for (const id of this.namedAccounts(call.toolName, args, release)) this.reportable.add(id);
    return args;
  }

  failed(call: GuardedToolCall, error: unknown): void {
    if (call.toolName !== 'sync_accounts' || call.args.dry_run === true) return;
    const status = transportHttpStatusOf(error);
    if (status !== undefined && HTTP_REFUSED.has(status)) return;
    this.reportUnknownOutcome(call.args, 'the request got no result');
  }

  after(call: GuardedToolCall, response: unknown): void {
    this.inspect(call.toolName, call.args, releaseOf(call), inspectedPayloads(response));
  }

  /** Check a task result that arrived by webhook as the response of the call that started the task. */
  taskCompleted(taskId: string, result: unknown, failed: boolean): void {
    const origin = this.tasks.get(taskId);
    if (!isPlainObject(result)) return;
    this.inspectTaskResult(origin, [{ body: result, failed: failed || isFailedPayload(result) }], taskId);
  }

  private inspectTaskResult(origin: StartedTask | undefined, payloads: InspectedPayload[], taskId: string): void {
    if (origin?.toolName === 'sync_accounts') {
      this.problems = this.problems.filter(problem => problem.taskId !== taskId);
    }
    this.inspect(origin?.toolName ?? 'get_task_status', origin?.args ?? {}, origin?.release, payloads);
  }

  private inspect(
    toolName: string,
    args: Record<string, unknown>,
    release: string | undefined,
    payloads: InspectedPayload[]
  ): void {
    if (TASK_POLL_TOOLS.has(toolName)) {
      const taskId = typeof args.task_id === 'string' ? args.task_id : undefined;
      const origin = taskId === undefined ? undefined : this.tasks.get(taskId);
      const results = payloads.flatMap(({ body, failed }) =>
        isPlainObject(body.result) ? [{ body: body.result, failed: failed || isFailedPayload(body.result) }] : []
      );
      if (origin && taskId !== undefined && results.length > 0) {
        this.inspectTaskResult(origin, results, taskId);
        payloads = payloads.map(({ body: { result: _checked, ...body }, failed }) => ({ body, failed }));
      }
      this.checkResponse(toolName, args, release, payloads);
      return;
    }
    if (toolName === 'get_adcp_capabilities') {
      for (const { body, failed } of payloads) if (!failed) this.noteCapabilities(body);
      return;
    }
    const account = namedReferences(toolName, args, release)[0];
    for (const { body } of payloads) {
      if (typeof body.task_id === 'string') this.tasks.set(body.task_id, { toolName, args, release, account });
    }
    if (toolName === 'list_accounts') {
      payloads.forEach(({ body, failed }) => this.noteListedAccounts(body, failed));
    } else if (toolName === 'sync_accounts') {
      this.noteSyncedAccounts(args, payloads);
    } else {
      this.checkResponse(toolName, args, release, payloads);
    }
  }

  /** Confirmed accounts a request names, by ID or by the authored reference of a seeded fixture. */
  private namedAccounts(toolName: string, args: Record<string, unknown>, release: string | undefined): string[] {
    const ids = namedReferences(toolName, args, release).map(reference => {
      const direct = isPlainObject(reference) ? reference.account_id : undefined;
      if (typeof direct === 'string') return direct;
      return this.seeded.find(fixture => referenceIdentifiesFixture(reference, fixture))?.handle;
    });
    return ids.filter((id): id is string => id !== undefined && this.confirmed.has(id));
  }

  private policy(): AccountPolicy {
    const confirmedId = (value: unknown): value is string => typeof value === 'string' && this.confirmed.has(value);
    const onlyId = (value: unknown): unknown =>
      isPlainObject(value) && Object.keys(value).length === 1 ? value.account_id : undefined;
    const seededReference = (value: unknown) =>
      isPlainObject(value) &&
      value.sandbox === true &&
      this.seeded.some(
        fixture => fixture.sandbox && !this.revoked.has(fixture.handle) && referenceIdentifiesFixture(value, fixture)
      );
    const confirmedReference = (value: unknown) => confirmedId(onlyId(value)) || seededReference(value);
    return {
      confirmedReference,
      listFilter: value => confirmedReference(value) || this.pending.has(String(onlyId(value))),
      accountString: value => confirmedId(value) || this.seeded.some(fixture => fixture.handle === value),
      controllerAccount: ({ sandbox: _sandbox, ...identity }) =>
        Object.keys(identity).length === 0 ||
        confirmedReference(identity) ||
        seededReference({ ...identity, sandbox: true }),
      seedHandle: value => this.fixtures.some(fixture => fixture.handle === value),
      declaresSandbox: this.declaresSandbox,
    };
  }

  /** `tasks/get` reads stored state, so it names the account exactly as the call that started the task did. */
  private addPolledAccount(call: GuardedToolCall, release: string | undefined): Record<string, unknown> {
    if (call.args.account !== undefined || typeof call.args.task_id !== 'string') return call.args;
    const account = this.tasks.get(call.args.task_id)?.account;
    const accepted = getRequestSchemaAccountPaths(schemaToolName(call.toolName), release);
    if (account === undefined || !accepted?.some(path => path.length === 1)) return call.args;
    return { ...call.args, account };
  }

  private noteCapabilities(capabilities: unknown): void {
    if (!isPlainObject(capabilities)) return;
    this.declaresSandbox = isPlainObject(capabilities.account) && capabilities.account.sandbox === true;
  }

  /** A failed response can still take an account's sandbox status away, but never grants it. */
  private noteListedAccounts(payload: Record<string, unknown>, failed: boolean): void {
    if (!Array.isArray(payload.accounts)) return;
    for (const account of payload.accounts) {
      if (!isPlainObject(account)) continue;
      this.noteText(account);
      const id = accountIdOf(account.account_id);
      if (id === undefined) continue;
      if (account.sandbox !== true) {
        this.foreign.set(id, 'not_sandbox');
        if (this.confirmed.has(id) || this.pending.has(id)) {
          this.revoke([id], 'list_accounts', 'list_accounts no longer reports the account as sandbox');
        }
        // A later record that says otherwise doesn't settle which one is right.
        this.revoked.add(id);
        continue;
      }
      const otherBrand = this.belongsToAnotherBrand(account);
      if (!this.confirmed.has(id)) this.foreign.set(id, otherBrand ? 'brand' : 'not_selected');
      if (failed || typeof account.account_id !== 'string') continue;
      if (this.revoked.has(id) || (otherBrand && !this.pending.has(id))) continue;
      this.confirmed.add(id);
      if (this.pending.delete(id)) this.reportable.add(id);
    }
  }

  /** Dedicated to a brand that no account fixture has, which includes a storyboard without account fixtures. */
  private belongsToAnotherBrand(account: Record<string, unknown>): boolean {
    if (this.fixtures.length > 0) return this.fixtures.every(fixture => accountBelongsToAnotherBrand(account, fixture));
    return isDedicatedToBrand(account);
  }

  private noteSyncedAccounts(args: Record<string, unknown>, payloads: InspectedPayload[]): void {
    const requested = (Array.isArray(args.accounts) ? args.accounts : []).filter(isPlainObject);
    const provisions = requested.filter(entry => entry.account === undefined);
    const answer = payloads.find(({ body }) => Array.isArray(body.accounts));
    if (!answer) {
      if (payloads.every(({ failed }) => failed) && payloads.length > 0) return;
      if (provisions.length > 0 && args.dry_run !== true) {
        const taskId = payloads.map(({ body }) => body.task_id).find(id => typeof id === 'string');
        this.reportUnknownOutcome(args, 'the response has no accounts', taskId as string | undefined);
      }
      return;
    }
    const rows = (answer.body.accounts as unknown[]).filter(isPlainObject);
    const dryRun = args.dry_run === true && payloads.some(({ body }) => body.dry_run === true);
    if (!answer.failed && !dryRun && provisions.length > 0 && rows.length < requested.length) {
      this.reportUnknownOutcome(args, 'the response leaves out an account the request provisions');
    }
    // Once every entry has its own row, any other row is an account the request didn't ask about.
    const answers = (row: Record<string, unknown>, entry: Record<string, unknown>) =>
      isPlainObject(entry.account) && entry.account.account_id !== undefined
        ? row.account_id === entry.account.account_id
        : sameParties(row, isPlainObject(entry.account) ? entry.account : entry);
    const allAnswered = requested.every(entry => rows.some(row => answers(row, entry)));

    for (const row of rows) {
      const id = accountIdOf(row.account_id);
      this.noteText(row);
      const known = id !== undefined && this.confirmed.has(id);
      if (known && row.sandbox === false) {
        this.revoke([id], 'sync_accounts', 'sync_accounts reports the account as production');
        continue;
      }
      if (allAnswered && !known && !requested.some(entry => answers(row, entry))) {
        if (id) this.foreign.set(id, row.sandbox === true ? 'not_selected' : 'not_sandbox');
        continue;
      }
      if (id) this.involved.add(id);
      if (row.action === 'failed' || dryRun || known) continue;
      if (row.sandbox !== true) {
        if (id) this.foreign.set(id, 'not_sandbox');
        this.problems.push({
          ...(id && { accountId: id }),
          ...this.handleOf(row),
          detail: `the seller returned ${String(row.action ?? 'an account')} without sandbox: true`,
        });
      } else if (!id) {
        if (row.status !== 'active') continue;
        this.problems.push({ ...this.handleOf(row), detail: 'the seller returned an active account without an ID' });
      } else if (this.revoked.has(id)) {
        this.reportContradiction(id);
      } else if (this.listsAccounts) {
        this.pending.add(id);
      } else {
        this.confirmed.add(id);
        this.reportable.add(id);
      }
    }
  }

  /** The row says the account isn't open yet, so the runner neither confirms nor uses it. */
  discardPending(accountId: string): void {
    this.pending.delete(accountId);
  }

  /** `list_accounts` never confirmed these accounts, so the provisioning result may only echo the request. */
  reportUnconfirmed(ids: readonly string[]): void {
    for (const id of ids) {
      if (!this.pending.delete(id)) continue;
      this.problems.push({
        accountId: id,
        detail: 'sync_accounts reports a sandbox account that list_accounts does not confirm',
      });
    }
  }

  private reportContradiction(accountId: string): void {
    this.problems.push({
      accountId,
      detail: 'sync_accounts reports a sandbox account that list_accounts reports as production',
    });
  }

  private reportUnknownOutcome(args: Record<string, unknown>, detail: string, taskId?: string): void {
    const entries = (Array.isArray(args.accounts) ? args.accounts : []).filter(isPlainObject);
    for (const entry of entries) {
      if (entry.account === undefined) {
        this.problems.push({ ...this.handleOf(entry), ...(taskId !== undefined && { taskId }), detail });
      }
    }
  }

  private handleOf(entry: Record<string, unknown>): { handle?: string } {
    const { brand, operator } = entry;
    const matches = this.fixtures.filter(fixture =>
      referenceIdentifiesFixture({ brand, operator, sandbox: true }, fixture)
    );
    return matches.length === 1 ? { handle: matches[0]!.handle } : {};
  }

  private revoke(ids: readonly string[], toolName: string, detail: string): void {
    for (const id of ids) {
      this.confirmed.delete(id);
      if (this.pending.delete(id)) this.reportContradiction(id);
      this.revoked.add(id);
      this.involved.add(id);
    }
    this.halt('revoked', toolName, `${detail}: ${ids.join(', ')}`);
  }

  private halt(kind: SandboxGuardIncident['kind'], toolName: string, detail: string): void {
    this.stop ??= detail;
    this.incidents.push({ kind, toolName, detail, expected: MISSING });
  }

  private checkResponse(
    toolName: string,
    args: Record<string, unknown>,
    release: string | undefined,
    payloads: InspectedPayload[]
  ): void {
    const named = this.namedAccounts(toolName, args, release);
    const seedHandle =
      args.scenario === 'seed_account' && isPlainObject(args.params) ? args.params.account_id : undefined;
    const revoked = new Set<string>();
    let unconfirmed = false;

    const checkId = (value: unknown, sandbox: unknown): boolean => {
      const id = accountIdOf(value);
      if (id === undefined || id === seedHandle) return true;
      if (sandbox === false && this.confirmed.has(id)) revoked.add(id);
      if (sandbox === true || this.confirmed.has(id)) return true;
      this.foreign.set(id, sandbox === false ? 'not_sandbox' : 'not_confirmed');
      return false;
    };
    const checkAccount = (account: Record<string, unknown>): boolean => {
      if (accountIdOf(account.account_id) !== undefined) {
        this.noteText(account);
        return checkId(account.account_id, account.sandbox);
      }
      if (account.sandbox === false) named.forEach(id => revoked.add(id));
      if (account.sandbox === true || Object.keys(account).length === 0) return true;
      this.noteText(account);
      return false;
    };
    // A controller can return traffic it recorded upstream, where account_id
    // means a platform's own account.
    const deep = toolName !== 'comply_test_controller';
    const walk = (value: unknown): boolean => {
      if (Array.isArray(value)) return value.map(walk).every(Boolean);
      if (!isPlainObject(value)) return true;
      if (value.sandbox === false && value.account_id === undefined) named.forEach(id => revoked.add(id));
      const own = [
        checkId(value.account_id, value.sandbox),
        ...(Array.isArray(value.account_ids) ? value.account_ids.map(id => checkId(id, undefined)) : []),
        // `account` as a string is a platform account on a deployment or destination, not an AdCP account.
        !isPlainObject(value.account) || checkAccount(value.account),
      ];
      if (!deep) return own.every(Boolean);
      const nested = Object.entries(value).map(([key, item]) => {
        if (key === 'account') return true;
        if (key !== 'context' && key !== 'ext') return walk(item);
        this.noteForEvidence(item);
        return true;
      });
      return [...own, ...nested].every(Boolean);
    };
    for (const { body, failed } of payloads) {
      if (!walk(body) && !failed) unconfirmed = true;
    }
    if (revoked.size > 0) this.revoke([...revoked], toolName, `${toolName} reports the account as production`);
    if (unconfirmed) {
      this.halt(
        'response_account',
        toolName,
        `${toolName} returned an account that is not a confirmed sandbox account, so the seller applied the request to another account`
      );
    }
  }
}

/** Whether a row and a provisioning entry name the same brand and operator. */
function sameParties(row: Record<string, unknown>, entry: Record<string, unknown>): boolean {
  const domain = (value: unknown) => (isPlainObject(value) ? value.domain : undefined);
  return (
    domain(row.brand) !== undefined && domain(row.brand) === domain(entry.brand) && row.operator === entry.operator
  );
}

/** The guard for the storyboard now running, when it requires account resolution. */
export function activeSandboxAccountGuard(): SandboxAccountGuard | undefined {
  const guard = activeToolCallGuard();
  return guard instanceof SandboxAccountGuard ? guard : undefined;
}

function releaseOf(call: GuardedToolCall): string | undefined {
  return typeof call.args.adcp_version === 'string' ? call.args.adcp_version : call.adcpVersion;
}

function accountIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(accountIds);
  return isPlainObject(value) && typeof value.account_id === 'string' ? [value.account_id] : [];
}
