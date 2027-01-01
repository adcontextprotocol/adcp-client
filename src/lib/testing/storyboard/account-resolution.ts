/**
 * Resolves `fixtures.accounts` before every other fixture.
 *
 * A seller without a test controller can't accept `seed_account`, so the
 * runner may instead find a sandbox account the seller already has, or open one
 * with `sync_accounts`. Every step is conservative: an account counts only when
 * the seller itself reports it as an active sandbox account.
 *
 * Spec: storyboard-schema.yaml > account_resolution (DR-0041).
 */
import { randomUUID } from 'node:crypto';
import { transportHttpStatusOf } from '../../errors';
import { injectLegacyEnvelopeStatus } from '../../utils/envelope-status-compat';
import { getRequestSchemaAccountPaths, getValidator } from '../../validation/schema-loader';
import { ADCP_VERSION } from '../../version';
import type { TestClient } from '../client';
import type { TaskResult } from '../types';
import { accountExclusion, isPlainObject, pricingFixtureCurrencies, type AccountFixture } from './account-fixtures';
import { matchesFixtureRequirements } from './fixture-resolution';
import type { SandboxAccountGuard } from './sandbox-account-guard';
import { executeStoryboardTask } from './task-map';
import type {
  FixtureResolutionAttempt,
  FixtureResolutionRecord,
  FixtureResolutionStrategy,
  Storyboard,
  StoryboardRunOptions,
  StoryboardStepResult,
} from './types';

const MAX_PAGES = 1_000;
/** The seller says it can't open this account, which is not a fault in the seller. */
const CONSTRUCT_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'UNSUPPORTED_PROVISIONING',
  'UNSUPPORTED_FEATURE',
  'BILLING_NOT_SUPPORTED',
  'BILLING_NOT_PERMITTED_FOR_AGENT',
  'PERMISSION_DENIED',
]);

type FailureEvidence = Pick<StoryboardStepResult, 'http_status' | 'adcp_error'>;

export type AccountStrategyOutcome =
  | { disposition: 'resolved'; detail: string; accountId: string; excluded?: Record<string, number> }
  | { disposition: 'unavailable'; detail: string; excluded?: Record<string, number> }
  | { disposition: 'failed'; detail: string; evidence?: FailureEvidence };

export interface AccountResolutionInput {
  client: TestClient;
  storyboard: Storyboard;
  options: StoryboardRunOptions;
  guard: SandboxAccountGuard;
  fixtures: readonly AccountFixture[];
  seed: (fixture: AccountFixture) => Promise<AccountStrategyOutcome>;
}

export interface ResolvedAccountFixture {
  fixture: AccountFixture;
  record: FixtureResolutionRecord;
  task: string;
  durationMs: number;
  failure?: { detail: string; evidence?: FailureEvidence };
}

const TASK_FOR_STRATEGY: Record<FixtureResolutionStrategy, string> = {
  seed: 'comply_test_controller',
  discover: 'list_accounts',
  construct: 'sync_accounts',
};

