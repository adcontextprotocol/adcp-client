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
import { isDeepStrictEqual } from 'node:util';
import { activeToolCallGuard, type GuardedToolCall, type ToolCallGuard } from '../../protocols/tool-call-guard';
import { getRequestSchemaAccountPaths, getRequestSchemaEntityPaths } from '../../validation/schema-loader';
import { transportHttpStatusOf } from '../../errors';
import { hasTerminalTaskWithDataArtifact, isAdcpOperationSuccess } from '../../utils/response-unwrapper';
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
  kind: 'blocked' | 'response_account' | 'revoked' | 'unchecked';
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

const UNOWNED_LIST = 'the run did not create the list in a confirmed sandbox account';
/** The only fields a property-list reference check sends, by task. None can point at another account. */
const REFERENCE_CHECK_FIELDS: Readonly<Record<string, readonly string[]>> = {
  get_property_list: ['list_id', 'resolve', 'pagination'],
  update_property_list: ['list_id', 'name', 'idempotency_key'],
};

/**
 * A reference check must work without an account. What stands in for one: its
 * credential was issued for a list the run created in a sandbox account, and it
 * names only such lists.
 */
function checkReferenceRequest(
  toolName: string,
  args: Record<string, unknown>,
  created: ReadonlySet<string>
): Blocked | undefined {
  const fields = Object.hasOwn(REFERENCE_CHECK_FIELDS, toolName) ? REFERENCE_CHECK_FIELDS[toolName]! : [];
  const extra = Object.keys(args).find(key => !fields.includes(key));
  if (extra !== undefined) {
    return { reason: `a property-list reference check may not send ${toolName} with ${extra}`, expected: MISSING };
  }
  if (typeof args.list_id === 'string' && created.has(args.list_id)) return undefined;
  return { reason: UNOWNED_LIST, expected: args.list_id };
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

/** The start of a JSON object, with either quote and any escaping. `{{MACRO}}` is not one. */
const OBJECT_START = /\{(?:\s|\\+[nrt])*\\*["']/;

/** Text that is JSON from the start, rather than a message with some JSON in it. */
const isSerialized = (text: string): boolean => /^\s*(?:[{"]|\[\s*[[{"])/.test(text);

/**
 * What a text result holds: the payload, JSON inside other text or inside a JSON
 * string, or an object nobody can parse, which could name any account.
 */
function readText(text: string): { payload?: unknown; quoted?: unknown; unreadable?: true } {
  const whole = parseJson(text);
  if (whole !== undefined && typeof whole !== 'string') return { payload: whole };
  const quoted = embeddedJson(whole ?? text);
  if (quoted !== undefined) return { quoted };
  return OBJECT_START.test(text) ? { unreadable: true } : {};
}

/** Not the schema's type, but it still says where the account is. */
function isProduction(sandbox: unknown): boolean {
  return sandbox === false || sandbox === 'false';
}

interface InspectedPayload {
  body: Record<string, unknown>;
  /** The seller says the call failed, so the payload proves nothing about where it was applied. */
  failed: boolean;
  /** Fields beside the AdCP payload, such as envelope metadata. They can name an account, but never confirm one. */
  outer?: true;
  /** JSON found inside other text, which can be an example. */
  quoted?: true;
  /** Not where the client takes the step's result from: metadata, history or text around the result. */
  aside?: true;
}

/**
 * An A2A 1.0 part keeps its value in `content`. The A2A client converts the
 * parts of artifacts and status messages, but not those of a task's history.
 */
function partValue(part: Record<string, unknown>): { data?: unknown; text?: unknown } {
  if (!isPlainObject(part.content)) return part;
  const { $case: kind, value } = part.content;
  return kind === 'data' ? { data: value } : kind === 'text' ? { text: value } : {};
}

/** The runner's own message. A2A 1.0 writes the role as an enum, by name or by number. */
const isUserMessage = ({ role }: Record<string, unknown>): boolean =>
  role === 'user' || role === 'ROLE_USER' || role === 1;

/** A2A 1.0 task states, by number. */
const TASK_STATES = [
  'unspecified',
  'submitted',
  'working',
  'completed',
  'failed',
  'canceled',
  'input-required',
  'rejected',
  'auth-required',
];

/** A state that says nothing. The A2A client leaves it out when it converts an A2A 0.3 task. */
const NO_TASK_STATE: ReadonlySet<unknown> = new Set([undefined, 'unknown', 'unspecified']);

/** An A2A task state as A2A 0.3 and AdCP spell it. */
function taskState(state: unknown): unknown {
  if (typeof state === 'number') return TASK_STATES[state];
  if (typeof state !== 'string') return undefined;
  return state
    .toLowerCase()
    .replace(/^task_state_/, '')
    .replaceAll('_', '-');
}

/**
 * Every AdCP payload in an MCP or A2A response, or a list of them, whichever
 * envelope carries it. `isOpen` says that an MCP result is the progress of an
 * unfinished task.
 */
function inspectedPayloads(response: unknown, isOpen = false): InspectedPayload[] {
  if (Array.isArray(response)) return response.flatMap(item => inspectedPayloads(item, isOpen));
  if (!isPlainObject(response)) return [];
  const found: Record<string, unknown>[] = [];
  const beside: Record<string, unknown>[] = [];
  const quoted: Record<string, unknown>[] = [];
  let callFailed = false;
  let unreadable = false;
  let unreadableHistory = false;
  const add = (value: unknown, to = found): void => {
    if (Array.isArray(value)) value.forEach(item => add(item, to));
    else if (isPlainObject(value)) to.push(value);
  };
  const addText = (text: string, to = found): void => {
    const read = readText(text);
    add(read.payload, to);
    // The client doesn't take this as the payload, but it can still name an account.
    add(read.quoted, quoted);
    if (to === found) unreadable ||= read.unreadable === true;
    else unreadableHistory ||= read.unreadable === true && isBrokenResult(text);
  };
  /** A message to the buyer. While the task is unfinished it can quote an example or a cut-off text. */
  const addMessage = (text: string, open: boolean): void => {
    const read = readText(text);
    add(read.payload);
    add(open ? [read.quoted].flat().filter(holdsResult) : read.quoted, quoted);
    if (!open) unreadable ||= read.unreadable === true && isBrokenResult(text);
  };
  /** Cut-off JSON where the payload should be can name any account. */
  const requireReadable = (): void => {
    if (unreadable && !callFailed && found.length === 0) throw new Error('the response is not valid JSON');
  };
  const besidePayloads = (): InspectedPayload[] => [
    ...beside.map(body => ({
      body,
      failed: callFailed || isFailedPayload(body),
      outer: true as const,
      aside: true as const,
    })),
    ...quoted.map(body => ({
      body,
      failed: callFailed || isFailedPayload(body),
      outer: true as const,
      quoted: true as const,
      aside: true as const,
    })),
  ];
  const { content, structuredContent, _meta: meta, isError, ...rest } = response;
  if (content !== undefined || structuredContent !== undefined) {
    // The client goes by `isError` alone, so an `error` beside a result doesn't make the call a failure.
    callFailed = isError === true;
    if (typeof structuredContent === 'string') addText(structuredContent);
    else add(structuredContent);
    add(meta, beside);
    for (const item of [content].flat()) {
      const readItem = (text: string) => (isOpen && !isSerialized(text) ? addMessage(text, true) : addText(text));
      if (typeof item === 'string') readItem(item);
      if (!isPlainObject(item)) continue;
      add(item._meta, beside);
      const text = isPlainObject(item.resource) ? item.resource.text : item.text;
      if (typeof text === 'string') readItem(text);
    }
    requireReadable();
    // The client passes any other field on, and takes the payload from there when it is nowhere else.
    if (!isEmpty(rest)) add(rest, found.length === 0 ? found : beside);
    return [...found.map(body => ({ body, failed: callFailed || isFailedPayload(body) })), ...besidePayloads()];
  }
  callFailed = Boolean(response.error) && !hasTerminalTaskWithDataArtifact(response);
  const parts = (holder: unknown, to = found, readMessage?: (text: string) => void) => {
    if (!isPlainObject(holder)) return;
    add(holder.metadata, beside);
    if (!Array.isArray(holder.parts)) return;
    for (const part of holder.parts.filter(isPlainObject)) {
      add(part.metadata, beside);
      const { data, text } = partValue(part);
      if (typeof data === 'string') addText(data, to);
      else if (data !== undefined) add(data, to);
      else if (typeof text === 'string') (readMessage ?? ((value: string) => addText(value, to)))(text);
    }
  };
  const task = isPlainObject(response.result) ? response.result : response;
  let open = false;
  for (const holder of [task, task.task, task.message].filter(isPlainObject)) {
    // Only a message has parts of its own.
    parts(holder, found, text => addMessage(text, false));
    parts(holder.artifact);
    if (isPlainObject(holder.status)) {
      const state = taskState(holder.status.state);
      const unfinished = OPEN_TASK_STATUSES.has(state);
      callFailed ||= FAILED_TASK_STATUSES.has(state);
      const stateless = NO_TASK_STATE.has(state);
      open ||= unfinished || stateless;
      const readMessage = unfinished || stateless ? (text: string) => addMessage(text, unfinished) : undefined;
      parts(holder.status.message, found, readMessage);
    }
    if (Array.isArray(holder.artifacts)) holder.artifacts.forEach(artifact => parts(artifact));
    if (Array.isArray(holder.history)) {
      holder.history.filter(isPlainObject).forEach(message => isUserMessage(message) || parts(message, beside));
    }
  }
  // An artifact is a result, or part of one, even before the task is finished.
  if (!open) unreadable ||= unreadableHistory;
  requireReadable();
  if (found.length === 0) add(task, isPlainObject(task.status) ? beside : found);
  const payloads = found.flatMap((payload): InspectedPayload[] => {
    const { response: inner, ...outer } = payload;
    if (!isPlainObject(inner)) return [{ body: payload, failed: callFailed || isFailedPayload(payload) }];
    const failed = callFailed || isFailedPayload(inner);
    return [
      { body: inner, failed },
      { body: outer, failed: failed || isFailedPayload(outer), outer: true },
    ];
  });
  return [...payloads, ...besidePayloads()];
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

/** Fields a seller fills in. An example of what the buyer should send doesn't have them. */
const RESULT_FIELD =
  /_(?:at|status|deliveries)$|^(?:affected_packages|media_buy|media_buy_id|media_buys|products|proposals|results?|revision|signals|valid_actions)$/;
/** Whether JSON in a message is a result, rather than an account, an error or an example. */
const holdsResult = (body: unknown): boolean =>
  isPlainObject(body) && Object.keys(body).some(key => RESULT_FIELD.test(key));

/** A value left for the buyer to fill in: `<amount>`, or `...` with more after it. */
const BLANK_VALUE = /["']\s*:\s*(?:<[^<>"']*>|\.{3}|\u2026)\s*[,}]/;
/** Whether text with broken JSON in it was a result. That has several fields. An example like `{"format": ...}` has one. */
const isBrokenResult = (text: string): boolean =>
  isSerialized(text) || (/["']\s*:[^]*["']\s*:/.test(text) && !BLANK_VALUE.test(text));

/** A task in one of these states can still succeed. Its `errors` are advisory. */
const OPEN_TASK_STATUSES: ReadonlySet<unknown> = new Set(['submitted', 'working', 'input-required', 'auth-required']);
const FAILED_TASK_STATUSES: ReadonlySet<unknown> = new Set(['failed', 'rejected', 'canceled']);

/**
 * Only an explicit failure counts. `rejected` and `canceled` are also states of
 * a media buy or creative in a successful response.
 */
function isFailedPayload(payload: Record<string, unknown>): boolean {
  const { adcp_error: error } = payload;
  if (payload.status === 'failed' || (isPlainObject(error) && typeof error.code === 'string')) return true;
  // A task that waits for credentials and reports only errors was refused.
  if (OPEN_TASK_STATUSES.has(payload.status) && payload.status !== 'auth-required') return false;
  const hasData = Object.keys(payload).some(key => !ENVELOPE_FIELDS.has(key) && key !== 'error');
  const reported =
    (typeof payload.error === 'string' && payload.error !== '') ||
    [error, payload.error, payload.errors].some(value => typeof value === 'object' && !isEmpty(value));
  return reported && !hasData;
}

/** Whether a payload is an error, or a finished task that holds one. */
const holdsError = ({ body, failed }: InspectedPayload): boolean =>
  failed || (isPlainObject(body.result) && (isFailedPayload(body.result) || !isAdcpOperationSuccess(body.result)));

/** The results a task in `status` reports, whether as data or as JSON text. */
function taskResults(result: unknown, status?: unknown, callFailed = false): InspectedPayload[] {
  const read: ReturnType<typeof readText> = typeof result === 'string' ? readText(result) : { payload: result };
  const failed = callFailed || FAILED_TASK_STATUSES.has(status);
  // Text around or instead of a result is a message while the task is still open.
  const isMessage = typeof result === 'string' && OPEN_TASK_STATUSES.has(status) && !isSerialized(result);
  if (read.unreadable && !failed && !isMessage) throw new Error('the task result is not valid JSON');
  const bodies = (value: unknown) => [value].flat().filter(isPlainObject);
  return [
    ...bodies(read.payload).map(body => ({ body, failed: failed || isFailedPayload(body) })),
    // A whole MCP result, whose payload can be in its text alone.
    ...bodies(read.payload)
      .filter(({ content }) => Array.isArray(content))
      .flatMap(({ content, structuredContent, isError }) =>
        inspectedPayloads(
          { content, structuredContent, isError: failed || isError === true },
          OPEN_TASK_STATUSES.has(status)
        )
      ),
    ...bodies(read.quoted)
      .filter(body => !isMessage || holdsResult(body))
      .map(body => ({
        body,
        failed: failed || isFailedPayload(body),
        outer: true as const,
        quoted: true as const,
      })),
  ];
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
/** A name beside an account ID rather than inside an account, as error details have it. */
const NAMING_FIELD = /^(?:account|advertiser|brand|client|customer)_?name$/i;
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
/** The fields of an account reference, and those that hold the same few words for every account. */
const REFERENCE_FIELDS: ReadonlySet<string> = new Set([
  ...['brand', 'operator', 'operator_unit', 'currency', 'timezone', 'sandbox'],
  ...['account_scope', 'action', 'billing', 'status'],
]);
const SHARED_FIELDS: ReadonlySet<string> = new Set(['countries', 'country', 'industries']);

function stringLeaves(
  value: unknown,
  skip: (key: string, item: unknown) => boolean = () => false,
  read: () => void = () => {}
): string[] {
  const leaves: string[] = [];
  const collect = (item: unknown): void => {
    read();
    if (typeof item === 'string') leaves.push(item);
    else if (Array.isArray(item)) item.forEach((inner, index) => skip(String(index), inner) || collect(inner));
    else if (isPlainObject(item))
      for (const [key, inner] of Object.entries(item)) if (!skip(key, inner)) collect(inner);
  };
  collect(value);
  return leaves;
}

const isEmpty = (value: object | null): boolean => value === null || Object.keys(value).length === 0;

function holdsNumber(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsNumber);
  if (!isPlainObject(value)) return typeof value === 'number';
  return Object.entries(value).some(([key, item]) => !isInnerAccount(key, item) && holdsNumber(item));
}

/** How many values the guard reads from the accounts in one response. Nested accounts repeat each other's. */
const MAX_ACCOUNT_VALUES = 5_000_000;

/** Whether a field says whose account it is in. */
const namesAccount = (field: string): boolean =>
  [...NAME_FIELDS, ...IDENTIFYING_FIELDS].includes(field) || NAMING_FIELD.test(field);

/** An account inside another one, which is read on its own. One with a blank ID is not. */
const isInnerAccount = (key: string, item: unknown): boolean =>
  isPlainObject(item) && (key === 'account' || accountIdsOf(item.account_id).length > 0);

function identifyingText(account: Record<string, unknown>, read?: () => void): string[] {
  const strings = stringLeaves(account, isInnerAccount, read);
  const addresses = strings.filter(text => /^[a-z][a-z0-9+.-]*:\/\/|@/i.test(text));
  const nameFields = [...NAME_FIELDS, ...Object.keys(account).filter(field => NAMING_FIELD.test(field))];
  const names = nameFields.flatMap(field => stringLeaves(account[field], isInnerAccount, read));
  const isShared = (key: string, item: unknown) => SHARED_FIELDS.has(key) || isInnerAccount(key, item);
  const fields = IDENTIFYING_FIELDS.flatMap(field => stringLeaves(account[field], isShared, read));
  return [
    ...names.filter(text => text.length > 1),
    ...[...fields, ...addresses].filter(text => text.length > 3),
  ].filter(text => !PROTOCOL_WORDS.has(text));
}

/** Whether an account object says whose account it is, in text `isOwn` doesn't know. */
export function identifiesAccount(
  account: Record<string, unknown>,
  isOwn: (text: string) => boolean,
  read?: () => void
): boolean {
  return !identifyingText(account, read).every(isOwn);
}

/** Every field of `account` in `protocol/get-adcp-capabilities-response.json`, in any release. */
const CAPABILITY_FIELDS: ReadonlySet<string> = new Set([
  'account_financials',
  'agent_onboarding',
  'authorization_endpoint',
  'change_feed',
  'identity_updates',
  'notifications',
  'require_operator_auth',
  'requests',
  'required_for_products',
  'sandbox',
  'stable_account_id',
  'supported_account_currency_modes',
  'supported_billing',
  'timezone',
]);
/**
 * `account` in a capabilities response says what the seller supports. It is not
 * anybody's account. An account to connect can have the same fields among others.
 */
const isCapabilityBlock = (account: Record<string, unknown>): boolean =>
  ['supported_billing', 'require_operator_auth', 'authorization_endpoint'].some(field => field in account) &&
  Object.keys(account).every(field => CAPABILITY_FIELDS.has(field));

/** What an example in an error message puts where an account ID belongs. */
const PLACEHOLDER_ID =
  /^(?:account_?id|example|id|integer|null|number|string|undefined|uuid|value|xxx+|\.{2,}|\u2026|<[^>]*>)$/i;
/** Also an ordinary word, which a response can use as a value or a field name. */
const isPlainWord = (id: string): boolean => /^[a-z]+$/i.test(id);

/** Account IDs in text that isn't valid JSON: a cut-off body, a Python `repr`, a message with JSON inside it. */
export function serializedAccountIds(text: string): string[] {
  const single = [...text.matchAll(/account_id\\*["']\s*:\s*(?:\\*["']([^"'\\]+)|(\d+))/gi)].map(
    match => match[1] ?? match[2]!
  );
  const lists = [...text.matchAll(/account_ids\\*["']\s*:\s*\[([^\]]*)/gi)].flatMap(match =>
    match[1]!.split(/[\s"'\\,]+/)
  );
  return [...single, ...lists].filter(id => id !== '');
}

/** The JSON value in `text`, which may have other text around it. */
export function embeddedJson(text: string): unknown {
  const [start, end] = [text.search(/[{[]/), Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'))];
  if (start < 0 || end < start) return undefined;
  const whole = parseJson(text);
  // Text that is itself a JSON string can have JSON inside it.
  if (typeof whole === 'string') return embeddedJson(whole);
  return whole ?? parseJson(text.slice(start, end + 1)) ?? parseJson(text.slice(text.indexOf('{'), end + 1));
}

/** Every account ID in an `account_id` field, which a seller can also fill with a list. */
export function accountIdsOf(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).map(accountIdOf).filter((id): id is string => id !== undefined);
}

/** The account ID in a response. The schema wants a string, but a number identifies an account as well. */
export function accountIdOf(value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

const HTTP_REFUSED: ReadonlySet<number> = new Set([400, 401, 403, 404, 405, 406, 415, 422, 429]);
/** JSON-RPC: invalid request, method not found, invalid params. The tool never ran. */
const RPC_REFUSED: ReadonlySet<unknown> = new Set([-32600, -32601, -32602]);
/**
 * The MCP client raises the same codes itself when the tool ran and its result
 * doesn't fit the tool's `outputSchema`. Only the text tells the two apart.
 */
const RESULT_REJECTED =
  /^JSON-RPC response ID mismatch for method|has an output schema but did not return|does not match the tool's output schema|Failed to validate structured content|^Response body .*response size cap|^Streamable HTTP error: Unexpected content type: |^Invalid response: missing payload/;

const UNEXPECTED_SHAPE = /^Cannot read propert(?!.*'jsonrpc')|^Cannot use 'in' operator|\.map is not a function$/;

/** Whether the client refused a result it got: one that isn't JSON, or not the shape MCP or A2A defines. */
function isUnreadableResult(error: Record<string, unknown>): boolean {
  if (error instanceof SyntaxError || Array.isArray(error.issues)) return true;
  // The A2A client reads a task's fields without checking them. A network failure is also a TypeError.
  // It reads `jsonrpc` first, so failing there means that the whole body was `null`.
  if (error instanceof TypeError && UNEXPECTED_SHAPE.test(error.message)) return true;
  return typeof error.message === 'string' && RESULT_REJECTED.test(error.message);
}

/** The `action` of a row that has an account. Any other text is the seller's own. */
const PROVISIONED: ReadonlySet<unknown> = new Set(['created', 'updated', 'unchanged']);

/** How many accounts beyond those requested are named one by one. */
const MAX_SURPLUS_REPORTS = 20;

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
  /** The seller said `sandbox: false`. A later `sandbox: true` doesn't settle which one is right. */
  readonly production = new Set<string>();
  readonly foreign = new Map<string, string>();
  /** What each account in a response said about itself, by account ID. `''` holds accounts without one. */
  readonly text = new Map<string, Set<string>>();
  /** Accounts a request named, or a provisioning row returned. Reportable, reduced unless confirmed. */
  readonly involved = new Set<string>();
  /** Subscribers a request set up on accounts whose IDs the seller hasn't returned yet, by brand and operator. */
  readonly opening = new Map<string, ReadonlySet<unknown>>();
  /** Ordinary words quoted as account IDs. They are only hidden where text presents them as one. */
  readonly quotedWords = new Set<string>();
  readonly agentHosts = new Set<string>();
  /** Property lists the run created. Every request that creates one names a confirmed account. */
  readonly createdLists = new Set<string>();
  stop: string | undefined;

  absorb(other: AccountKnowledge): void {
    for (const id of other.revoked) this.revoked.add(id);
    for (const id of other.production) this.production.add(id);
    for (const id of other.quotedWords) this.quotedWords.add(id);
    for (const [id, reason] of other.foreign) this.foreign.set(id, reason);
    for (const [id, text] of other.text) this.text.set(id, new Set([...text, ...(this.text.get(id) ?? [])]));
    for (const id of other.involved) this.involved.add(id);
    for (const [parties, subscribers] of other.opening) this.opening.set(parties, subscribers);
    for (const host of other.agentHosts) this.agentHosts.add(host);
    for (const id of other.createdLists) this.createdLists.add(id);
    this.stop ??= other.stop;
  }
}

interface ReceivedWebhook {
  id: string;
  body?: unknown;
  raw_body?: string;
}

/** How many events a webhook can wrap in each other. Each one is checked whole. */
const MAX_EVENT_DEPTH = 8;

/** What a webhook body holds that the receiver did not parse as JSON. */
function readBody(raw: string): string[] {
  // Compressed or otherwise encoded.
  if (raw.includes('\ufffd')) throw new Error('the webhook body is not text');
  return /^[\w.-]+=/.test(raw) ? [...new URLSearchParams(raw).values()] : [raw];
}

/** Text evidence must hide, and text it must keep even when a hidden value is part of it. */
export interface AccountText {
  hidden: ReadonlySet<string>;
  /** Which of the hidden texts are account IDs. */
  ids: ReadonlySet<string>;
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
  /** Context values that came from inside an account record. A key can be captured more than once. */
  private readonly captured: { key: string; accountId: string; value: unknown }[] = [];
  /** The brand of each account a `sync_accounts` step put in `context.account`. */
  private readonly inheritedBrands = new Map<string, Record<string, unknown>>();
  private readonly tasks = new Map<string, StartedTask>();
  private readonly seenWebhooks = new Set<string>();
  private droppedWebhooks = 0;
  /** A response was too much to read to the end, so it can hold accounts that evidence doesn't recognise. */
  private stoppedReading = false;
  /** `account` in the seller's latest capabilities. */
  private accountCapabilities: Record<string, unknown> | undefined;
  private otherAccountInError = false;
  private incidents: SandboxGuardIncident[] = [];
  private problems: ProvisioningProblem[] = [];
  private declaresSandbox = false;
  private listsAccounts: boolean;
  /** Values that may still be read from the accounts in the current response. */
  private valuesLeft = MAX_ACCOUNT_VALUES;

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

  /** Whether evidence can show accounts the guard never got to. */
  get missesAccounts(): boolean {
    return this.stoppedReading;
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

  /** Why a property-list reference check may not contact the agent at all, even to open its session. */
  blockReferenceCheck(listIds: readonly string[]): string | undefined {
    if (this.known.stop) return this.known.stop;
    const expected = listIds.find(id => !this.known.createdLists.has(id));
    if (expected === undefined) return undefined;
    this.incidents.push({
      kind: 'blocked',
      toolName: 'get_property_list',
      detail: `property_list_reference was not sent: ${UNOWNED_LIST}`,
      expected,
    });
    return UNOWNED_LIST;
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

  /** Remember the brand of an account reference that is replaced by the account's ID. */
  noteInheritedBrand(accountId: string, reference: unknown): void {
    if (!isPlainObject(reference) || !isPlainObject(reference.brand)) return;
    const { countries: _countries, ...brand } = reference.brand;
    this.inheritedBrands.set(accountId, brand);
  }

  inheritedBrand(accountId: unknown): Record<string, unknown> | undefined {
    return typeof accountId === 'string' ? this.inheritedBrands.get(accountId) : undefined;
  }

  /** Record that a context value was read from inside an account record. */
  noteCapture(key: string, accountId: string | undefined, value: unknown): void {
    if (accountId !== undefined) this.captured.push({ key, accountId, value });
  }

  /** Whether a context value came from an account that stays out of evidence. */
  isForeignCapture(key: string, value: unknown): boolean {
    return this.captured.some(
      capture =>
        capture.key === key &&
        this.isForeign(capture.accountId) &&
        (value === capture.value || JSON.stringify(value) === JSON.stringify(capture.value))
    );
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
    for (const { accountId, value } of this.captured) if (this.isForeign(accountId)) collect(value);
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

  /** Whether `text` holds a serialized record of an account whose ID is an ordinary word. */
  quotesAccountWord(text: string): boolean {
    if (this.known.quotedWords.size === 0 || !/account/i.test(text)) return false;
    return serializedAccountIds(text).some(
      id => this.known.quotedWords.has(id) && !this.confirmed.has(id) && !this.authored.has(id)
    );
  }

  /** Whether a response to this step's own calls was an error about an account that isn't the run's own. */
  takeOtherAccountInError(): boolean {
    const named = this.otherAccountInError;
    this.otherAccountInError = false;
    return named;
  }

  isAuthored(text: unknown): boolean {
    return typeof text === 'string' && this.authored.has(text);
  }

  /** IDs, names and other values that identify an account evidence must not show in full. */
  accountText(): AccountText {
    const ids = new Set([...this.known.foreign.keys()].filter(id => this.isForeign(id)));
    const hidden = new Set(ids);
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
    for (const value of [...hidden])
      if (shown.has(value) || this.authored.has(value) || PROTOCOL_WORDS.has(value)) hidden.delete(value);
    return { hidden, ids, shown };
  }

  /** Whether an account reference without an ID can be shown: it is ours, and nothing in it could be somebody else's. */
  isOwnReference(account: Record<string, unknown>): boolean {
    if (this.isCapabilities(account)) return true;
    if (isPlainObject(account.brand) && this.isAuthored(account.brand.domain)) return true;
    // Evidence asks about an account inside this one on its own.
    const fields = Object.entries(account).filter(
      ([field, value]) => !REFERENCE_FIELDS.has(field) && !isInnerAccount(field, value)
    );
    const known = fields.every(([, value]) => stringLeaves(value, isInnerAccount).every(text => this.isAuthored(text)));
    return known && !fields.some(([, value]) => holdsNumber(value)) && this.isOwnAccount(account);
  }

  /** Whether this is what the seller supports for accounts. In its own capabilities it can add fields to the schema's. */
  private isCapabilities(account: Record<string, unknown>): boolean {
    return isCapabilityBlock(account) || isDeepStrictEqual(account, this.accountCapabilities);
  }

  /** Whether an account without an ID is one the storyboard describes. */
  private isOwnAccount(account: Record<string, unknown>, read?: () => void): boolean {
    if (this.isCapabilities(account)) return true;
    if (isPlainObject(account.brand) && this.isAuthored(account.brand.domain)) return true;
    return !identifiesAccount(account, text => this.isAuthored(text), read);
  }

  private readonly countRead = (): void => {
    if (--this.valuesLeft < 0) throw new RangeError('the response repeats too many accounts');
  };

  private noteText(account: Record<string, unknown>, holds = (_text: string): boolean => true): void {
    const id = accountIdOf(account.account_id) ?? '';
    const known = this.known.text.get(id) ?? new Set<string>();
    for (const value of identifyingText(account, this.countRead)) if (holds(value)) known.add(value);
    this.known.text.set(id, known);
  }

  /**
   * Keep accounts named in `value` out of evidence unless they are the run's
   * own. For places where the seller may legitimately mention another account.
   * `quote` is the text that `value` was found in.
   */
  noteForEvidence(value: unknown, quote?: string): void {
    if (Array.isArray(value)) {
      value.forEach(item => this.noteForEvidence(item, quote));
      return;
    }
    if (typeof value === 'string') {
      this.noteSerialized(value);
      return;
    }
    if (!isPlainObject(value)) return;
    const others = accountIdsOf(value.account_id).filter(id => this.noteOther(id, quote));
    const [other] = others;
    if (other !== undefined) {
      // Around an ID that is only a word, "Display" or "agency" is as likely part of an example.
      if (this.known.foreign.has(other)) this.noteText({ ...value, account_id: other });
      else this.noteText({ ...value, account_id: undefined }, text => !isPlainWord(text));
    }
    if (Array.isArray(value.account_ids)) accountIdsOf(value.account_ids).forEach(id => this.noteOther(id, quote));
    const { account } = value;
    if (isPlainObject(account) && account.account_id === undefined && !this.isOwnAccount(account, this.countRead)) {
      this.noteText(account, text => quote === undefined || !isPlainWord(text));
    }
    Object.values(value).forEach(item => this.noteForEvidence(item, quote));
  }

  /** Keep an account out of evidence unless it is one of the run's own. Returns whether it is somebody else's. */
  private noteOther(id: string, quote?: string): boolean {
    if (this.confirmed.has(id) || this.authored.has(id)) return false;
    if (quote !== undefined && PLACEHOLDER_ID.test(id)) return false;
    if (quote !== undefined && isPlainWord(id) && !this.known.foreign.has(id)) {
      // Not enough to look for the word everywhere.
      this.known.quotedWords.add(id);
      return true;
    }
    if (!this.known.foreign.has(id)) this.known.foreign.set(id, 'not_confirmed');
    return true;
  }

  /** Whether `value` names an account that is neither ours nor marked as sandbox. `quote` is as in `noteForEvidence`. */
  private namesOther(value: unknown, quote?: string): boolean {
    const isOther = (id: string, sandbox?: unknown): boolean => {
      if (this.confirmed.has(id) || this.authored.has(id)) return false;
      if (quote !== undefined && PLACEHOLDER_ID.test(id)) return false;
      return sandbox !== true || this.known.production.has(id);
    };
    if (Array.isArray(value)) return value.some(item => this.namesOther(item, quote));
    if (typeof value === 'string') {
      if (!/account/i.test(value)) return false;
      const parsed = embeddedJson(value);
      if (parsed !== undefined) return typeof parsed === 'object' && this.namesOther(parsed, value);
      return serializedAccountIds(value).some(id => !PLACEHOLDER_ID.test(id) && isOther(id));
    }
    if (!isPlainObject(value)) return false;
    const unnamed = [value.account, value.accounts].flat().filter(isPlainObject);
    return (
      accountIdsOf(value.account_id).some(id => isOther(id, value.sandbox)) ||
      (Array.isArray(value.account_ids) && accountIdsOf(value.account_ids).some(id => isOther(id))) ||
      unnamed.some(
        account =>
          rowAccountId(account) === undefined && account.sandbox !== true && !this.isOwnAccount(account, this.countRead)
      ) ||
      Object.entries(value).some(([key, item]) => key !== 'context' && key !== 'ext' && this.namesOther(item, quote))
    );
  }

  private noteSerialized(text: string): void {
    if (!/account/i.test(text)) return;
    const parsed = embeddedJson(text);
    if (parsed === undefined) serializedAccountIds(text).forEach(id => this.noteOther(id, text));
    else if (typeof parsed === 'object') this.noteForEvidence(parsed, text);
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
    } else if (call.issuedListCredential) {
      blocked = checkReferenceRequest(call.toolName, args, this.known.createdLists);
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
    if (call.toolName === 'sync_accounts' && args.dry_run !== true) this.noteOpening(provisioningEntries(args));
    return args;
  }

  failed(call: GuardedToolCall, error: unknown): void {
    const chain = errorChain(error);
    for (const { data, details, body, message } of chain) {
      this.checked(call, () => {
        this.noteForEvidence([data, details, body, message]);
        this.otherAccountInError ||= this.namesOther([data, details, body, message]);
      });
    }
    const status = transportHttpStatusOf(error);
    // The client also fails to parse the page or text an HTTP error comes with. That is not a result.
    const rejected = (status === undefined || status < 400) && chain.some(isUnreadableResult);
    if (rejected) this.haltUnchecked(call.toolName);
    if (call.toolName !== 'sync_accounts' || call.args.dry_run === true) return;
    if (status !== undefined && HTTP_REFUSED.has(status)) return;
    if (!rejected && chain.some(({ code }) => RPC_REFUSED.has(code))) return;
    this.reportUnknownOutcome(provisioningEntries(call.args), 'the request got no result');
  }

  /** Keep other accounts in the reply to a raw probe out of evidence. */
  noteReply(call: GuardedToolCall, body: unknown): void {
    this.checked(call, () => this.noteForEvidence(body));
  }

  after(call: GuardedToolCall, response: unknown): void {
    const upstream = isUpstreamTraffic(call.toolName, call.args);
    const done = this.checked(call, () => {
      const payloads = inspectedPayloads(response);
      this.inspectByTool(call.toolName, call.args, releaseOf(call), payloads);
      // The step reads its values from the result, not from an old error in the history or in a message.
      const results = payloads.filter(({ aside }) => !aside);
      // The client also takes a payload with data in it for an error, for example one with `success: false`.
      const refused = results.some(({ body }) => !isAdcpOperationSuccess(body, call.toolName, releaseOf(call)));
      if (!upstream && (refused || (results.length > 0 ? results : payloads).some(holdsError))) {
        this.otherAccountInError ||= this.namesOther(response);
      }
    });
    // Also when that failed: the runner's error can quote a response it could not read.
    if (!upstream) this.checked(call, () => this.noteForEvidence(response));
    if (!done && call.toolName === 'sync_accounts' && call.args.dry_run !== true) {
      this.reportUnknownOutcome(provisioningEntries(call.args), 'the response could not be checked');
    }
  }

  /** A response the guard can't read could name any account, so it stops the run like one that does. */
  private checked(call: { toolName: string }, check: () => void): boolean {
    this.valuesLeft = MAX_ACCOUNT_VALUES;
    try {
      check();
      return true;
    } catch (error) {
      // As when a response is nested too deeply for the stack.
      this.stoppedReading ||= error instanceof RangeError;
      this.haltUnchecked(call.toolName);
      return false;
    }
  }

  private haltUnchecked(toolName: string): void {
    const detail = `the runner could not check which account the ${toolName} response is about`;
    if (this.incidents.some(incident => incident.detail === detail)) return;
    this.halt('unchecked', toolName, detail);
  }

  /**
   * Check task results that arrived by webhook as the responses of the calls
   * that started the tasks. The receiver keeps a limited number, so a result
   * among the `dropped` ones could name any account.
   */
  noteWebhooks(webhooks: readonly ReceivedWebhook[], dropped = 0): void {
    if (dropped > this.droppedWebhooks) {
      this.droppedWebhooks = dropped;
      this.haltUnchecked('webhook');
    }
    for (const { id, body, raw_body: raw } of webhooks) {
      if (this.seenWebhooks.has(id)) continue;
      this.seenWebhooks.add(id);
      this.checked({ toolName: 'webhook' }, () => {
        for (const sent of body === undefined && raw ? readBody(raw) : [body]) {
          this.noteForEvidence(sent);
          for (const { body: event } of taskResults(sent)) {
            if (event.type === 'webhook.challenge') this.checkChallenge(event);
            this.noteTaskEvent(event);
          }
        }
      });
    }
  }

  /** The webhook this step takes the result of its task from. */
  noteCompletion(webhook: ReceivedWebhook): void {
    this.noteWebhooks([webhook]);
    const { body } = webhook;
    if (!isPlainObject(body) || !holdsError({ body, failed: false })) return;
    this.checked({ toolName: 'webhook' }, () => {
      this.otherAccountInError ||= this.namesOther(body);
    });
  }

  /** The account a proof-of-control challenge is for: the seller sends that account's events to this run. */
  private checkChallenge(challenge: Record<string, unknown>): void {
    const id = accountIdOf(challenge.account_id);
    if (id === undefined || this.confirmed.has(id) || this.pending.has(id) || this.known.involved.has(id)) return;
    // The seller can send it before it returns the ID of the account, or refuse the account afterwards.
    const isOpening = [...this.known.opening.values()].some(ids => ids.has(challenge.subscriber_id));
    if (isOpening && !this.known.revoked.has(id) && !this.known.production.has(id)) return;
    this.halt(
      'response_account',
      'webhook',
      'a webhook challenge names an account that is not a confirmed sandbox account'
    );
  }

  private noteOpening(entries: readonly Record<string, unknown>[]): void {
    for (const entry of entries) {
      const configs = [entry.notification_configs].flat().filter(isPlainObject);
      if (configs.length === 0) continue;
      const parties = partiesOf(entry) ?? '';
      const subscribers = configs.map(config => config.subscriber_id).filter(id => typeof id === 'string');
      this.known.opening.set(parties, new Set([...(this.known.opening.get(parties) ?? []), ...subscribers]));
    }
  }

  private noteTaskEvent(event: Record<string, unknown>, depth = 0): void {
    if (depth > MAX_EVENT_DEPTH) throw new RangeError('the webhook nests too many events');
    const { payload } = event;
    const inner = isPlainObject(payload) && payload.$case !== undefined ? payload.value : payload;
    const wrapped = [event.task, event.statusUpdate, event.artifactUpdate, event.message, inner].filter(isPlainObject);
    // A2A 1.0 wraps each kind of event in a field of its own.
    wrapped.forEach(item => this.noteTaskEvent(item, depth + 1));
    const holdsParts = [event.artifacts, event.parts].some(Array.isArray);
    if (isPlainObject(event.status) || isPlainObject(event.artifact) || holdsParts) {
      // An A2A task, update or message, rather than AdCP's own envelope.
      const state = isPlainObject(event.status) ? taskState(event.status.state) : undefined;
      this.inspectTaskResult(inspectedPayloads({ result: event }), accountIdOf(event.taskId ?? event.id), state);
      return;
    }
    const { result, ...envelope } = event;
    const taskId = accountIdOf(event.task_id);
    const failed = FAILED_TASK_STATUSES.has(event.status);
    const results = taskResults(result, event.status);
    // A notification about something other than a task can name whatever account it is for.
    if (taskId === undefined && results.length === 0) return;
    this.inspectTaskResult([...results, { body: envelope, failed, outer: true }], taskId, event.status);
  }

  private inspectTaskResult(payloads: InspectedPayload[], taskId: string | undefined, state: unknown): void {
    let origin = taskId === undefined ? undefined : this.tasks.get(taskId);
    if (origin?.toolName === 'sync_accounts') {
      // A progress update says nothing about the accounts. An update without a state is one unless it has them.
      const answers = ({ body, outer, failed }: InspectedPayload) =>
        failed || (!outer && (state !== undefined || Array.isArray(body.accounts)));
      if (!OPEN_TASK_STATUSES.has(state) && payloads.some(answers)) {
        this.problems = this.problems.filter(problem => problem.taskId !== taskId);
      } else {
        origin = undefined;
      }
    }
    this.inspectByTool(origin?.toolName ?? 'get_task_status', origin?.args ?? {}, origin?.release, payloads);
  }

  private inspectByTool(
    toolName: string,
    args: Record<string, unknown>,
    release: string | undefined,
    payloads: InspectedPayload[]
  ): void {
    if (TASK_POLL_TOOLS.has(toolName)) {
      const taskId = typeof args.task_id === 'string' ? args.task_id : undefined;
      payloads = payloads.map(payload => ({
        ...payload,
        failed: payload.failed || FAILED_TASK_STATUSES.has(payload.body.status),
      }));
      const results = payloads.flatMap(({ body, failed }) => [
        ...taskResults(body.result, body.status, failed),
        // A task can fail without a result.
        ...(FAILED_TASK_STATUSES.has(body.status) ? [{ body: {}, failed: true }] : []),
      ]);
      if (taskId !== undefined && this.tasks.has(taskId) && results.length > 0) {
        this.inspectTaskResult(results, taskId, payloads.find(({ body }) => body.status !== undefined)?.body.status);
        payloads = payloads.map(({ body: { result: _checked, ...body }, ...payload }) => ({ ...payload, body }));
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
      payloads.forEach(({ body, failed, outer }) => this.noteListedAccounts(body, failed || outer === true));
    } else if (toolName === 'sync_accounts') {
      this.noteSyncedAccounts(args, payloads);
    } else {
      this.checkResponse(toolName, args, release, payloads);
      if (toolName === 'create_property_list' && !this.known.stop) {
        for (const { body, failed, outer } of payloads) {
          const id = isPlainObject(body.list) ? body.list.list_id : undefined;
          if (!failed && !outer && typeof id === 'string') this.known.createdLists.add(id);
        }
      }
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
    const { account } = capabilities;
    this.declaresSandbox = isPlainObject(account) && account.sandbox === true;
    if (isPlainObject(account) && !Object.keys(account).some(namesAccount)) this.accountCapabilities = account;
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
        if (isProduction(account.sandbox)) this.known.production.add(id);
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
    const answer = payloads.find(({ body, outer }) => !outer && Array.isArray(body.accounts));
    if (!answer) {
      const inner = payloads.filter(({ outer }) => !outer);
      // A task can fail without a result. Only its envelope says so.
      const answers = inner.length > 0 ? inner : payloads;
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
    if (!answer.failed && !dryRun) {
      const unanswered = unansweredEntries(
        provisions,
        rows.map(({ row }) => row).filter(row => !isPlainObject(row.account)),
        answers
      );
      this.reportUnknownOutcome(unanswered, 'the response leaves out an account the request provisions');
    }
    // The seller can spell the parties its own way. When every entry has a row and every row an ID, no account is
    // still being opened. A row without one can be for an account that waits for approval.
    const allOpened = rows.length >= requested.length && rows.every(({ row }) => rowAccountId(row) !== undefined);
    for (const [parties, entries] of groupBy(provisions, entry => partiesOf(entry) ?? '')) {
      const opened = rows.filter(({ row }) => rowAccountId(row) !== undefined && answers(row, entries[0]!));
      if (allOpened || opened.length >= entries.length) this.known.opening.delete(parties);
    }
    // Once every entry has its own row, any other row is an account the request didn't ask about.
    const allAnswered = requested.every(entry => rows.some(({ row }) => answers(row, entry)));

    // One entry opens at most one account. Without a limit a single response could ask for thousands of lookups.
    let openings = provisions.length;
    const surplus: string[] = [];
    const answersFirst = [...rows].sort(
      (a, b) =>
        Number(provisions.some(entry => answers(b.row, entry))) -
        Number(provisions.some(entry => answers(a.row, entry)))
    );
    answersFirst.forEach(({ row, sandbox }, index) => {
      const id = rowAccountId(row);
      const reference = isPlainObject(row.account) ? row.account : undefined;
      this.noteText(row);
      if (reference) this.noteText(reference);
      const known = id !== undefined ? this.confirmedAccount({ account_id: id }) : this.confirmedAccount(reference);
      if (known !== undefined) {
        if (sandbox === false || isProduction(reference?.sandbox)) {
          this.revoke([known], 'sync_accounts', 'sync_accounts reports the account as production');
        } else {
          this.known.involved.add(known);
        }
        return;
      }
      // A row with `account` answers a settings change, which opens nothing.
      if (reference || (allAnswered && !requested.some(entry => answers(row, entry)))) {
        if (id && (sandbox === false || isProduction(reference?.sandbox))) this.known.production.add(id);
        if (id) this.known.foreign.set(id, sandbox === true ? 'not_selected' : 'not_sandbox');
        return;
      }
      if (id) this.known.involved.add(id);
      if (row.action === 'failed' || dryRun || provisions.length === 0) return;
      const which = { ...this.handleOf(row), party: partyOf(row, index) };
      if (sandbox !== true) {
        if (id) this.known.foreign.set(id, 'not_sandbox');
        if (id && sandbox === false) this.known.production.add(id);
        // Another record that says otherwise doesn't settle which one is right.
        if (id && (sandbox === false || row.sandbox === true)) this.known.revoked.add(id);
        this.problems.push({
          ...(id && { accountId: id }),
          ...which,
          detail: `the seller returned ${PROVISIONED.has(row.action) ? String(row.action) : 'an account'} without sandbox: true`,
        });
      } else if (!id) {
        if (row.status !== 'active') return;
        this.problems.push({ ...which, detail: 'the seller returned an active account without an ID' });
      } else if (this.known.revoked.has(id)) {
        this.reportContradiction(id);
      } else if (openings-- <= 0) {
        surplus.push(id);
      } else if (this.listsAccounts) {
        this.pending.add(id);
      } else {
        this.confirmed.add(id);
        this.reportable.add(id);
      }
    });
    this.reportSurplus(surplus);
  }

  /** More accounts than the request has entries. They are reported, but not looked up or used. */
  private reportSurplus(ids: readonly string[]): void {
    const detail = 'the seller returned more accounts than the request provisions';
    for (const accountId of ids.slice(0, MAX_SURPLUS_REPORTS)) this.problems.push({ accountId, detail });
    const rest = ids.length - MAX_SURPLUS_REPORTS;
    if (rest > 0) this.problems.push({ party: `${rest} more accounts`, detail });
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
    // Seeding confirms the handle only when the call succeeds, so it isn't among `named` yet.
    const seeding = this.fixtures.find(({ handle, sandbox }) => sandbox && handle === seedHandle)?.handle;
    const revoked = new Set<string>();
    let unconfirmed = false;
    let isQuoted = false;

    const checkId = (value: unknown, sandbox: unknown): boolean => {
      const id = accountIdOf(value);
      if (id !== undefined && isProduction(sandbox) && (id === seeding || this.confirmed.has(id))) revoked.add(id);
      if (id === undefined || id === seedHandle || this.confirmed.has(id)) return true;
      if (isQuoted && PLACEHOLDER_ID.test(id)) return true;
      if (sandbox === true && !this.known.production.has(id)) return true;
      if (isProduction(sandbox)) this.known.production.add(id);
      this.known.foreign.set(id, isProduction(sandbox) ? 'not_sandbox' : 'not_confirmed');
      return false;
    };
    /** `sandbox: false` with no account ID is about the account the request named, if it named only one. */
    const checkUnnamed = (sandbox: unknown): boolean => {
      if (!isProduction(sandbox)) return true;
      if (named.length === 1) revoked.add(named[0]!);
      else if (named.length === 0 && seeding !== undefined) revoked.add(seeding);
      return named.length < 2;
    };
    const checkAccount = (account: Record<string, unknown>): boolean => {
      if (accountIdOf(account.account_id) !== undefined) {
        this.noteText(account);
        return checkId(account.account_id, account.sandbox);
      }
      checkUnnamed(account.sandbox);
      if (Object.keys(account).length === 0) return true;
      const ours = account.sandbox === true && this.isOwnAccount(account, this.countRead);
      if (!ours) this.noteText(account);
      return account.sandbox === true;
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
        // A map of accounts by ID.
        if (key === 'accounts' && isPlainObject(item)) return all(Object.values(item), walkAccount);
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
          all(accountIdsOf(value.account_id), id => checkId(id, value.sandbox)),
          accountIdsOf(value.account_id).length > 0 || checkUnnamed(value.sandbox),
          !Array.isArray(value.account_ids) || all(value.account_ids, id => checkId(id, undefined)),
          deep ? walkFields(value) : walkAccount(value.account),
        ],
        Boolean
      );
    };
    for (const { body, failed, quoted } of payloads) {
      isQuoted = quoted === true;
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

/**
 * Copies of one response can disagree, so a row is sandbox only when every copy
 * of it says so. A copy without an ID is matched by brand and operator, unless
 * another row has the same ones. A failed row opened nothing, so it says nothing
 * about the others.
 */
function agreedRows(
  accounts: unknown[],
  payloads: readonly InspectedPayload[]
): { row: Record<string, unknown>; sandbox: SandboxVerdict }[] {
  const lists = payloads
    .map(({ body }) => body.accounts)
    .filter(Array.isArray)
    .map(list => {
      const rows = list.filter(isPlainObject).filter(row => row.action !== 'failed');
      return { list, byId: groupBy(rows, rowAccountId), byParties: groupBy(rows, partiesOf) };
    });
  const own = lists.find(({ list }) => list === accounts);
  // Many rows can have the same ID, so a list of copies is read once.
  const verdicts = new Map<unknown[], SandboxVerdict>();
  const verdictOf = (copies: Record<string, unknown>[]): SandboxVerdict => {
    if (!verdicts.has(copies)) verdicts.set(copies, combinedVerdict(copies.map(sandboxVerdict)));
    return verdicts.get(copies);
  };
  return accounts.filter(isPlainObject).map(row => {
    const [id, parties] = [rowAccountId(row), partiesOf(row)];
    const unique = parties !== undefined && own?.byParties.get(parties)?.length === 1;
    const copies = lists.flatMap(({ list, byId, byParties }) => {
      const sameId = id === undefined ? undefined : byId.get(id);
      if (sameId) return [verdictOf(sameId)];
      if (list === accounts || !unique) return [];
      return (byParties.get(parties) ?? [])
        .filter(copy => id === undefined || rowAccountId(copy) === undefined)
        .map(sandboxVerdict);
    });
    return { row, sandbox: combinedVerdict([sandboxVerdict(row), ...copies]) };
  });
}

/** Undefined when the seller doesn't say. */
type SandboxVerdict = boolean | undefined;

function sandboxVerdict({ sandbox }: Record<string, unknown>): SandboxVerdict {
  return isProduction(sandbox) ? false : sandbox === true || undefined;
}

function combinedVerdict(verdicts: readonly SandboxVerdict[]): SandboxVerdict {
  return verdicts.includes(false) ? false : verdicts.every(Boolean) || undefined;
}

/**
 * Provisioning entries with no row of their own. Entries that differ only in a
 * unit or currency look answered by each other's row, so they are counted
 * together. A row that matches no entry may be one the seller spelled
 * differently: rows carry the operator's canonical domain, or the brand of a
 * shared account.
 */
function unansweredEntries(
  provisions: readonly Record<string, unknown>[],
  rows: readonly Record<string, unknown>[],
  answers: (row: Record<string, unknown>, entry: Record<string, unknown>) => boolean
): Record<string, unknown>[] {
  const groups = [...groupBy(provisions, entry => partiesOf(entry) ?? '').values()].map(entries => ({
    entries,
    missing: Math.max(0, entries.length - rows.filter(row => answers(row, entries[0]!)).length),
  }));
  const spare = rows.filter(row => !provisions.some(entry => answers(row, entry)));
  const missing = groups.reduce((total, group) => total + group.missing, 0);
  return missing > spare.length ? groups.filter(group => group.missing > 0).flatMap(({ entries }) => entries) : [];
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string | undefined): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (key === undefined) continue;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** The brand and operator a row or entry names. */
function partiesOf(entry: Record<string, unknown>): string | undefined {
  const domain = isPlainObject(entry.brand) ? entry.brand.domain : undefined;
  return domain === undefined ? undefined : JSON.stringify([domain, entry.operator]);
}

/** Whether a row and a provisioning entry name the same brand and operator. */
function sameParties(row: Record<string, unknown>, entry: Record<string, unknown>): boolean {
  const parties = partiesOf(row);
  return parties !== undefined && parties === partiesOf(entry);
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
