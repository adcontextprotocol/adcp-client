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
  /** Which entry or row it was, for a request with several accounts and no ID to tell them apart. */
  party?: string;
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

interface InspectedPayload {
  body: Record<string, unknown>;
  /** The seller says the call failed, so the payload proves nothing about where it was applied. */
  failed: boolean;
  /** Fields beside the AdCP payload, such as those next to an A2A `response`. They can still name an account. */
  outer?: true;
}

/** Every AdCP payload in an MCP or A2A response, whichever envelope carries it. */
function inspectedPayloads(response: unknown): InspectedPayload[] {
  if (!isPlainObject(response)) return [];
  const callFailed = response.isError === true || Boolean(response.error);
  const found: Record<string, unknown>[] = [];
  const add = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(add);
    else if (isPlainObject(value)) found.push(value);
  };
  if (isPlainObject(response.structuredContent) || Array.isArray(response.content)) {
    add(response.structuredContent);
    if (Array.isArray(response.content)) {
      for (const item of response.content) {
        if (isPlainObject(item) && typeof item.text === 'string') add(parseJson(item.text));
      }
    }
    return found.map(body => ({ body, failed: callFailed || isFailedPayload(body) }));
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
  return found.flatMap(payload => {
    const { response: inner, ...outer } = payload;
    if (!isPlainObject(inner)) return [{ body: payload, failed: callFailed || isFailedPayload(payload) }];
    const failed = callFailed || isFailedPayload(inner);
    return [
      { body: inner, failed },
      { body: outer, failed: failed || isFailedPayload(outer), outer: true as const },
    ];
  });
}

/** Fields of `core/protocol-envelope.json` and `core/version-envelope.json`, which an error carries as well. */
const ENVELOPE_FIELDS: ReadonlySet<string> = new Set([
  'adcp_error',
  'adcp_major_version',
  'adcp_version',
  'context',
  'context_id',
  'errors',
  'ext',
  'governance_context',
  'message',
  'push_notification_config',
  'replayed',
  'status',
  'success',
  'task_id',
  'timestamp',
]);

/**
 * Only an explicit failure counts. `rejected` and `canceled` are also states of
 * a media buy or creative in a successful response.
 */
function isFailedPayload(payload: Record<string, unknown>): boolean {
  if (isPlainObject(payload.adcp_error) && Object.keys(payload.adcp_error).length > 0) return true;
  if (payload.status === 'failed') return true;
  const hasData = Object.keys(payload).some(key => !ENVELOPE_FIELDS.has(key));
  return Array.isArray(payload.errors) && payload.errors.length > 0 && !hasData;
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
/** The only fields whose value identifies an account when it is as short as "BMW". */
const NAME_FIELDS = ['account_id', 'name', 'advertiser'];
/** Words an account can be named after that also mean something in every response. */
const PROTOCOL_WORDS: ReadonlySet<string> = new Set([
  'account',
  'accounts',
  'active',
  'advertiser',
  'agent',
  'brand',
  'canceled',
  'closed',
  'completed',
  'created',
  'failed',
  'operator',
  'paused',
  'pending',
  'production',
  'rejected',
  'sandbox',
  'seller',
  'submitted',
  'suspended',
  'test',
  'true',
  'false',
  'unchanged',
  'updated',
  'working',
]);
const SHARED_FIELDS: ReadonlySet<string> = new Set(['countries', 'country', 'industries']);

function stringLeaves(value: unknown, skip: ReadonlySet<string> = new Set()): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(item => stringLeaves(item, skip));
  if (!isPlainObject(value)) return [];
  return Object.entries(value).flatMap(([key, item]) => (skip.has(key) ? [] : stringLeaves(item, skip)));
}

function identifyingText(account: Record<string, unknown>): string[] {
  const addresses = stringLeaves(account).filter(text => /^[a-z][a-z0-9+.-]*:\/\/|@/i.test(text));
  const names = NAME_FIELDS.flatMap(field => stringLeaves(account[field])).filter(text => text.length > 1);
  const fields = IDENTIFYING_FIELDS.flatMap(field => stringLeaves(account[field], SHARED_FIELDS));
  return [...names, ...[...fields, ...addresses].filter(text => text.length > 3)].filter(
    text => !PROTOCOL_WORDS.has(text)
  );
}