/** Try each fixture's strategies in order. Stops at the first fixture that doesn't resolve. */
export async function resolveAccountFixtures(input: AccountResolutionInput): Promise<ResolvedAccountFixture[]> {
  const results: ResolvedAccountFixture[] = [];
  const claims = new Map<string, boolean>();
  for (const fixture of input.fixtures) {
    const started = Date.now();
    const attempts: FixtureResolutionAttempt[] = [];
    let excluded: Record<string, number> | undefined;
    let resolved: Extract<AccountStrategyOutcome, { disposition: 'resolved' }> | undefined;
    let failure: ResolvedAccountFixture['failure'];
    let strategy = fixture.strategies[0]!;
    for (strategy of fixture.strategies) {
      let outcome = await runStrategy(strategy, fixture, claims, input);
      // Any strategy can end with an account another response reported as production.
      if (outcome.disposition === 'resolved' && fixture.sandbox && input.guard.isRevoked(outcome.accountId)) {
        outcome = { disposition: 'failed', detail: 'the seller also reports the account as not a sandbox account' };
      }
      attempts.push({ strategy, disposition: outcome.disposition, detail: outcome.detail });
      if (outcome.disposition === 'failed') failure = outcome;
      else {
        excluded = outcome.excluded ?? excluded;
        if (outcome.disposition === 'unavailable') continue;
        resolved = outcome;
      }
      break;
    }
    if (resolved) {
      claims.set(resolved.accountId, (claims.get(resolved.accountId) ?? true) && fixture.allowReuse);
      input.guard.bind({ fixture, strategy, accountId: resolved.accountId });
    }
    results.push({
      fixture,
      task: TASK_FOR_STRATEGY[strategy],
      durationMs: Date.now() - started,
      ...(failure && { failure }),
      record: {
        fixture_type: 'account',
        handle: fixture.handle,
        requirements: fixture.match,
        strategies_attempted: attempts,
        status: resolved ? 'resolved' : failure ? 'failed' : 'unsatisfied',
        ...(resolved && {
          strategy,
          seller_ids: { account_id: resolved.accountId },
          ...(strategy !== 'seed' && {
            matched_candidate: { account_id: resolved.accountId, sandbox: true as const, status: 'active' as const },
          }),
        }),
        ...(excluded && Object.keys(excluded).length > 0 && { excluded_accounts: excluded }),
      },
    });
    if (!resolved) break;
  }
  // Every authored fixture gets a record, including those never attempted.
  const stopped = results.at(-1);
  for (const fixture of input.fixtures.slice(results.length)) {
    results.push({
      fixture,
      task: TASK_FOR_STRATEGY[fixture.strategies[0]!],
      durationMs: 0,
      record: {
        fixture_type: 'account',
        handle: fixture.handle,
        requirements: fixture.match,
        strategies_attempted: [notAttempted(fixture.strategies[0]!, stopped!.fixture.handle)],
        status: 'unsatisfied',
      },
    });
  }
  return results;
}

/** The attempt recorded for a fixture that was never tried because an account did not resolve. */
export function notAttempted(strategy: FixtureResolutionStrategy, accountHandle: string): FixtureResolutionAttempt {
  return { strategy, disposition: 'unavailable', detail: `not attempted: account ${accountHandle} did not resolve` };
}

async function runStrategy(
  strategy: FixtureResolutionStrategy,
  fixture: AccountFixture,
  claims: ReadonlyMap<string, boolean>,
  input: AccountResolutionInput
): Promise<AccountStrategyOutcome> {
  if (strategy === 'seed') return input.seed(fixture);
  if (strategy === 'discover') return discoverAccount(fixture, claims, input);
  return constructAccount(fixture, claims, input);
}

function sellerAccountCapabilities(options: StoryboardRunOptions): Record<string, unknown> {
  const capabilities = options._profile?.raw_capabilities;
  return isPlainObject(capabilities) && isPlainObject(capabilities.account) ? capabilities.account : {};
}

function advertises(options: StoryboardRunOptions, tool: string): boolean {
  return (options.agentTools ?? options._profile?.tools ?? []).includes(tool);
}

function canClaim(claims: ReadonlyMap<string, boolean>, accountId: string, fixture: AccountFixture): boolean {
  const reusable = claims.get(accountId);
  return reusable === undefined || (reusable && fixture.allowReuse);
}

type AccountCallResult = TaskResult & {
  adcpError?: { code?: string; message?: string };
  httpStatus?: number;
  errorInstance?: unknown;
};

function errorCode(result: AccountCallResult): string | undefined {
  const direct = result.adcp_error?.code ?? result.adcpError?.code;
  if (direct) return direct;
  const data = result.data;
  if (!isPlainObject(data)) return undefined;
  const nested = isPlainObject(data.adcp_error)
    ? data.adcp_error
    : Array.isArray(data.errors)
      ? data.errors[0]
      : undefined;
  return isPlainObject(nested) && typeof nested.code === 'string' ? nested.code : undefined;
}

function failureEvidence(result: AccountCallResult | undefined, caught?: unknown): FailureEvidence {
  const status = result?.http_status ?? result?.httpStatus ?? transportHttpStatusOf(result?.errorInstance ?? caught);
  const code = result && errorCode(result);
  return {
    ...(status !== undefined && { http_status: status }),
    // The message can quote another advertiser's account.
    ...(code && { adcp_error: { code } as StoryboardStepResult['adcp_error'] }),
  };
}

function describeFailure(task: string, result: AccountCallResult): string {
  return `${task} failed${errorCode(result) ? ` with ${errorCode(result)}` : ''}`;
}

type AccountPages =
  | { ok: true; accounts: Record<string, unknown>[] }
  | { ok: false; detail: string; evidence?: FailureEvidence };

/** Read every page. Error details never quote a response, which can hold other advertisers' accounts. */
async function listAccounts(
  client: TestClient,
  options: StoryboardRunOptions,
  query: Record<string, unknown>
): Promise<AccountPages> {
  const accounts: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 1; page <= MAX_PAGES; page++) {
    let result: AccountCallResult;
    try {
      const response = await executeStoryboardTask(
        client,
        'list_accounts',
        { ...query, pagination: { max_results: 100, ...(cursor && { cursor }) } },
        { signal: options.signal }
      );
      result = response as AccountCallResult;
    } catch (error) {
      options.signal?.throwIfAborted();
      return { ok: false, detail: 'list_accounts got no response', evidence: failureEvidence(undefined, error) };
    }
    // The caller has no accounts. After a page of accounts it can't mean that.
    if (page === 1 && errorCode(result) === 'ACCOUNT_NOT_FOUND') return { ok: true, accounts: [] };
    if (!result.success) {
      return { ok: false, detail: describeFailure('list_accounts', result), evidence: failureEvidence(result) };
    }
    const data = result.data;
    const invalid = schemaFailure(data, options);
    if (!isPlainObject(data) || !Array.isArray(data.accounts) || invalid) {
      return { ok: false, detail: `list_accounts page ${page} is malformed${invalid ? ` (${invalid})` : ''}` };
    }
    accounts.push(...data.accounts.filter(isPlainObject));
    const pagination = isPlainObject(data.pagination) ? data.pagination : {};
    if (pagination.has_more !== true) return { ok: true, accounts };
    const next = pagination.cursor;
    if (typeof next !== 'string' || next.length === 0 || seen.has(next)) {
      return { ok: false, detail: `list_accounts page ${page} has more results but no usable cursor` };
    }
    seen.add(next);
    cursor = next;
  }
  return { ok: false, detail: `list_accounts did not end within ${MAX_PAGES} pages` };
}

/** The schema path of the first error, without the value that caused it. */
function schemaFailure(data: unknown, options: StoryboardRunOptions): string | undefined {
  const version = options._serverAdcpVersion ?? options.adcpVersion ?? ADCP_VERSION;
  const validator = getValidator('list_accounts', 'sync', version);
  if (!validator || !isPlainObject(data)) return undefined;
  if (validator(injectLegacyEnvelopeStatus(data, { toolName: 'list_accounts' }))) return undefined;
  const error = validator.errors?.[0];
  return `schema error at ${error?.schemaPath ?? 'an unknown path'}`;
}

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