/** The account ID in a response. The schema wants a string, but a number identifies an account as well. */
export function accountIdOf(value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

const HTTP_REFUSED: ReadonlySet<number> = new Set([400, 401, 403, 404, 405, 406, 415, 422, 429]);
/** JSON-RPC: invalid request, method not found, invalid params. The tool never ran. */
const RPC_REFUSED: ReadonlySet<unknown> = new Set([-32600, -32601, -32602]);
const FAILED_TASK_STATUSES: ReadonlySet<unknown> = new Set(['failed', 'rejected', 'canceled']);

/** An error and what caused it. */
function errorChain(error: unknown): Record<string, unknown>[] {
  const chain: Record<string, unknown>[] = [];
  for (let next = error; isPlainObject(next) && chain.length < 5; next = next.cause) chain.push(next);
  return chain;
}

/**
 * What a guard learned about the seller's accounts. A prepared run shares it with
 * every run that starts from it, so an account one of them loses stays lost.
 */
class AccountKnowledge {
  /** Left the confirmed set. They can't rejoin. */
  readonly revoked = new Set<string>();
  readonly foreign = new Map<string, string>();
  /** What each account in a response said about itself, by account ID. `''` holds accounts without one. */
  readonly text = new Map<string, Set<string>>();
  /** Accounts a request named, or a provisioning row returned. Reportable, reduced unless confirmed. */
  readonly involved = new Set<string>();
  /** Context values that came from inside an account record, with that account's ID. */
  readonly captured = new Map<string, { accountId: string; value: unknown }>();
  readonly agentHosts = new Set<string>();
  stop: string | undefined;

  absorb(other: AccountKnowledge): void {
    for (const id of other.revoked) this.revoked.add(id);
    for (const [id, reason] of other.foreign) this.foreign.set(id, reason);
    for (const [id, text] of other.text) this.text.set(id, new Set([...text, ...(this.text.get(id) ?? [])]));
    for (const id of other.involved) this.involved.add(id);
    for (const [key, capture] of other.captured) this.captured.set(key, capture);
    for (const host of other.agentHosts) this.agentHosts.add(host);
    this.stop ??= other.stop;
  }
}

/** Text evidence must hide, and text it must keep even when a hidden value is part of it. */
export interface AccountText {
  hidden: ReadonlySet<string>;
  shown: ReadonlySet<string>;
}

export class SandboxAccountGuard implements ToolCallGuard {
  /** Account bindings for the run. Other fixture types are added to the same registry. */
  readonly bindings = new FixtureBindingRegistry();
  private known = new AccountKnowledge();
  private readonly confirmed = new Set<string>();
  /** `sync_accounts` said sandbox; `list_accounts` has not confirmed it yet. */
  private readonly pending = new Set<string>();
  private readonly seeded: AccountFixture[] = [];
  private readonly authored: ReadonlySet<string>;
  private readonly reportable = new Set<string>();
  private readonly tasks = new Map<string, StartedTask>();
  private readonly seenWebhooks = new Set<string>();
  private incidents: SandboxGuardIncident[] = [];
  private problems: ProvisioningProblem[] = [];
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
    return this.known.stop;
  }

  get sellerListsAccounts(): boolean {
    return this.listsAccounts;
  }

  isConfirmed(accountId: string): boolean {
    return this.confirmed.has(accountId);
  }

  /** The seller also reported this account as something other than a sandbox account. */
  isRevoked(accountId: string): boolean {
    return this.known.revoked.has(accountId);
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
    if (strategy === 'seed') this.seeded.push(fixture);
    // A prepared account can have been revoked by an earlier run. Requests that name it are then blocked.
    if (fixture.sandbox && !this.known.revoked.has(accountId)) this.confirmed.add(accountId);
    this.reportable.add(accountId);
    this.bindings.bindAccount(binding);
  }

  /** Share what is known with the preparation this run starts from, in both directions. */
  adopt(earlier: SandboxAccountGuard): void {
    if (earlier.known === this.known) return;
    earlier.known.absorb(this.known);
    this.known = earlier.known;
  }

  /** Record that a context value was read from inside an account record. */
  noteCapture(key: string, accountId: string | undefined, value: unknown): void {
    if (accountId === undefined) this.known.captured.delete(key);
    else this.known.captured.set(key, { accountId, value });
  }

  /** Whether a context value came from an account that stays out of evidence. */
  isForeignCapture(key: string, value: unknown): boolean {
    const capture = this.known.captured.get(key);
    if (!capture || !this.isForeign(capture.accountId)) return false;
    return value === capture.value || JSON.stringify(value) === JSON.stringify(capture.value);
  }

  /** Strings and numbers captured from accounts that stay out of evidence. */
  foreignCaptures(): Set<unknown> {
    const values = new Set<unknown>();
    const collect = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(collect);
      else if (isPlainObject(value)) Object.values(value).forEach(collect);
      else if (typeof value === 'number' ? Math.abs(value) >= 10 : typeof value === 'string' && value !== '') {
        if (!PROTOCOL_WORDS.has(String(value)) && !this.isAuthored(value)) values.add(value);
      }
    };
    for (const { accountId, value } of this.known.captured.values()) if (this.isForeign(accountId)) collect(value);
    return values;
  }

  /** Account IDs evidence may show in full, only reduced, or not at all. */
  evidenceFor(accountId: string): 'full' | 'reduced' | 'omit' {
    if (this.reportable.has(accountId) && !this.known.revoked.has(accountId)) return 'full';
    // A seller's own account can have the same ID as an unresolved fixture handle.
    const named = this.known.involved.has(accountId) || this.fixtures.some(fixture => fixture.handle === accountId);
    return named ? 'reduced' : 'omit';
  }

  /** Why an omitted account is not one of the run's own, for counts in evidence. */
  exclusionReason(accountId: string): string {
    return this.known.foreign.get(accountId) ?? 'not_confirmed';
  }

  /** Whether the account belongs to somebody else and stays out of evidence. */
  isForeign(accountId: string): boolean {
    return this.known.foreign.has(accountId) && this.evidenceFor(accountId) === 'omit';
  }

  isAuthored(text: unknown): boolean {
    return typeof text === 'string' && this.authored.has(text);
  }

  /** IDs, names and other values that identify an account evidence must not show in full. */
  accountText(): AccountText {
    const hidden = new Set([...this.known.foreign.keys()].filter(id => this.isForeign(id)));
    for (const value of this.foreignCaptures()) if (typeof value === 'string') hidden.add(value);
    // An account can belong to the seller itself. Its host is in every URL the runner reports.
    const shown = new Set<string>(this.known.agentHosts);
    for (const id of this.reportable) if (this.evidenceFor(id) === 'full') shown.add(id);
    for (const [id, values] of this.known.text) {
      const evidence = id === '' ? 'omit' : this.evidenceFor(id);
      for (const value of values) {
        // A reduced record still shows its ID.
        if (evidence === 'full' || (evidence === 'reduced' && value === id)) shown.add(value);
        else hidden.add(value);
      }
    }
    for (const value of [...hidden]) if (shown.has(value) || this.authored.has(value)) hidden.delete(value);
    return { hidden, shown };
  }

  private noteText(account: Record<string, unknown>): void {
    const id = accountIdOf(account.account_id) ?? '';
    const known = this.known.text.get(id) ?? new Set<string>();
    for (const value of identifyingText(account)) known.add(value);
    this.known.text.set(id, known);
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
      if (!this.known.foreign.has(id)) this.known.foreign.set(id, 'not_confirmed');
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
    if (URL.canParse(call.agentUrl)) this.known.agentHosts.add(new URL(call.agentUrl).hostname);
    let blocked: Blocked | undefined;
    if (this.known.stop) {
      blocked = { reason: this.known.stop, expected: MISSING };
    } else {
      if (TASK_POLL_TOOLS.has(call.toolName)) args = this.addPolledAccount(call, release);
      blocked = checkRequest(call.toolName, args, release, this.policy());
    }
    if (blocked) {
      const detail = `${call.toolName} was not sent: ${blocked.reason}`;
      this.incidents.push({ kind: 'blocked', toolName: call.toolName, detail, expected: blocked.expected });
      // An ID captured from another account is not one the storyboard named.
      for (const id of accountIds(blocked.expected)) {
        if (this.isAuthored(id) || !this.known.foreign.has(id)) this.known.involved.add(id);
      }
      throw new SandboxAccountBlockedError(detail, blocked.expected);
    }
    for (const id of this.namedAccounts(call.toolName, args, release)) this.reportable.add(id);
    return args;
  }

  failed(call: GuardedToolCall, error: unknown): void {
    const chain = errorChain(error);
    for (const { data, details, body } of chain) this.noteForEvidence([data, details, body]);
    if (call.toolName !== 'sync_accounts' || call.args.dry_run === true) return;
    const status = transportHttpStatusOf(error);
    if (status !== undefined && HTTP_REFUSED.has(status)) return;
    if (chain.some(({ code }) => RPC_REFUSED.has(code))) return;
    this.reportUnknownOutcome(provisioningEntries(call.args), 'the request got no result');
  }

  after(call: GuardedToolCall, response: unknown): void {
    this.inspect(call.toolName, call.args, releaseOf(call), inspectedPayloads(response));
  }

  /** Check task results that arrived by webhook as the responses of the calls that started the tasks. */
  noteWebhooks(webhooks: readonly { id: string; body?: unknown }[]): void {
    for (const { id, body } of webhooks) {
      if (this.seenWebhooks.has(id)) continue;
      this.seenWebhooks.add(id);
      if (!isPlainObject(body)) continue;
      const { result, ...envelope } = body;
      if (typeof body.task_id !== 'string') {
        this.noteForEvidence(body);
        continue;
      }
      const failed = FAILED_TASK_STATUSES.has(body.status);
      const payloads: InspectedPayload[] = [{ body: envelope, failed, outer: true }];
      if (isPlainObject(result)) payloads.unshift({ body: result, failed: failed || isFailedPayload(result) });
      this.inspectTaskResult(this.tasks.get(body.task_id), payloads, body.task_id);
    }
  }

  private inspectTaskResult(origin: StartedTask | undefined, payloads: InspectedPayload[], taskId: string): void {
    if (origin?.toolName === 'sync_accounts' && payloads.some(({ outer }) => !outer)) {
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
    this.inspectByTool(toolName, args, release, payloads);
    if (!isUpstreamTraffic(toolName, args)) payloads.forEach(({ body }) => this.noteForEvidence(body));
  }

  private inspectByTool(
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
      for (const { body, failed, outer } of payloads) if (!failed && !outer) this.noteCapabilities(body);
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
    const ids = namedReferences(toolName, args, release).map(reference => this.confirmedAccount(reference));
    return [...new Set(ids.filter((id): id is string => id !== undefined))];
  }

  private confirmedAccount(reference: unknown): string | undefined {
    const direct = isPlainObject(reference) ? reference.account_id : undefined;
    const id =
      typeof direct === 'string'
        ? direct
        : this.seeded.find(fixture => referenceIdentifiesFixture(reference, fixture))?.handle;
    return id !== undefined && this.confirmed.has(id) ? id : undefined;
  }

  private policy(): AccountPolicy {
    const confirmedId = (value: unknown): value is string => typeof value === 'string' && this.confirmed.has(value);
    const onlyId = (value: unknown): unknown =>
      isPlainObject(value) && Object.keys(value).length === 1 ? value.account_id : undefined;
    const seededReference = (value: unknown) =>
      isPlainObject(value) &&
      value.sandbox === true &&
      this.seeded.some(
        fixture =>
          fixture.sandbox && !this.known.revoked.has(fixture.handle) && referenceIdentifiesFixture(value, fixture)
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
        this.known.foreign.set(id, 'not_sandbox');
        if (this.confirmed.has(id) || this.pending.has(id)) {
          this.revoke([id], 'list_accounts', 'list_accounts no longer reports the account as sandbox');
        }
        // A later record that says otherwise doesn't settle which one is right.
        this.known.revoked.add(id);
        continue;
      }
      const otherBrand = this.belongsToAnotherBrand(account);
      if (!this.confirmed.has(id)) this.known.foreign.set(id, otherBrand ? 'brand' : 'not_selected');
      if (failed || typeof account.account_id !== 'string') continue;
      if (this.known.revoked.has(id) || (otherBrand && !this.pending.has(id))) continue;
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
    const provisions = provisioningEntries(args);
    const answer = payloads.find(({ body }) => Array.isArray(body.accounts));
    if (!answer) {
      const answers = payloads.filter(({ outer }) => !outer);
      if (answers.length > 0 && answers.every(({ failed }) => failed)) return;
      if (args.dry_run !== true) {
        const taskId = payloads.map(({ body }) => body.task_id).find(id => typeof id === 'string');
        this.reportUnknownOutcome(provisions, 'the response has no accounts', taskId as string | undefined);
      }
      return;
    }
    const rows = agreedRows(answer.body.accounts as unknown[], payloads);
    const dryRun = args.dry_run === true && payloads.some(({ body }) => body.dry_run === true);
    const answers = (row: Record<string, unknown>, entry: Record<string, unknown>) =>
      isPlainObject(entry.account) && entry.account.account_id !== undefined
        ? rowAccountId(row) === entry.account.account_id
        : sameParties(row, isPlainObject(entry.account) ? entry.account : entry);
    if (!answer.failed && !dryRun && rows.length < requested.length) {
      const missing = provisions.filter(entry => !rows.some(({ row }) => answers(row, entry)));
      // Entries that differ only in a unit or currency look answered by each other's row.
      const unanswered = missing.length === 0 && rows.length < provisions.length ? provisions : missing;
      this.reportUnknownOutcome(unanswered, 'the response leaves out an account the request provisions');
    }
    // Once every entry has its own row, any other row is an account the request didn't ask about.
    const allAnswered = requested.every(entry => rows.some(({ row }) => answers(row, entry)));

    rows.forEach(({ row, sandbox }, index) => {
      const id = rowAccountId(row);
      const reference = isPlainObject(row.account) ? row.account : undefined;
      this.noteText(row);
      if (reference) this.noteText(reference);
      const known = id !== undefined ? this.confirmedAccount({ account_id: id }) : this.confirmedAccount(reference);
      if (known !== undefined) {
        if (sandbox === false || reference?.sandbox === false) {
          this.revoke([known], 'sync_accounts', 'sync_accounts reports the account as production');
        } else {
          this.known.involved.add(known);
        }
        return;
      }
      // A row with `account` answers a settings change, which opens nothing.
      if (reference || (allAnswered && !requested.some(entry => answers(row, entry)))) {
        if (id) this.known.foreign.set(id, sandbox === true ? 'not_selected' : 'not_sandbox');
        return;
      }
      if (id) this.known.involved.add(id);
      if (row.action === 'failed' || dryRun || provisions.length === 0) return;
      const which = { ...this.handleOf(row), party: partyOf(row, index) };
      if (sandbox !== true) {
        if (id) this.known.foreign.set(id, 'not_sandbox');
        // Another record that says otherwise doesn't settle which one is right.
        if (id && (sandbox === false || row.sandbox === true)) this.known.revoked.add(id);
        this.problems.push({
          ...(id && { accountId: id }),
          ...which,
          detail: `the seller returned ${String(row.action ?? 'an account')} without sandbox: true`,
        });
      } else if (!id) {
        if (row.status !== 'active') return;
        this.problems.push({ ...which, detail: 'the seller returned an active account without an ID' });
      } else if (this.known.revoked.has(id)) {
        this.reportContradiction(id);
      } else if (this.listsAccounts) {
        this.pending.add(id);
      } else {
        this.confirmed.add(id);
        this.reportable.add(id);
      }
    });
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

  private reportUnknownOutcome(entries: readonly Record<string, unknown>[], detail: string, taskId?: string): void {
    entries.forEach((entry, index) => {
      this.problems.push({
        ...this.handleOf(entry),
        party: partyOf(entry, index),
        ...(taskId !== undefined && { taskId }),
        detail,
      });
    });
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
      this.known.revoked.add(id);
      this.known.involved.add(id);
    }
    this.halt('revoked', toolName, `${detail}: ${ids.join(', ')}`);
  }

  private halt(kind: SandboxGuardIncident['kind'], toolName: string, detail: string): void {
    this.known.stop ??= detail;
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
      this.known.foreign.set(id, sandbox === false ? 'not_sandbox' : 'not_confirmed');
      return false;
    };
    /** `sandbox: false` with no account ID is about the account the request named, if it named only one. */
    const checkUnnamed = (sandbox: unknown): boolean => {
      if (sandbox !== false) return true;
      if (named.length === 1) revoked.add(named[0]!);
      return named.length < 2;
    };
    const checkAccount = (account: Record<string, unknown>): boolean => {
      if (accountIdOf(account.account_id) !== undefined) {
        this.noteText(account);
        return checkId(account.account_id, account.sandbox);
      }
      checkUnnamed(account.sandbox);
      if (account.sandbox === true || Object.keys(account).length === 0) return true;
      this.noteText(account);
      return false;
    };
    // Recorded upstream traffic uses account_id for a platform's own account.
    const deep = !isUpstreamTraffic(toolName, args);
    const all = (values: unknown[], check: (value: unknown) => boolean) => values.map(check).every(Boolean);
    const walkFields = (value: Record<string, unknown>): boolean =>
      all(Object.entries(value), entry => {
        const [key, item] = entry as [string, unknown];
        if (key === 'account') return walkAccount(item);
        if (key === 'context' || key === 'ext') return true;
        if (key === 'accounts' && Array.isArray(item)) return all(item, walkAccountRow);
        return walk(item);
      });
    // `account` as a string is a platform account on a deployment or destination, not an AdCP account.
    const walkAccount = (value: unknown): boolean => {
      if (Array.isArray(value)) return all(value, walkAccount);
      if (!isPlainObject(value)) return true;
      return all([checkAccount(value), !deep || walkFields(value)], Boolean);
    };
    /** A row that describes an account itself, without an ID, rather than pointing at one. */
    const walkAccountRow = (row: unknown): boolean => {
      const describes =
        isPlainObject(row) &&
        row.account_id === undefined &&
        row.account === undefined &&
        (isPlainObject(row.brand) || typeof row.operator === 'string');
      return describes ? walkAccount(row) : walk(row);
    };
    const walk = (value: unknown): boolean => {
      if (Array.isArray(value)) return all(value, walk);
      if (!isPlainObject(value)) return true;
      return all(
        [
          checkId(value.account_id, value.sandbox),
          value.account_id !== undefined || checkUnnamed(value.sandbox),
          !Array.isArray(value.account_ids) || all(value.account_ids, id => checkId(id, undefined)),
          deep ? walkFields(value) : walkAccount(value.account),
        ],
        Boolean
      );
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

/** Traffic a controller recorded on its way to an ad platform. */
function isUpstreamTraffic(toolName: string, args: Record<string, unknown>): boolean {
  return toolName === 'comply_test_controller' && args.scenario === 'query_upstream_traffic';
}

/** Entries of a `sync_accounts` request that can open an account. */
function provisioningEntries(args: Record<string, unknown>): Record<string, unknown>[] {
  return (Array.isArray(args.accounts) ? args.accounts : []).filter(
    (entry): entry is Record<string, unknown> => isPlainObject(entry) && entry.account === undefined
  );
}

function rowAccountId(row: Record<string, unknown>): string | undefined {
  return accountIdOf(row.account_id ?? (isPlainObject(row.account) ? row.account.account_id : undefined));
}

/** A name for an entry or row that has no account ID to report. */
function partyOf(entry: Record<string, unknown>, index: number): string {
  const domain = isPlainObject(entry.brand) ? entry.brand.domain : undefined;
  const names = [domain, entry.operator].filter(name => typeof name === 'string');
  return names.length > 0 ? names.join(' / ') : `entry ${index + 1}`;
}

/** Copies of one response can disagree, so a row is sandbox only when every copy of it says so. */
function agreedRows(
  accounts: unknown[],
  payloads: readonly InspectedPayload[]
): { row: Record<string, unknown>; sandbox: boolean | undefined }[] {
  const copies = payloads.flatMap(({ body }) => (Array.isArray(body.accounts) ? body.accounts : []));
  return accounts.filter(isPlainObject).map(row => {
    const same = copies.filter(isPlainObject).filter(copy => {
      const [a, b] = [rowAccountId(copy), rowAccountId(row)];
      return copy === row || (a !== undefined && b !== undefined ? a === b : sameParties(copy, row));
    });
    if (same.some(copy => copy.sandbox === false)) return { row, sandbox: false };
    return { row, sandbox: same.every(copy => copy.sandbox === true) ? true : undefined };
  });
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