async function discoverAccount(
  fixture: AccountFixture,
  claims: ReadonlyMap<string, boolean>,
  { client, storyboard, options, guard }: AccountResolutionInput
): Promise<AccountStrategyOutcome> {
  const capabilities = sellerAccountCapabilities(options);
  if (!advertises(options, 'list_accounts')) {
    return { disposition: 'unavailable', detail: 'list_accounts is not advertised' };
  }
  if (capabilities.sandbox !== true) {
    return { disposition: 'unavailable', detail: 'the seller does not declare account.sandbox: true' };
  }
  const pages = await listAccounts(client, options, { sandbox: true, status: 'active' });
  if (!pages.ok) return { disposition: 'failed', detail: pages.detail, evidence: pages.evidence };

  const seller = {
    requireOperatorAuth: capabilities.require_operator_auth === true,
    pricingCurrencies: pricingFixtureCurrencies(storyboard),
  };
  const excluded: Record<string, number> = {};
  const candidates = pages.accounts.filter(account => {
    const reason =
      accountExclusion(account, fixture, seller) ??
      // Another record for the same account says it is not a sandbox account.
      (guard.isConfirmed(account.account_id as string) ? undefined : 'not_sandbox') ??
      (matchesFixtureRequirements(account, fixture.match) ? undefined : 'match') ??
      (canClaim(claims, account.account_id as string, fixture) ? undefined : 'already_bound');
    if (reason) excluded[reason] = (excluded[reason] ?? 0) + 1;
    return reason === undefined;
  });
  const selected = candidates.map(account => account.account_id as string).sort(compareUtf8)[0];
  if (selected === undefined) {
    const counts = Object.entries(excluded).map(([reason, count]) => `${reason}: ${count}`);
    return {
      disposition: 'unavailable',
      detail: `list_accounts returned no qualifying sandbox account${counts.length ? ` (excluded ${counts.join(', ')})` : ''}`,
      excluded,
    };
  }
  return {
    disposition: 'resolved',
    detail: `selected 1 of ${candidates.length} qualifying sandbox account(s) from ${pages.accounts.length} returned`,
    accountId: selected,
    excluded,
  };
}

/** Why this seller can't open an account like the fixture, from what it declares. */
function constructUnavailable(fixture: AccountFixture, options: StoryboardRunOptions): string | undefined {
  const capabilities = sellerAccountCapabilities(options);
  if (!advertises(options, 'sync_accounts')) return 'sync_accounts is not advertised';
  if (capabilities.sandbox !== true) return 'the seller does not declare account.sandbox: true';
  if (capabilities.require_operator_auth === true) return 'the seller requires operator-level credentials';
  const { billing, currency, timezone } = fixture.fields;
  const supportedBilling = capabilities.supported_billing;
  if (Array.isArray(supportedBilling) && !supportedBilling.includes(billing)) {
    return `the seller does not support ${String(billing)} billing`;
  }
  const modes = capabilities.supported_account_currency_modes;
  if (Array.isArray(modes) && modes.length > 0) {
    if (!modes.includes('per_media_buy') && currency === undefined) return 'the seller needs an account currency';
    if (!modes.includes('fixed') && currency !== undefined) return 'the seller does not fix an account currency';
  }
  const declared = capabilities.timezone;
  if (isPlainObject(declared)) {
    if (declared.account_selection === 'buyer_selected') {
      const supported = declared.supported_timezones;
      if (timezone === undefined) return 'the seller needs an account timezone';
      if (Array.isArray(supported) && !supported.includes(timezone)) return 'the seller does not support the timezone';
    } else if (timezone !== undefined && timezone !== declared.fixed_timezone) {
      return 'the seller sets the account timezone itself';
    }
  }
  return undefined;
}

const MAY_BE_OPEN = 'A production account may have been opened; check with the seller.';

async function constructAccount(
  fixture: AccountFixture,
  claims: ReadonlyMap<string, boolean>,
  { client, options, guard }: AccountResolutionInput
): Promise<AccountStrategyOutcome> {
  const unavailable = constructUnavailable(fixture, options);
  if (unavailable) return { disposition: 'unavailable', detail: unavailable };

  const { brand, operator, billing, operator_unit: unit, currency, timezone } = fixture.fields;
  const declaredTimezone = sellerAccountCapabilities(options).timezone;
  const sendTimezone =
    timezone !== undefined &&
    (!isPlainObject(declaredTimezone) || declaredTimezone.account_selection === 'buyer_selected');
  const request = {
    idempotency_key: `account-fixture-${randomUUID()}`,
    accounts: [
      {
        brand,
        operator,
        billing,
        ...(unit !== undefined && { operator_unit: unit }),
        ...(currency !== undefined && { currency }),
        ...(sendTimezone && { timezone }),
        sandbox: true,
      },
    ],
  };
  let result: AccountCallResult;
  try {
    const response = await executeStoryboardTask(client, 'sync_accounts', request, { signal: options.signal });
    result = response as AccountCallResult;
  } catch (error) {
    return failedConstruct('sync_accounts got no response', guard, undefined, error);
  }
  const rows = isPlainObject(result.data) && Array.isArray(result.data.accounts) ? result.data.accounts : [];
  const row: unknown = rows.length === 1 ? rows[0] : undefined;
  if (isPlainObject(row) && row.action !== 'failed' && row.sandbox === true && row.status !== 'active') {
    if (typeof row.account_id === 'string') guard.discardPending(row.account_id);
    return { disposition: 'unavailable', detail: `the new sandbox account is ${String(row.status)}, not active` };
  }
  // Settle every account the response reports before any outcome below can end resolution.
  await confirmProvisionedAccounts(client, options, guard);
  if (!isPlainObject(row)) {
    const code = errorCode(result);
    if (code && CONSTRUCT_UNAVAILABLE_CODES.has(code)) {
      return { disposition: 'unavailable', detail: `sync_accounts returned ${code}` };
    }
    return failedConstruct(
      result.success
        ? 'sync_accounts did not return the one account it was asked for'
        : describeFailure('sync_accounts', result),
      guard,
      result
    );
  }
  if (row.action === 'failed') {
    const codes = (Array.isArray(row.errors) ? row.errors : []).filter(isPlainObject).map(error => String(error.code));
    const detail = `sync_accounts could not open the account: ${codes.join(', ') || 'no error code'}`;
    return codes.length > 0 && codes.every(item => CONSTRUCT_UNAVAILABLE_CODES.has(item))
      ? { disposition: 'unavailable', detail }
      : { disposition: 'failed', detail };
  }
  const accountId = typeof row.account_id === 'string' ? row.account_id : '';
  if (row.sandbox !== true) {
    return failedConstruct('sync_accounts returned an account without sandbox: true', guard, result);
  }
  if (!accountId) return failedConstruct('sync_accounts returned an active account without an ID', guard, result);
  if (!guard.isConfirmed(accountId)) {
    return failedConstruct('list_accounts does not confirm the new account as sandbox', guard, result);
  }
  if (!canClaim(claims, accountId, fixture)) {
    return { disposition: 'failed', detail: 'sync_accounts returned an account that another fixture already uses' };
  }
  return { disposition: 'resolved', detail: `sync_accounts returned the account as ${String(row.action)}`, accountId };
}

function failedConstruct(
  detail: string,
  guard: SandboxAccountGuard,
  result: AccountCallResult | undefined,
  caught?: unknown
): AccountStrategyOutcome {
  const problem = guard.provisioningProblems.at(-1);
  const suffix = problem
    ? `. ${MAY_BE_OPEN} ${problem.accountId ? `Account: ${problem.accountId}.` : 'The outcome is unknown.'}`
    : '';
  return { disposition: 'failed', detail: `${detail}${suffix}`, evidence: failureEvidence(result, caught) };
}

/**
 * Ask `list_accounts` about every account `sync_accounts` just reported as
 * sandbox. The guard records each answer; what stays unconfirmed is reported.
 */
export async function confirmProvisionedAccounts(
  client: TestClient,
  options: StoryboardRunOptions,
  guard: SandboxAccountGuard
): Promise<void> {
  const pending = guard.pendingAccountIds();
  if (pending.length === 0) return;
  const filters =
    getRequestSchemaAccountPaths('list_accounts', options.adcpVersion ?? ADCP_VERSION)?.some(
      path => path.length === 1
    ) === true;
  for (const query of filters
    ? pending.map(id => ({ sandbox: true, account: { account_id: id } }))
    : [{ sandbox: true }]) {
    await listAccounts(client, options, query);
  }
  guard.reportUnconfirmed(pending);
}
