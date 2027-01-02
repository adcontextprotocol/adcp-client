import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  ReportingCommitExecution,
  ReportingCommitCoordinationError,
  bindReportingCommitExecution,
  type ReportingCommitCoordinationV1,
} from './commit-coordination';
import type { GetReportingStatusRequest } from '../types';
import type {
  PrincipalChangedWebhook,
  ReportingDeliveryReadyWebhook,
  ReportingLedgerChangedWebhook,
  ReportingStatusChangedWebhook,
  ReportingSubscriptionCoverage,
} from '../types/core.generated';
import {
  ReportingConsumerPersistenceConflictError,
  type ReportingChangesCheckpointStoreV1,
  type ReportingConsumerNotificationStoreV1,
  type ReportingRevisionReadStateStoreV1,
  type ReportingRevisionReadStateV1,
  type ReportingConsumerWorkLeaseStoreV1,
  type ReportingConsumerWorkLeaseV1,
} from './consumer-postgres';
import { canonicalJsonSha256 } from '../utils/jcs';
import { isAbortOrTimeoutError } from '../protocols/abort';
import { reportingMaxPageSize } from './pagination';
import {
  ReportingReconciliationError,
  reconcileReporting,
  type ReconcileReportingOptions,
  type ReportingLedgerWalkCheckpointV1,
  type ReportingLedgerLimits,
  type ReportingPendingConsumerStatusStore,
  type ReportingPendingConsumerStatusKey,
  type ReportingCheckpointStore,
  type ReportingReconciliationClient,
  type ReportingReconciliationResult,
  type ExpectedReportingPeriod,
} from './reconciliation';

const DEFAULT_POLL_INTERVAL_MS = 60_000;
const PRINCIPAL_CHANGED_DEDUPE_WINDOW = 1_024;
const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_MAX_CONCURRENCY = 4;
const CHANGE_DEADLINE_MESSAGE = 'reporting change walk exceeded time limit';
// Give a slow snapshot up to three bounded turns before yielding to the rest of the roster.
const MAX_LEDGER_CONTINUATIONS = 2;

function isLedgerLoadDeadline(error: unknown): boolean {
  return (
    error instanceof ReportingReconciliationError &&
    error.code === 'LEDGER_LIMIT_EXCEEDED' &&
    error.message === 'get_reporting_status exceeded the reporting ledger load deadline'
  );
}

type ReportingNotificationV1 =
  | ReportingDeliveryReadyWebhook
  | ReportingLedgerChangedWebhook
  | ReportingStatusChangedWebhook;

type DurableOptionKeys =
  | 'checkpointStore'
  | 'checkpointScope'
  | 'pendingConsumerStatusStore'
  | 'pendingConsumerStatusScope';

export interface ReliableReportingConsumerAccountV1<TCredential = unknown> {
  /** Stable, non-secret seller + authenticated-principal identity. */
  consumerScope: string;
  /** Must match `reconciliation.request.account.account_id`. */
  accountId: string;
  /** Non-secret, caller-owned identity for this configuration; callbacks echo the run's original value. */
  accountGenerationToken?: string;
  continueLedgerWithinLease?: boolean;
  /** Full-snapshot reconciliation inputs. Durable stores are injected by this runtime. */
  reconciliation: Omit<ReconcileReportingOptions<TCredential>, DurableOptionKeys>;
  /**
   * Subscription-derived expectations (experimental `media_buy.reporting_subscriptions`).
   * Before each reconciliation the runtime reads the summary view's
   * `subscription_coverage[]` and passes it here; the returned periods are reconciled
   * alongside `reconciliation.expectedPeriods`. Compute them with
   * `owedSubscriptionPeriodsV1` and `toExpectedReportingPeriodsV1`, passing
   * `now` so the expectations match the snapshot being reconciled.
   *
   * Use this only against a seller that materializes subscription obligations in its
   * reporting ledger. Against one that does not, every owed subscription period is reported
   * as a missing expected period.
   */
  subscriptionExpectations?: (input: {
    subscriptionCoverage: readonly ReportingSubscriptionCoverage[];
    /** The summary's `ledger_as_of` minus `subscriptionExpectationGraceMs`, never the wall clock. */
    now: Date;
    /** The summary's `ledger_as_of`. */
    ledgerAsOf: string;
    signal: AbortSignal;
  }) => readonly ExpectedReportingPeriod[] | Promise<readonly ExpectedReportingPeriod[]>;
  /**
   * How long after a period ends the seller may take to create its obligation. Periods ending
   * within this of `ledger_as_of` are not expected yet. Defaults to 0.
   */
  subscriptionExpectationGraceMs?: number;
}

export interface ReliableReportingConsumerPersistenceV1 {
  checkpointStore: ReportingCheckpointStore;
  pendingConsumerStatusStore: ReportingPendingConsumerStatusStore;
  changesCheckpointStore: ReportingChangesCheckpointStoreV1;
  /** Durable restart position and interrupted-read priority. */
  revisionReadStateStore?: ReportingRevisionReadStateStoreV1;
  workLeases: ReportingConsumerWorkLeaseStoreV1;
  /** Enables durable at-least-once notification deduplication across restarts. */
  notifications?: ReportingConsumerNotificationStoreV1;
}

export interface CreateReliableReportingConsumerOptionsV1<TCredential = unknown> {
  commitCoordination?: ReportingCommitCoordinationV1;
  accounts: readonly ReliableReportingConsumerAccountV1<TCredential>[];
  /** The consumer's durable state. Required without `storage`. */
  persistence?: ReliableReportingConsumerPersistenceV1;
  /**
   * The one storage decision (`memoryStorage()` from `@adcp/sdk/storage`, `postgresStorage({ pool })`
   * from `@adcp/reporting-storage`): its `consumer` stores are the persistence. Pass `storage` or
   * `persistence`, not both.
   *
   * @experimental Reporting storage (AdCP 3.3).
   */
  storage?: {
    readonly consumer: ReliableReportingConsumerPersistenceV1;
    /** The storage's own declaration; anything but `'durable'` is refused in production. */
    readonly durability: 'process-local' | 'durable';
  };
  /** Unique per running process. It is coordination metadata, not a credential. */
  ownerToken: string;
  pollIntervalMs?: number;
  leaseMilliseconds?: number;
  maxConcurrentAccounts?: number;
  runOnStart?: boolean;
  onResult?: (result: ReliableReportingConsumerRunResultV1) => void | Promise<void>;
  withLogContext?: <T>(context: ReliableReportingConsumerLogContextV1, work: () => Promise<T>) => Promise<T>;
  /** Called for an authenticated `principal.changed` before the scope's accounts are reconciled. */
  onPrincipalChanged?: (input: {
    consumerScope: string;
    notification: PrincipalChangedWebhook;
  }) => void | Promise<void>;
  /** Errors from background work and hooks. The third argument identifies the durable partition. */
  onError?: (
    error: unknown,
    accountId: string,
    context: ReliableReportingConsumerErrorContextV1
  ) => void | Promise<void>;
  /** Called once when a replaced account generation has no work or callbacks remaining. */
  onAccountGenerationDrained?: (accountGenerationToken: string) => void | Promise<void>;
}

export type ReliableReportingConsumerRunReasonV1 =
  | 'startup'
  | 'poll'
  | 'manual'
  | 'principal.changed'
  | ReportingNotificationV1['notification_type'];

export interface ReliableReportingConsumerErrorContextV1 {
  consumerScope: string;
  accountId: string;
  reason: ReliableReportingConsumerRunReasonV1;
  /** The configured account generation used by this run, when supplied. */
  accountGenerationToken?: string;
}

export interface ReliableReportingConsumerLogContextV1 extends ReliableReportingConsumerErrorContextV1 {
  runId: string;
  phase: 'run' | 'page';
  cursorId?: string;
}

export type ReliableReportingConsumerRunResultV1 = ReliableReportingConsumerErrorContextV1 &
  (
    | { state: 'busy' | 'stopping' | 'duplicate' }
    | {
        state: 'unchanged';
        changesCheckpoint: string;
      }
    | {
        state: 'reconciled';
        /** Present when the seller supports opaque incremental change checkpoints. */
        changesCheckpoint?: string;
        cursorRecovered: boolean;
        reconciliation: ReportingReconciliationResult;
      }
    | { state: 'lease_lost' }
  );

export interface ReliableReportingConsumerV1<TCredential = unknown> {
  start(): void;
  stop(): Promise<void>;
  /** Atomically replace the configured account roster without restarting the worker. */
  replaceAccounts(accounts: readonly ReliableReportingConsumerAccountV1<TCredential>[]): void;
  runAccount(
    accountId: string,
    reason?: ReliableReportingConsumerRunReasonV1,
    /** Required when the same account ID is configured under multiple authenticated sellers/principals. */
    consumerScope?: string
  ): Promise<ReliableReportingConsumerRunResultV1>;
  /**
   * Handle an authenticated, signature-verified `principal.changed` webhook: call
   * `onPrincipalChanged` (for example to re-read `get_principal`, record
   * `accounts_unauthorized` and replace the roster), then reconcile every account of that
   * consumer scope. A retry with an already seen `idempotency_key` returns an empty list, and
   * notifications arriving while the scope is being reconciled share one trailing run. Returns
   * null for any other payload.
   */
  handleAuthenticatedPrincipalChanged(
    payload: unknown,
    authentication: { consumerScope: string }
  ): Promise<ReliableReportingConsumerRunResultV1[] | null>;
  /** Call only after authenticating and verifying the webhook signature. */
  handleAuthenticatedNotification(
    payload: unknown,
    authentication: { consumerScope: string }
  ): Promise<ReliableReportingConsumerRunResultV1 | null>;
}

export interface DrainReportingChangesOptionsV1 {
  client: ReportingReconciliationClient;
  request: Omit<GetReportingStatusRequest, 'view' | 'pagination' | 'changes_after'>;
  changesAfter: string;
  limits?: ReportingLedgerLimits;
  /** Resolved durable account partition, required for natural-key account requests. */
  expectedAccountId?: string;
}

export interface DrainReportingChangesResultV1 {
  changed: boolean;
  recordCount: number;
  ledgerSnapshotId: string;
  ledgerAsOf: string;
  changesCheckpoint: string;
}

/**
 * Consume every page after one opaque checkpoint without treating a doorbell
 * payload as evidence. The returned checkpoint is safe to persist only because
 * this function refuses partial, looping, or snapshot-changing walks.
 */
export async function drainReportingChangesV1(
  options: DrainReportingChangesOptionsV1
): Promise<DrainReportingChangesResultV1> {
  return drainReportingChanges(options, false);
}

async function drainReportingChanges(
  options: DrainReportingChangesOptionsV1,
  stopAfterChangeDetected: boolean,
  startedAt = Date.now()
): Promise<DrainReportingChangesResultV1> {
  boundedString(options.changesAfter, 'changesAfter', 16 * 1024);
  const maxPages = options.limits?.maxPages ?? 1_000;
  const maxRecords = options.limits?.maxRecords ?? 100_000;
  const maxLoadMs = options.limits?.maxLoadMs ?? 60_000;
  boundedInteger(maxPages, 'maxPages', 1, 10_000);
  boundedInteger(maxRecords, 'maxRecords', 1, 1_000_000);
  boundedInteger(maxLoadMs, 'maxLoadMs', 1, 3_600_000);
  const requestedAccountId = options.expectedAccountId ?? accountIdFromRequest(options.request);
  if (requestedAccountId !== undefined) boundedString(requestedAccountId, 'expectedAccountId', 512);
  const deadline = startedAt + maxLoadMs;
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let page = 0;
  let snapshotId: string | undefined;
  let ledgerAsOf: string | undefined;
  let changesCheckpoint: string | undefined;
  let totalCount: number | undefined;
  let totalCountPresence: boolean | undefined;
  let observedRecords = 0;

  do {
    page += 1;
    if (page > maxPages) throw consumerError('CHANGE_LIMIT_EXCEEDED', 'reporting change walk exceeded page limit');
    const response = await callWithDeadline(
      signal =>
        options.client.getReportingStatus(
          {
            ...options.request,
            view: 'periods',
            changes_after: options.changesAfter,
            pagination: { max_results: reportingMaxPageSize(), ...(cursor ? { cursor } : {}) },
          },
          { signal }
        ),
      deadline
    );
    if (
      response.status !== 'completed' ||
      response.view !== 'periods' ||
      !response.ledger_snapshot_id ||
      !response.ledger_as_of ||
      !response.account_id ||
      (requestedAccountId !== undefined && response.account_id !== requestedAccountId)
    ) {
      throw consumerError('INCOMPLETE_CHANGE_PAGE', 'get_reporting_status returned an incomplete change page');
    }
    const pagination = response.pagination ?? { has_more: false };
    const count = pagination.total_count;
    const pageHasTotalCount = count !== undefined;
    if (
      count !== undefined &&
      (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > maxRecords)
    ) {
      throw consumerError('INCOMPLETE_CHANGE_PAGE', 'reporting change walk returned an invalid total_count');
    }
    if (totalCountPresence !== undefined && totalCountPresence !== pageHasTotalCount) {
      throw consumerError('CHANGE_SNAPSHOT_CHANGED', 'reporting change total_count presence changed during pagination');
    }
    if (
      (snapshotId && snapshotId !== response.ledger_snapshot_id) ||
      (ledgerAsOf && ledgerAsOf !== response.ledger_as_of) ||
      (changesCheckpoint && changesCheckpoint !== response.changes_checkpoint) ||
      (totalCount !== undefined && count !== undefined && totalCount !== count)
    ) {
      throw consumerError('CHANGE_SNAPSHOT_CHANGED', 'reporting change snapshot changed during pagination');
    }
    snapshotId = response.ledger_snapshot_id;
    ledgerAsOf = response.ledger_as_of;
    if (response.changes_checkpoint !== undefined) changesCheckpoint = response.changes_checkpoint;
    if (count !== undefined) totalCount = count;
    totalCountPresence = pageHasTotalCount;
    observedRecords += changePageRecordCount(response as unknown as Record<string, unknown>);
    if (observedRecords > maxRecords) {
      throw consumerError('CHANGE_LIMIT_EXCEEDED', 'reporting change walk exceeded record limit');
    }
    if (stopAfterChangeDetected && changesCheckpoint && ((totalCount ?? 0) > 0 || observedRecords > 0)) {
      return {
        changed: true,
        recordCount: Math.max(totalCount ?? 0, observedRecords),
        ledgerSnapshotId: snapshotId,
        ledgerAsOf,
        changesCheckpoint,
      };
    }
    if (pagination.has_more) {
      const next = pagination.cursor;
      if (!next || cursors.has(next)) {
        throw consumerError('CHANGE_CURSOR_LOOP', 'reporting change pagination did not advance');
      }
      boundedString(next, 'reporting change cursor', 16 * 1024);
      cursors.add(next);
      cursor = next;
    } else {
      cursor = undefined;
    }
  } while (cursor);

  if (!changesCheckpoint) {
    throw consumerError('INCOMPLETE_CHANGE_PAGE', 'reporting change walk did not return a final changes checkpoint');
  }

  return {
    changed: (totalCount ?? 0) > 0 || observedRecords > 0,
    recordCount: Math.max(totalCount ?? 0, observedRecords),
    ledgerSnapshotId: snapshotId!,
    ledgerAsOf: ledgerAsOf!,
    changesCheckpoint: changesCheckpoint!,
  };
}

function changePageRecordCount(response: Record<string, unknown>): number {
  return [
    'periods',
    'revisions',
    'materializations',
    'receipts',
    'consumer_statuses',
    'adjustments',
    'adjustment_receipts',
  ].reduce((count, field) => count + (Array.isArray(response[field]) ? response[field].length : 0), 0);
}

function accountRunContext<TCredential>(
  account: ReliableReportingConsumerAccountV1<TCredential>,
  reason: ReliableReportingConsumerRunReasonV1
): ReliableReportingConsumerErrorContextV1 {
  return {
    consumerScope: account.consumerScope,
    accountId: account.accountId,
    reason,
    ...(account.accountGenerationToken === undefined ? {} : { accountGenerationToken: account.accountGenerationToken }),
  };
}

function reportingCursorId(cursor: string, key: Uint8Array): string {
  return createHmac('sha256', key).update(cursor).digest('hex').slice(0, 16);
}

export function createReliableReportingConsumerV1<TCredential = unknown>(
  input: CreateReliableReportingConsumerOptionsV1<TCredential>
): ReliableReportingConsumerV1<TCredential> {
  if (input.persistence && input.storage) {
    throw new TypeError('Pass storage or persistence to the reliable reporting consumer, not both');
  }
  // Like the seller, a buyer refuses process-local storage in production: losing checkpoints, leases and
  // the processed-notification set on restart reprocesses notifications and re-walks every account.
  if (
    input.storage !== undefined &&
    input.storage.durability !== 'durable' &&
    process.env.NODE_ENV !== 'test' &&
    process.env.NODE_ENV !== 'development'
  ) {
    throw Object.assign(
      new TypeError(
        'The reliable reporting consumer keeps checkpoints, leases and processed notifications in storage that is not declared durable (such as memoryStorage()), which does not survive a restart. ' +
          'Pass storage: postgresStorage({ pool }) (@adcp/reporting-storage), or set NODE_ENV=development to run in memory.'
      ),
      { code: 'REPORTING_STORAGE_NOT_DURABLE' }
    );
  }
  const persistence = input.persistence ?? input.storage?.consumer;
  if (!persistence) {
    throw new TypeError(
      'reliable reporting consumer persistence is required: pass storage (memoryStorage() or postgresStorage({ pool })) or persistence'
    );
  }
  const options = { ...input, persistence };
  if (options.commitCoordination) {
    boundedString(options.commitCoordination.namespace, 'commitCoordination.namespace', 255);
    if (options.commitCoordination.store.durability !== 'durable') {
      throw new TypeError('Commit coordination requires durable conflict blocking');
    }
  }
  const withLogContext = <T>(context: ReliableReportingConsumerLogContextV1, work: () => Promise<T>): Promise<T> =>
    options.withLogContext ? options.withLogContext(context, work) : work();
  boundedString(options.ownerToken, 'ownerToken', 255);
  if (options.ownerToken.length < 8) throw new TypeError('ownerToken must contain at least 8 characters');
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const leaseMilliseconds = options.leaseMilliseconds ?? DEFAULT_LEASE_MS;
  const maxConcurrentAccounts = options.maxConcurrentAccounts ?? DEFAULT_MAX_CONCURRENCY;
  boundedInteger(pollIntervalMs, 'pollIntervalMs', 1_000, 86_400_000);
  boundedInteger(leaseMilliseconds, 'leaseMilliseconds', 1_000, 300_000);
  boundedInteger(maxConcurrentAccounts, 'maxConcurrentAccounts', 1, 256);

  const accounts = new Map<string, ReliableReportingConsumerAccountV1<TCredential>>();
  let queuedPollKeys = new Set<string>();
  const accountsById = new Map<string, ReliableReportingConsumerAccountV1<TCredential>[]>();
  const completedWalkKeys = new Set<string>();
  const pausedWalkKeys = new Set<string>();
  const localRevisionReadStates = new Map<string, ReportingRevisionReadStateV1>();
  const revisionReadStateStore: ReportingRevisionReadStateStoreV1 = options.persistence.revisionReadStateStore ?? {
    async get(key) {
      return structuredClone(localRevisionReadStates.get(runtimeAccountKey(key.consumerScope, key.accountId)));
    },
    async put(key, state) {
      localRevisionReadStates.set(runtimeAccountKey(key.consumerScope, key.accountId), structuredClone(state));
    },
  };
  const generationReferences = new Map<string, number>();
  const generationCallbacks = new Set<Promise<unknown>>();
  const generationHolders = new Set<Promise<void>>();
  const retiredGenerations = new Set<string>();
  const notifyGenerationDrained = (token: string): void => {
    if (!retiredGenerations.has(token) || generationReferences.has(token)) return;
    retiredGenerations.delete(token);
    try {
      const notification = options.onAccountGenerationDrained?.(token);
      if (notification) {
        const pending = Promise.resolve(notification).catch(() => {
          console.warn('[adcp/reporting] buyer consumer generation drain observer failed');
        });
        generationCallbacks.add(pending);
        void pending.finally(() => generationCallbacks.delete(pending));
      }
    } catch {
      console.warn('[adcp/reporting] buyer consumer generation drain observer failed');
    }
  };
  const retainGeneration = (account: ReliableReportingConsumerAccountV1<TCredential>): (() => void) => {
    const token = account.accountGenerationToken;
    let release!: () => void;
    const holder = new Promise<void>(resolve => {
      release = resolve;
    });
    generationHolders.add(holder);
    if (token !== undefined) generationReferences.set(token, (generationReferences.get(token) ?? 0) + 1);
    return () => {
      if (!generationHolders.delete(holder)) return;
      if (token !== undefined) {
        const remaining = generationReferences.get(token)! - 1;
        if (remaining === 0) generationReferences.delete(token);
        else generationReferences.set(token, remaining);
        notifyGenerationDrained(token);
      }
      release();
    };
  };
  const replaceAccounts = (configured: readonly ReliableReportingConsumerAccountV1<TCredential>[]): void => {
    if (!Array.isArray(configured)) throw new TypeError('reporting consumer accounts must be an array');
    const nextAccounts = new Map<string, ReliableReportingConsumerAccountV1<TCredential>>();
    const nextById = new Map<string, ReliableReportingConsumerAccountV1<TCredential>[]>();
    for (const account of configured) {
      if (options.commitCoordination) {
        boundedString(account.accountGenerationToken, 'accountGenerationToken', 512);
        if (account.reconciliation.client.commitCoordination !== 'v1') {
          throw new TypeError('The client must support the v1 commit coordination contract');
        }
      }
      boundedString(account.consumerScope, 'consumerScope', 4_096);
      boundedString(account.accountId, 'accountId', 512);
      if (account.accountGenerationToken !== undefined) {
        boundedString(account.accountGenerationToken, 'accountGenerationToken', 512);
      }
      const inlineAccountId = accountIdFromRequest(account.reconciliation.request);
      if (inlineAccountId !== undefined && inlineAccountId !== account.accountId) {
        throw new TypeError(`reporting consumer account ${account.accountId} does not match its request account`);
      }
      const key = runtimeAccountKey(account.consumerScope, account.accountId);
      if (nextAccounts.has(key)) throw new TypeError(`duplicate reporting consumer account ${account.accountId}`);
      const prior = accounts.get(key);
      if (
        !prior ||
        prior.accountGenerationToken !== account.accountGenerationToken ||
        (account.accountGenerationToken === undefined && prior !== account)
      ) {
        completedWalkKeys.delete(key);
        pausedWalkKeys.delete(key);
      }
      if (account.continueLedgerWithinLease === false) pausedWalkKeys.delete(key);
      nextAccounts.set(key, account);
      const sameId = nextById.get(account.accountId) ?? [];
      sameId.push(account);
      nextById.set(account.accountId, sameId);
    }
    const previousTokens = new Set([...accounts.values()].map(account => account.accountGenerationToken));
    const nextTokens = new Set([...nextAccounts.values()].map(account => account.accountGenerationToken));
    for (const key of queuedPollKeys) {
      if (!nextAccounts.has(key)) queuedPollKeys.delete(key);
    }
    accounts.clear();
    accountsById.clear();
    for (const [key, account] of nextAccounts) accounts.set(key, account);
    for (const [accountId, candidates] of nextById) accountsById.set(accountId, candidates);
    for (const key of localRevisionReadStates.keys()) {
      if (!nextAccounts.has(key)) localRevisionReadStates.delete(key);
    }
    for (const key of completedWalkKeys) {
      if (!nextAccounts.has(key)) completedWalkKeys.delete(key);
    }
    for (const key of pausedWalkKeys) {
      if (!nextAccounts.has(key)) pausedWalkKeys.delete(key);
    }
    for (const token of nextTokens) {
      if (token !== undefined) retiredGenerations.delete(token);
    }
    for (const token of previousTokens) {
      if (token === undefined || nextTokens.has(token)) continue;
      retiredGenerations.add(token);
      notifyGenerationDrained(token);
    }
  };
  replaceAccounts(options.accounts);

  let stopped = false;
  let started = false;
  const shutdownAbort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tickPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  const active = new Map<
    string,
    {
      account: ReliableReportingConsumerAccountV1<TCredential>;
      work: Promise<ReliableReportingConsumerRunResultV1>;
      runId?: string;
      retryOwner: 'scheduler' | 'notification' | 'lease';
      savedLedgerPage?: boolean;
      oversizedWalkReported?: boolean;
    }
  >();
  let activeSlots = 0;
  const slotWaiters: Array<() => void> = [];
  const resumeWaiters: Array<() => void> = [];
  let nextQueue = resumeWaiters;
  const withAccountSlot = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    if (activeSlots < maxConcurrentAccounts) {
      activeSlots += 1;
    } else {
      const queue = pausedWalkKeys.has(key) ? resumeWaiters : slotWaiters;
      await new Promise<void>(resolve => queue.push(resolve));
    }
    try {
      return await work();
    } finally {
      const resume = resumeWaiters.length > 0 && (nextQueue === resumeWaiters || slotWaiters.length === 0);
      const next = (resume ? resumeWaiters : slotWaiters).shift();
      nextQueue = resume ? slotWaiters : resumeWaiters;
      if (next) next();
      else activeSlots -= 1;
    }
  };

  const invokeHook = async (result: ReliableReportingConsumerRunResultV1): Promise<void> => {
    try {
      await options.onResult?.(result);
    } catch (error) {
      await reportError(error, result);
    }
  };

  const reportError = async (error: unknown, context: ReliableReportingConsumerErrorContextV1): Promise<void> => {
    const diagnostic = {
      consumerScope: context.consumerScope,
      accountId: context.accountId,
      reason: context.reason,
    };
    const fallback = (source: 'background' | 'observer'): void => {
      // Error messages and stacks can contain request bodies or credentials.
      console.warn('[adcp/reporting] buyer consumer failure', {
        ...diagnostic,
        source,
      });
    };
    if (!options.onError) {
      fallback('background');
      return;
    }
    try {
      await options.onError(error, diagnostic.accountId, {
        ...diagnostic,
        ...(context.accountGenerationToken === undefined
          ? {}
          : { accountGenerationToken: context.accountGenerationToken }),
      });
    } catch {
      // Observability must not turn a completed or failed reconciliation into
      // an unhandled rejection in the scheduler.
      fallback('observer');
    }
  };

  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      tickPromise = runAll('poll').finally(() => {
        tickPromise = undefined;
        schedule();
      });
    }, pollIntervalMs);
    timer.unref?.();
  };

  const runAll = async (reason: 'startup' | 'poll'): Promise<void> => {
    queuedPollKeys = new Set(accounts.keys());
    const configured = [...accounts.values()];
    const queued: Array<{ account: ReliableReportingConsumerAccountV1<TCredential>; prioritized: boolean }> = [];
    let nextState = 0;
    await Promise.all(
      Array.from({ length: Math.min(maxConcurrentAccounts, configured.length) }, async () => {
        while (true) {
          const index = nextState++;
          const account = configured[index];
          if (!account) return;
          const state = await revisionReadStateStore
            .get({ consumerScope: account.consumerScope, accountId: account.accountId })
            .catch(async error => {
              await reportError(error, accountRunContext(account, reason));
              return undefined;
            });
          queued[index] = { account, prioritized: state?.retryRevisionId !== undefined };
        }
      })
    );
    const queue = queued
      .sort((left, right) => Number(right.prioritized) - Number(left.prioritized))
      .map(({ account }) => runtimeAccountKey(account.consumerScope, account.accountId));
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(maxConcurrentAccounts, queue.length) }, async () => {
        while (!stopped) {
          const index = next++;
          if (index >= queue.length) return;
          const key = queue[index]!;
          if (!queuedPollKeys.delete(key)) continue;
          const current = accounts.get(key);
          if (!current) continue;
          await runSelectedAccountAndReportError(current, reason, MAX_LEDGER_CONTINUATIONS);
        }
      })
    );
  };

  const execute = async (
    account: ReliableReportingConsumerAccountV1<TCredential>,
    reason: ReliableReportingConsumerRunReasonV1,
    continuingLedger: boolean,
    runId?: string,
    cursorIdKey?: Uint8Array,
    accountGenerationToken?: string
  ): Promise<ReliableReportingConsumerRunResultV1> => {
    const key = { consumerScope: account.consumerScope, accountId: account.accountId };
    const accountKey = runtimeAccountKey(account.consumerScope, account.accountId);
    const context = accountRunContext(account, reason);
    const withPageContext = <T>(cursor: string | undefined, work: () => Promise<T>): Promise<T> =>
      runId === undefined || cursorIdKey === undefined
        ? work()
        : withLogContext(
            {
              ...context,
              runId,
              phase: 'page',
              ...(cursor === undefined ? {} : { cursorId: reportingCursorId(cursor, cursorIdKey) }),
            },
            work
          );
    const claimedLease = await options.persistence.workLeases.claim({
      key,
      ownerToken: options.ownerToken,
      leaseMilliseconds,
      ...(accountGenerationToken === undefined ? {} : { accountGenerationToken }),
    });
    if (!claimedLease) return { ...context, state: 'busy' };
    pausedWalkKeys.delete(accountKey);
    const originalLease = Object.freeze({ ...claimedLease });
    let lease: ReportingConsumerWorkLeaseV1 = options.commitCoordination ? originalLease : claimedLease;

    const leaseAbort = new AbortController();
    const runSignal = AbortSignal.any([leaseAbort.signal, shutdownAbort.signal]);
    let leaseLost = false;
    let renewalWork: Promise<void> | undefined;
    let leaseFinished = false;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    const markLeaseLost = (reason: unknown): void => {
      if (leaseLost) return;
      leaseLost = true;
      leaseAbort.abort(reason);
    };
    const armLeaseExpiry = (): void => {
      if (leaseFinished) return;
      if (expiryTimer) clearTimeout(expiryTimer);
      const expiresAt = Date.parse(lease.expiresAt);
      if (!Number.isFinite(expiresAt)) {
        markLeaseLost(consumerError('WORK_LEASE_LOST', 'reporting consumer work lease expiry is invalid'));
        return;
      }
      expiryTimer = setTimeout(
        () => {
          if (Date.now() >= expiresAt) {
            markLeaseLost(consumerError('WORK_LEASE_LOST', 'reporting consumer work lease expired'));
          } else {
            armLeaseExpiry();
          }
        },
        Math.min(Math.max(0, expiresAt - Date.now()), 2_147_483_647)
      );
      expiryTimer.unref?.();
    };
    const assertLeaseOwned = (): void => {
      if (leaseLost || Date.now() >= Date.parse(lease.expiresAt)) {
        markLeaseLost(consumerError('WORK_LEASE_LOST', 'reporting consumer work lease expired'));
        throw consumerError('WORK_LEASE_LOST', 'reporting consumer work lease was lost');
      }
    };
    const assertLeaseCurrent = (): void => {
      if (shutdownAbort.signal.aborted) {
        throw consumerError('WORK_STOPPING', 'reporting consumer is stopping');
      }
      assertLeaseOwned();
    };
    const executionStarted = Date.now();
    const executionBudget = account.reconciliation.ledgerLimits?.maxLoadMs ?? 60_000;
    const commitExecution = options.commitCoordination
      ? new ReportingCommitExecution(
          {
            namespace: options.commitCoordination.namespace,
            consumerScope: account.consumerScope,
            scopeKey: originalLease.scopeKey,
            accountId: account.accountId,
            ownerToken: originalLease.ownerToken,
            generation: originalLease.generation,
            accountGenerationToken: account.accountGenerationToken!,
            readDeadline: executionStarted + executionBudget - Math.min(15_000, executionBudget / 12),
            settlementDeadline: executionStarted + executionBudget,
          },
          options.commitCoordination.store,
          assertLeaseOwned,
          () => !shutdownAbort.signal.aborted && accounts.get(accountKey) === account,
          leaseAbort.signal,
          async () => {
            await renewalWork;
          }
        )
      : undefined;
    armLeaseExpiry();
    const renewal = setInterval(
      () => {
        if (
          renewalWork ||
          leaseLost ||
          leaseFinished ||
          (commitExecution && Date.now() >= commitExecution.origin.settlementDeadline)
        )
          return;
        renewalWork = (async () => {
          try {
            const renewed = await options.persistence.workLeases.renew(lease!, leaseMilliseconds);
            if (leaseFinished) return;
            if (
              !renewed ||
              (commitExecution &&
                (leaseLost ||
                  Date.now() >= Date.parse(lease.expiresAt) ||
                  renewed.scopeKey !== originalLease.scopeKey ||
                  renewed.ownerToken !== originalLease.ownerToken ||
                  renewed.generation !== originalLease.generation))
            ) {
              markLeaseLost(consumerError('WORK_LEASE_LOST', 'reporting consumer work lease was lost'));
            } else {
              lease = commitExecution ? Object.freeze({ ...originalLease, expiresAt: renewed.expiresAt }) : renewed;
              armLeaseExpiry();
            }
          } catch (error) {
            markLeaseLost(error);
          }
        })().finally(() => {
          renewalWork = undefined;
        });
      },
      Math.max(250, Math.floor(leaseMilliseconds / 3))
    );
    renewal.unref?.();

    let probeTimedOut = false;
    let revisionReadState: ReportingRevisionReadStateV1 | undefined;
    let interruptedRevisionRead: string | undefined;
    const persistRevisionReadState = async (state: ReportingRevisionReadStateV1): Promise<void> => {
      revisionReadState = state;
      try {
        await (state.ledgerWalk
          ? withPageContext(state.ledgerWalk.cursor, () => revisionReadStateStore.put(key, state, lease))
          : revisionReadStateStore.put(key, state, lease));
      } catch (error) {
        if (isReportingConsumerPersistenceConflict(error)) markLeaseLost(error);
        throw error;
      }
    };
    const persistInterruptedRevisionRead = async (): Promise<void> => {
      if (!interruptedRevisionRead || !accounts.has(accountKey) || leaseLost) return;
      assertLeaseOwned();
      await persistRevisionReadState({
        ...revisionReadPosition(revisionReadState),
        ...(revisionReadState?.pendingStatusCursor
          ? { pendingStatusCursor: revisionReadState.pendingStatusCursor }
          : {}),
        retryRevisionId: interruptedRevisionRead,
        ...(revisionReadState?.ledgerWalk ? { ledgerWalk: revisionReadState.ledgerWalk } : {}),
      });
    };

    const finishPositive = async (result: ReliableReportingConsumerRunResultV1) => {
      await commitExecution?.drain();
      commitExecution?.assertSettled();
      if (commitExecution) assertLeaseCurrent();
      await invokeHook(result);
      await commitExecution?.drain();
      commitExecution?.assertSettled();
      if (commitExecution) {
        assertLeaseCurrent();
        if (!(await commitExecution.complete()))
          throw new ReportingCommitCoordinationError('Coordinated execution did not complete');
        commitExecution.assertSettled();
        assertLeaseCurrent();
      }
      return result;
    };
    let failed = false;
    let positive = false;

    try {
      await commitExecution?.begin();
      const previous = await options.persistence.changesCheckpointStore.get(key);
      revisionReadState = await revisionReadStateStore.get(key);
      const incremental =
        reason === 'reporting.delivery_ready' ||
        reason === 'reporting.ledger_changed' ||
        (reason === 'poll' &&
          completedWalkKeys.has(accountKey) &&
          !revisionReadState?.ledgerWalk &&
          !revisionReadState?.retryRevisionId &&
          !account.subscriptionExpectations);
      let cursorRecovered = false;
      // A change probe may return empty while the authoritative snapshot it
      // triggered is still incomplete. Finish that snapshot before settling.
      if (
        incremental &&
        previous &&
        !revisionReadState?.ledgerWalk?.validatedAgainst &&
        !(continuingLedger && revisionReadState?.ledgerWalk)
      ) {
        const probe = {
          client: abortableClient(
            account.reconciliation.client,
            runSignal,
            account.accountId,
            undefined,
            withPageContext,
            commitExecution
          ),
          request: withoutChangesAfter(account.reconciliation.request),
          changesAfter: previous.checkpoint,
          limits: account.reconciliation.ledgerLimits,
          expectedAccountId: account.accountId,
        };
        const startedAt = Date.now();
        let delta: DrainReportingChangesResultV1 | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          assertLeaseCurrent();
          try {
            delta = await drainReportingChanges(probe, true, startedAt);
            break;
          } catch (error) {
            assertLeaseCurrent();
            const deadlineReached =
              error instanceof ReportingReconciliationError &&
              error.code === 'CHANGE_LIMIT_EXCEEDED' &&
              error.message === CHANGE_DEADLINE_MESSAGE;
            if (deadlineReached || isAbortOrTimeoutError(error)) {
              const terminal = error && typeof error === 'object' && 'retryable' in error && error.retryable === false;
              if (attempt === 0 && !deadlineReached && !terminal) continue;
              probeTimedOut = true;
              throw error;
            }
            cursorRecovered = true;
            await reportError(error, context);
            break;
          }
        }
        if (delta && !delta.changed) {
          await commitExecution?.drain();
          commitExecution?.assertSettled();
          if (leaseLost) return { ...context, state: 'lease_lost' };
          await withPageContext(delta.changesCheckpoint, () =>
            advanceCheckpoint(
              options.persistence.changesCheckpointStore,
              key,
              previous.checkpoint,
              delta.changesCheckpoint,
              lease,
              assertLeaseCurrent
            )
          );
          const unchanged: ReliableReportingConsumerRunResultV1 = {
            ...context,
            state: 'unchanged',
            changesCheckpoint: delta.changesCheckpoint,
          };
          const result = await finishPositive(unchanged);
          positive = true;
          return result;
        }
      }

      const subscriptionExpected = account.subscriptionExpectations
        ? await subscriptionExpectedPeriods(account, runSignal, commitExecution)
        : undefined;
      const expectedPeriods = subscriptionExpected
        ? [...(account.reconciliation.expectedPeriods ?? []), ...subscriptionExpected]
        : account.reconciliation.expectedPeriods;
      const validationKey = () =>
        canonicalJsonSha256({
          previous: previous ?? null,
          expectedPeriods: expectedPeriods?.map(periodValidationPins) ?? [],
        });
      const currentRequest = withoutChangesAfter(account.reconciliation.request);
      const run = active.get(accountKey);
      let oversizedValidatedWalk = false;
      const saveWalk = async (checkpoint: ReportingLedgerWalkCheckpointV1 | undefined) => {
        if (!accounts.has(accountKey) || leaseLost) return false;
        const state: ReportingRevisionReadStateV1 = {
          ...revisionReadPosition(revisionReadState),
          ...(revisionReadState?.pendingStatusCursor
            ? { pendingStatusCursor: revisionReadState.pendingStatusCursor }
            : {}),
          ...(revisionReadState?.retryRevisionId ? { retryRevisionId: revisionReadState.retryRevisionId } : {}),
          ...(checkpoint ? { ledgerWalk: checkpoint } : {}),
        };
        if (
          checkpoint &&
          revisionReadStateStore.maxStateBytes !== undefined &&
          Buffer.byteLength(JSON.stringify(state), 'utf8') > revisionReadStateStore.maxStateBytes
        ) {
          if (!run?.oversizedWalkReported) {
            if (run) run.oversizedWalkReported = true;
            await reportError(
              consumerError('LEDGER_WALK_CHECKPOINT_SKIPPED', 'reporting ledger walk checkpoint exceeds storage limit'),
              context
            );
          }
          return false;
        }
        await persistRevisionReadState(state);
        if (run) run.savedLedgerPage = checkpoint !== undefined && !checkpoint.validatedAgainst;
        return true;
      };
      const saved = revisionReadState?.ledgerWalk;
      if (
        saved?.validatedAgainst &&
        (saved.validatedAgainst !== validationKey() || saved.requestSha256 !== canonicalJsonSha256(currentRequest))
      ) {
        await saveWalk(undefined);
      }
      const request = saved?.validatedAgainst ? currentRequest : (saved?.request ?? currentRequest);
      if (
        run &&
        !continuingLedger &&
        account.continueLedgerWithinLease !== false &&
        (run.retryOwner === 'notification' || (reason === 'manual' && revisionReadState?.ledgerWalk))
      ) {
        run.retryOwner = 'lease';
      }
      const reconciliationOptions = {
        ...account.reconciliation,
        expectedPeriods,
        client: abortableClient(
          account.reconciliation.client,
          runSignal,
          account.accountId,
          {
            interrupted(reportingRevisionId) {
              interruptedRevisionRead ??= reportingRevisionId;
            },
          },
          withPageContext,
          commitExecution
        ),
        revisionReadAfter: revisionReadState?.revisionReadAfter,
        revisionReadNewest: revisionReadState?.revisionReadNewest,
        revisionReadRotation: revisionReadState?.revisionReadRotation,
        pendingStatusCursor: revisionReadState?.pendingStatusCursor,
        revisionReadPriority: revisionReadState?.retryRevisionId,
        revisionReadPriorityOnly: revisionReadState?.retryRevisionId !== undefined,
        ledgerWalk: {
          checkpoint: revisionReadState?.ledgerWalk,
          save: async checkpoint => {
            await saveWalk(checkpoint);
          },
          validated: async checkpoint => {
            if (checkpoint.validatedAgainst) return;
            const validatedAgainst = validationKey();
            if (await saveWalk({ ...checkpoint, validatedAgainst })) return;
            oversizedValidatedWalk = true;
            const prefix = revisionReadState?.ledgerWalk;
            const matchingPrefix =
              prefix &&
              prefix.requestSha256 === checkpoint.requestSha256 &&
              prefix.ledgerSnapshotId === checkpoint.ledgerSnapshotId &&
              prefix.ledgerAsOf === checkpoint.ledgerAsOf &&
              prefix.accountId === checkpoint.accountId &&
              prefix.changesCheckpointPresent === checkpoint.changesCheckpointPresent &&
              prefix.changesCheckpoint === checkpoint.changesCheckpoint &&
              prefix.totalCountPresent === checkpoint.totalCountPresent &&
              prefix.totalCount === checkpoint.totalCount &&
              prefix.pageCount < checkpoint.pageCount &&
              checkpoint.seenCursors.includes(prefix.cursor) &&
              canonicalJsonSha256(prefix.scope) === canonicalJsonSha256(checkpoint.scope);
            if (matchingPrefix && prefix.validatedAgainst === validatedAgainst) return;
            if (matchingPrefix && !prefix.validatedAgainst) {
              if (await saveWalk({ ...prefix, validatedAgainst })) return;
            }
            if (prefix) await saveWalk(undefined);
          },
        },
        request,
        checkpointStore: leaseGuardedCheckpointStore(options.persistence.checkpointStore, assertLeaseCurrent),
        checkpointScope: account.consumerScope,
        pendingConsumerStatusStore: leaseGuardedPendingStatusStore(
          options.persistence.pendingConsumerStatusStore,
          lease,
          assertLeaseCurrent
        ),
        pendingConsumerStatusScope: account.consumerScope,
      } as ReconcileReportingOptions<TCredential>;
      const maxLoadMs = reconciliationOptions.ledgerLimits?.maxLoadMs ?? 60_000;
      const deadline = Date.now() + maxLoadMs * (MAX_LEDGER_CONTINUATIONS + 1);
      let reconciliation: ReportingReconciliationResult;
      for (let turn = 0; ; turn++) {
        try {
          reconciliation = await reconcileReporting(reconciliationOptions);
          break;
        } catch (error) {
          const current = accounts.get(accountKey);
          const remaining = deadline - Date.now();
          if (
            run?.retryOwner !== 'lease' ||
            !run.savedLedgerPage ||
            !revisionReadState?.ledgerWalk ||
            !reconciliationOptions.ledgerWalk ||
            !isLedgerLoadDeadline(error) ||
            turn >= MAX_LEDGER_CONTINUATIONS ||
            remaining <= 0 ||
            !current ||
            (current !== account &&
              (account.accountGenerationToken === undefined ||
                current.accountGenerationToken !== account.accountGenerationToken))
          ) {
            throw error;
          }
          assertLeaseCurrent();
          run.savedLedgerPage = false;
          reconciliationOptions.ledgerWalk.checkpoint = revisionReadState.ledgerWalk;
          reconciliationOptions.ledgerLimits = {
            ...reconciliationOptions.ledgerLimits,
            maxLoadMs: Math.min(maxLoadMs, remaining),
          };
        }
      }
      await commitExecution?.drain();
      commitExecution?.assertSettled();
      if (shutdownAbort.signal.aborted) {
        await persistInterruptedRevisionRead();
        return { ...context, state: 'stopping' };
      }
      if (leaseLost) return { ...context, state: 'lease_lost' };
      if (reconciliation.ledger.accountId !== account.accountId) {
        throw consumerError(
          'ACCOUNT_SCOPE_MISMATCH',
          'reporting reconciliation returned a different resolved account than the configured durable partition'
        );
      }
      const pendingCommit = hasUnconfirmedEmptyCommit(reconciliation);
      if (pendingCommit && reconciliation.consumerStatuses.some(plan => plan.emptyRevisionCommit === 'failed')) {
        await reportError(
          consumerError(
            'EMPTY_REVISION_COMMIT_FAILED',
            'one or more empty revision commits failed or returned no valid result'
          ),
          context
        );
        assertLeaseCurrent();
      }
      const finishRevisionReads = async (retainCheckpointState = false) => {
        if (!accounts.has(accountKey)) return;
        assertLeaseCurrent();
        try {
          await persistRevisionReadState({
            ...((pendingCommit || retainCheckpointState) && revisionReadState?.ledgerWalk
              ? { ledgerWalk: revisionReadState.ledgerWalk }
              : {}),
            ...(retainCheckpointState && revisionReadState?.retryRevisionId
              ? { retryRevisionId: revisionReadState.retryRevisionId }
              : {}),
            ...((reconciliation.pendingStatusCursor ?? revisionReadState?.pendingStatusCursor)
              ? { pendingStatusCursor: reconciliation.pendingStatusCursor ?? revisionReadState?.pendingStatusCursor }
              : {}),
            ...revisionReadPosition(reconciliation),
          });
        } catch (error) {
          if (isReportingConsumerPersistenceConflict(error)) {
            throw error;
          }
          await reportError(error, context);
        }
      };
      const retainedWalk = revisionReadState?.ledgerWalk?.validatedAgainst;
      const checkpointMustSucceed = Boolean(retainedWalk || oversizedValidatedWalk);
      if (!checkpointMustSucceed) await finishRevisionReads();
      else if (reconciliation.pendingStatusCursor !== revisionReadState?.pendingStatusCursor)
        await finishRevisionReads(true);
      const checkpoint = reconciliation.ledger.changesCheckpoint;
      let checkpointAdvanced = false;
      if (checkpoint && !pendingCommit) {
        try {
          await withPageContext(checkpoint, () =>
            advanceCheckpoint(
              options.persistence.changesCheckpointStore,
              key,
              previous?.checkpoint ?? null,
              checkpoint,
              lease,
              assertLeaseCurrent
            )
          );
          checkpointAdvanced = true;
        } catch (error) {
          if (checkpointMustSucceed) throw error;
          await reportError(error, context);
        }
      } else if (!pendingCommit && previous && options.persistence.changesCheckpointStore.clear) {
        try {
          assertLeaseCurrent();
          const cleared = await withPageContext(previous.checkpoint, () =>
            options.persistence.changesCheckpointStore.clear!(key, previous.checkpoint, lease)
          );
          if (checkpointMustSucceed && !cleared)
            throw consumerError(
              'CHANGES_CHECKPOINT_CONFLICT',
              'reporting changes checkpoint was concurrently advanced'
            );
        } catch (error) {
          if (checkpointMustSucceed) throw error;
          await reportError(error, context);
        }
      }
      if (checkpointMustSucceed) await finishRevisionReads();
      const completed: ReliableReportingConsumerRunResultV1 = {
        ...context,
        state: 'reconciled',
        ...(checkpoint && checkpointAdvanced ? { changesCheckpoint: checkpoint } : {}),
        cursorRecovered,
        reconciliation,
      };
      if (accounts.get(accountKey) === account) {
        if (
          reconciliation.failedConsumerStatuses.length > 0 ||
          reconciliation.consumerStatuses.some(
            status =>
              status.requiresConsumption ||
              status.failureCode ||
              status.suppressed === 'local_budget_exhausted' ||
              status.suppressed === 'deferred'
          )
        ) {
          completedWalkKeys.delete(accountKey);
        } else {
          completedWalkKeys.add(accountKey);
        }
      }
      const result = await finishPositive(completed);
      positive = true;
      return result;
    } catch (error) {
      failed = true;
      await commitExecution?.drain();
      if (!probeTimedOut && accounts.get(accountKey) === account) completedWalkKeys.delete(accountKey);
      if (commitExecution) {
        await persistInterruptedRevisionRead().catch(async persistenceError => {
          if (!isReportingConsumerPersistenceConflict(persistenceError)) await reportError(persistenceError, context);
        });
        throw error;
      }
      if (shutdownAbort.signal.aborted) {
        await persistInterruptedRevisionRead().catch(async persistenceError => {
          if (!isReportingConsumerPersistenceConflict(persistenceError)) {
            await reportError(persistenceError, context);
          }
        });
        return { ...context, state: 'stopping' };
      }
      if (leaseLost || leaseAbort.signal.aborted) {
        return { ...context, state: 'lease_lost' };
      }
      if (
        account.continueLedgerWithinLease !== false &&
        accounts.get(accountKey) === account &&
        active.get(accountKey)?.savedLedgerPage &&
        isLedgerLoadDeadline(error)
      ) {
        pausedWalkKeys.add(accountKey);
      }
      throw error;
    } finally {
      try {
        await commitExecution?.drain();
        clearInterval(renewal);
        if (commitExecution) await renewalWork;
        else leaseFinished = true;
        const completed = !commitExecution || (await commitExecution.complete());
        if (commitExecution && positive && !completed)
          throw new ReportingCommitCoordinationError('Coordinated execution did not complete');
        if (completed) {
          const released = await options.persistence.workLeases.release(lease);
          if (commitExecution && positive) {
            commitExecution.assertSettled();
            if (!released) throw consumerError('WORK_LEASE_LOST', 'The original lease could not be released');
          }
        }
      } catch (cleanupError) {
        if (!failed && commitExecution) throw cleanupError;
        await reportError(cleanupError, context);
      } finally {
        leaseFinished = true;
        clearInterval(renewal);
        if (expiryTimer) clearTimeout(expiryTimer);
        commitExecution?.dispose();
      }
    }
  };

  const runSelectedAccount = (
    account: ReliableReportingConsumerAccountV1<TCredential>,
    reason: ReliableReportingConsumerRunReasonV1
  ): Promise<ReliableReportingConsumerRunResultV1> => {
    const key = runtimeAccountKey(account.consumerScope, account.accountId);
    if (stopped)
      return Promise.resolve({
        ...accountRunContext(account, reason),
        state: 'stopping',
      });
    const existing = active.get(key);
    if (existing) return existing.work;
    const notification =
      reason === 'reporting.delivery_ready' ||
      reason === 'reporting.ledger_changed' ||
      reason === 'reporting.status_changed';
    const runId = options.withLogContext ? randomUUID() : undefined;
    const cursorIdKey = options.withLogContext ? randomBytes(32) : undefined;
    const run = () => runTurns(account, reason, runId, cursorIdKey);
    const work = (
      runId === undefined ? run() : withLogContext({ ...accountRunContext(account, reason), runId, phase: 'run' }, run)
    ).finally(() => {
      cursorIdKey?.fill(0);
      active.delete(key);
    });
    active.set(key, { account, work, runId, retryOwner: notification ? 'notification' : 'scheduler' });
    return work;
  };

  const runSelectedAccountAndReportError = async (
    account: ReliableReportingConsumerAccountV1<TCredential>,
    reason: ReliableReportingConsumerRunReasonV1,
    continuations = 0
  ): Promise<ReliableReportingConsumerRunResultV1 | undefined> => {
    const work = runSelectedAccount(account, reason);
    const key = runtimeAccountKey(account.consumerScope, account.accountId);
    const run = active.get(key);
    const selected = run?.account ?? account;
    const releaseGeneration = retainGeneration(selected);
    try {
      return await work;
    } catch (error) {
      const context = accountRunContext(selected, reason);
      await (run?.runId
        ? withLogContext({ ...context, runId: run.runId, phase: 'run' }, () => reportError(error, context))
        : reportError(error, context));
      // A saved cursor may expire while the roster drains. Resume under a fresh
      // lease with the current account generation. Hard page and record limits
      // share the deadline's error code but cannot benefit from another turn.
      const current = accounts.get(key);
      if (
        continuations > 0 &&
        !stopped &&
        current &&
        run?.savedLedgerPage &&
        run.retryOwner === 'scheduler' &&
        isLedgerLoadDeadline(error)
      ) {
        return runSelectedAccountAndReportError(current, reason, continuations - 1);
      }
      return undefined;
    } finally {
      releaseGeneration();
    }
  };

  // A notification caller owns acknowledgement and must receive terminal
  // errors. Give it the scheduled walk's bounded turns before queue redelivery.
  const runTurns = async (
    account: ReliableReportingConsumerAccountV1<TCredential>,
    reason: ReliableReportingConsumerRunReasonV1,
    runId?: string,
    cursorIdKey?: Uint8Array
  ): Promise<ReliableReportingConsumerRunResultV1> => {
    const key = runtimeAccountKey(account.consumerScope, account.accountId);
    let selected = account;
    for (let turn = 0; ; turn++) {
      // Only the caller that started a walk owns its retry budget. A joined
      // poll can predate the notification and must keep its original reason.
      const releaseGeneration = retainGeneration(selected);
      const accountGenerationToken = selected.accountGenerationToken;
      try {
        return await withAccountSlot(key, () =>
          stopped
            ? Promise.resolve({
                ...accountRunContext(selected, reason),
                state: 'stopping' as const,
              })
            : execute(selected, reason, turn > 0, runId, cursorIdKey, accountGenerationToken)
        );
      } catch (error) {
        const current = accounts.get(key);
        const run = active.get(key);
        if (
          run?.retryOwner !== 'notification' ||
          turn >= MAX_LEDGER_CONTINUATIONS ||
          stopped ||
          !current ||
          !run.savedLedgerPage ||
          !isLedgerLoadDeadline(error)
        ) {
          throw error;
        }
        selected = current;
        run.account = current;
        run.savedLedgerPage = false;
      } finally {
        releaseGeneration();
      }
    }
  };

  // principal.changed: a delivery retry carries the same idempotency_key and is dropped, and
  // a notification that arrives while a scope is being reconciled joins one trailing run.
  const principalChangedSeen = new Map<string, string[]>();
  const principalChangedQueue = new Map<
    string,
    {
      running: Promise<ReliableReportingConsumerRunResultV1[]>;
      queued?: Promise<ReliableReportingConsumerRunResultV1[]>;
      latest?: PrincipalChangedWebhook;
    }
  >();

  const reconcilePrincipalChanged = async (
    consumerScope: string,
    notification: PrincipalChangedWebhook
  ): Promise<ReliableReportingConsumerRunResultV1[]> => {
    await options.onPrincipalChanged?.({ consumerScope, notification });
    const scoped = [...accounts.values()].filter(account => account.consumerScope === consumerScope);
    const results: ReliableReportingConsumerRunResultV1[] = [];
    for (const account of scoped) {
      if (accounts.get(runtimeAccountKey(account.consumerScope, account.accountId)) !== account) continue;
      const result = await runSelectedAccountAndReportError(account, 'principal.changed');
      if (result) results.push(result);
    }
    return results;
  };

  const schedulePrincipalChanged = (
    consumerScope: string,
    notification: PrincipalChangedWebhook
  ): Promise<ReliableReportingConsumerRunResultV1[]> => {
    const entry = principalChangedQueue.get(consumerScope);
    if (entry) {
      entry.latest = notification;
      entry.queued ??= entry.running
        .catch(() => undefined)
        .then(() => {
          principalChangedQueue.delete(consumerScope);
          return schedulePrincipalChanged(consumerScope, entry.latest!);
        });
      return entry.queued;
    }
    const running = reconcilePrincipalChanged(consumerScope, notification).finally(() => {
      const current = principalChangedQueue.get(consumerScope);
      if (current?.running === running && !current.queued) principalChangedQueue.delete(consumerScope);
    });
    principalChangedQueue.set(consumerScope, { running });
    return running;
  };

  /** Read the summary view's subscription_coverage and ask the account for its expectations. */
  const subscriptionExpectedPeriods = async (
    account: ReliableReportingConsumerAccountV1<TCredential>,
    signal: AbortSignal,
    commitExecution?: ReportingCommitExecution
  ): Promise<ExpectedReportingPeriod[]> => {
    const response = (await abortableClient(
      account.reconciliation.client,
      signal,
      account.accountId,
      undefined,
      undefined,
      commitExecution
    ).getReportingStatus(
      { ...withoutChangesAfter(account.reconciliation.request), view: 'summary' } as GetReportingStatusRequest,
      { signal }
    )) as unknown as {
      status?: unknown;
      account_id?: unknown;
      ledger_as_of?: unknown;
      subscription_coverage?: unknown;
    };
    const ledgerAsOf = typeof response.ledger_as_of === 'string' ? Date.parse(response.ledger_as_of) : NaN;
    if (response.status !== 'completed' || response.account_id !== account.accountId || !Number.isFinite(ledgerAsOf)) {
      throw consumerError('INCOMPLETE_SUMMARY', 'get_reporting_status returned an incomplete subscription summary');
    }
    const graceMs = account.subscriptionExpectationGraceMs ?? 0;
    if (!Number.isSafeInteger(graceMs) || graceMs < 0) {
      throw new TypeError('subscriptionExpectationGraceMs must be a non-negative integer');
    }
    const coverage = Array.isArray(response.subscription_coverage)
      ? (response.subscription_coverage as ReportingSubscriptionCoverage[])
      : [];
    const expected = await account.subscriptionExpectations!({
      subscriptionCoverage: coverage,
      now: new Date(ledgerAsOf - graceMs),
      ledgerAsOf: response.ledger_as_of as string,
      signal,
    });
    if (!Array.isArray(expected)) throw new TypeError('subscriptionExpectations must return an array');
    return [...expected];
  };

  const runAccount = (
    accountId: string,
    reason: ReliableReportingConsumerRunReasonV1 = 'manual',
    consumerScope?: string
  ): Promise<ReliableReportingConsumerRunResultV1> => {
    const candidates = accountsById.get(accountId) ?? [];
    const account = consumerScope
      ? candidates.find(candidate => candidate.consumerScope === consumerScope)
      : candidates.length === 1
        ? candidates[0]
        : undefined;
    if (candidates.length > 1 && consumerScope === undefined) {
      return Promise.reject(
        new TypeError(`reporting consumer account ${accountId} is ambiguous; consumerScope is required`)
      );
    }
    if (candidates.length > 0 && consumerScope !== undefined && !account) {
      return Promise.reject(
        new TypeError(`reporting consumer account ${accountId} is not configured for consumerScope ${consumerScope}`)
      );
    }
    if (!account) return Promise.reject(new TypeError(`unknown reporting consumer account ${accountId}`));
    return runSelectedAccount(account, reason);
  };

  return {
    start() {
      if (started || stopped) return;
      started = true;
      if (options.runOnStart !== false) {
        tickPromise = runAll('startup').finally(() => {
          tickPromise = undefined;
          schedule();
        });
      } else {
        schedule();
      }
    },
    stop() {
      if (stopPromise) return stopPromise;
      stopped = true;
      stopPromise = Promise.resolve().then(async () => {
        await Promise.allSettled([tickPromise]);
        await Promise.allSettled([...active.values()].map(({ work }) => work));
        while (generationHolders.size) await Promise.allSettled([...generationHolders]);
        while (generationCallbacks.size) await Promise.allSettled([...generationCallbacks]);
      });
      shutdownAbort.abort(consumerError('WORK_STOPPING', 'reporting consumer is stopping'));
      if (timer) clearTimeout(timer);
      return stopPromise;
    },
    replaceAccounts(configured) {
      if (stopped) throw new Error('Reliable reporting consumer is stopped');
      replaceAccounts(configured);
    },
    runAccount,
    async handleAuthenticatedPrincipalChanged(payload, authentication) {
      const notification = principalChangedNotification(payload);
      if (!notification) return null;
      if (!authentication) throw new TypeError('consumerScope is required for a principal.changed notification');
      boundedString(authentication.consumerScope, 'consumerScope', 4_096);
      const scope = authentication.consumerScope;
      const seen = principalChangedSeen.get(scope) ?? [];
      if (seen.includes(notification.idempotency_key)) return [];
      seen.push(notification.idempotency_key);
      if (seen.length > PRINCIPAL_CHANGED_DEDUPE_WINDOW) seen.shift();
      principalChangedSeen.set(scope, seen);
      try {
        return await schedulePrincipalChanged(scope, notification);
      } catch (error) {
        // A failed delivery must be retryable under the same key.
        const index = seen.indexOf(notification.idempotency_key);
        if (index >= 0) seen.splice(index, 1);
        throw error;
      }
    },
    async handleAuthenticatedNotification(payload, authentication) {
      const notification = reportingNotification(payload);
      if (!notification) return null;
      if (!authentication) {
        throw new TypeError('consumerScope is required for a reporting notification');
      }
      boundedString(authentication.consumerScope, 'consumerScope', 4_096);
      const candidates = accountsById.get(notification.account_id) ?? [];
      const account = candidates.find(candidate => candidate.consumerScope === authentication.consumerScope);
      if (!account) {
        await reportError(
          consumerError(
            'NOTIFICATION_SCOPE_UNRECOGNIZED',
            'authenticated reporting notification does not match the current account roster'
          ),
          {
            consumerScope: authentication.consumerScope,
            accountId: notification.account_id,
            reason: notification.notification_type,
          }
        );
        return null;
      }
      const payloadSha256 = canonicalJsonSha256(payload);
      const notificationIdentity = {
        consumerScope: account.consumerScope,
        accountId: account.accountId,
        idempotencyKey: notification.idempotency_key,
        payloadSha256,
      };
      if (await options.persistence.notifications?.isProcessed(notificationIdentity)) {
        return {
          ...accountRunContext(account, notification.notification_type),
          state: 'duplicate',
        };
      }
      const accountKey = runtimeAccountKey(account.consumerScope, account.accountId);
      const existing = active.get(accountKey);
      if (existing) {
        const joinedAccount = existing.account;
        const releaseGeneration = retainGeneration(joinedAccount);
        try {
          await existing.work;
        } catch (error) {
          await reportError(error, accountRunContext(joinedAccount, notification.notification_type));
        } finally {
          releaseGeneration();
        }
        // A concurrent delivery of this same logical notification may have
        // completed while we waited. Different notifications always receive a
        // follow-up read after the older in-flight snapshot settles.
        if (await options.persistence.notifications?.isProcessed(notificationIdentity)) {
          return {
            ...accountRunContext(account, notification.notification_type),
            state: 'duplicate',
          };
        }
      }
      if (accounts.get(runtimeAccountKey(account.consumerScope, account.accountId)) !== account) return null;
      const result = await runSelectedAccount(account, notification.notification_type);
      if (
        result.state === 'unchanged' ||
        (result.state === 'reconciled' && !hasUnconfirmedEmptyCommit(result.reconciliation))
      ) {
        await options.persistence.notifications?.markProcessed(notificationIdentity);
      }
      return result;
    },
  };
}

function hasUnconfirmedEmptyCommit(result: ReportingReconciliationResult): boolean {
  return result.consumerStatuses.some(
    plan => plan.emptyRevisionCommit === 'deferred' || plan.emptyRevisionCommit === 'failed'
  );
}

function leaseGuardedCheckpointStore(
  store: ReportingCheckpointStore,
  assertLeaseCurrent: () => void
): ReportingCheckpointStore {
  return {
    get: key => store.get(key),
    async put(key, checkpoint) {
      assertLeaseCurrent();
      await store.put(key, checkpoint);
    },
    ...(store.getAdjustment ? { getAdjustment: key => store.getAdjustment!(key) } : {}),
    ...(store.putAdjustment
      ? {
          async putAdjustment(
            key: Parameters<NonNullable<ReportingCheckpointStore['putAdjustment']>>[0],
            checkpoint: Parameters<NonNullable<ReportingCheckpointStore['putAdjustment']>>[1]
          ) {
            assertLeaseCurrent();
            await store.putAdjustment!(key, checkpoint);
          },
        }
      : {}),
  };
}

function leaseGuardedPendingStatusStore(
  store: ReportingPendingConsumerStatusStore,
  lease: ReportingConsumerWorkLeaseV1,
  assertLeaseCurrent: () => void
): ReportingPendingConsumerStatusStore {
  return {
    get: key => store.get(key),
    ...(store.findPending
      ? {
          async findPending(keys: ReportingPendingConsumerStatusKey[], after: string | undefined, limit: number) {
            assertLeaseCurrent();
            const found = await store.findPending!(keys, after, limit);
            assertLeaseCurrent();
            return found;
          },
        }
      : {}),
    async put(key, pending) {
      assertLeaseCurrent();
      await store.put(key, pending, lease);
      assertLeaseCurrent();
    },
    async clear(key, expected) {
      assertLeaseCurrent();
      await store.clear(key, expected, lease);
      assertLeaseCurrent();
    },
  };
}

async function advanceCheckpoint(
  store: ReportingChangesCheckpointStoreV1,
  key: { consumerScope: string; accountId: string },
  expected: string | null,
  checkpoint: string,
  lease?: ReportingConsumerWorkLeaseV1,
  assertLeaseCurrent?: () => void
): Promise<void> {
  assertLeaseCurrent?.();
  const result = await store.compareAndSet(key, expected, checkpoint, lease);
  if (result === 'conflict') {
    throw consumerError('CHANGES_CHECKPOINT_CONFLICT', 'reporting changes checkpoint was concurrently advanced');
  }
}

const periodValidationKeys = Object.keys({
  deliveryConfigId: true,
  deliveryConfigVersion: true,
  reportDefinitionId: true,
  feedPurpose: true,
  reportingProfile: true,
  destinationRef: true,
  deliveryMethod: true,
  requiredFinality: true,
  reconciliationMode: true,
  coverageRequirement: true,
  reportDefinitionUri: true,
  reportDefinitionSha256: true,
  schemaVersion: true,
  schemaUri: true,
  schemaSha256: true,
  schemaDialect: true,
  schemaRefPolicy: true,
  committedMetrics: true,
  metricUnits: true,
  automatedRecoveryWindowSeconds: true,
  deliverySlaSeconds: true,
  officialAfterSeconds: true,
  periodSourceTimezone: true,
  officialFinality: true,
  periodStart: true,
  periodEnd: true,
  membership: true,
  mediaBuyIds: true,
  coverage: true,
  verificationProfile: true,
  canonicalization: true,
} satisfies Record<keyof ExpectedReportingPeriod, true>) as (keyof ExpectedReportingPeriod)[];

function periodValidationPins(period: ExpectedReportingPeriod): Record<string, unknown> {
  const pins: Record<string, unknown> = {};
  for (const key of periodValidationKeys) {
    const value = period[key];
    if (value !== undefined) pins[key] = value;
  }
  return pins;
}

function withoutChangesAfter(
  request: Omit<GetReportingStatusRequest, 'view' | 'pagination'>
): Omit<GetReportingStatusRequest, 'view' | 'pagination' | 'changes_after'> {
  const { changes_after: _changesAfter, ...rest } = request;
  return rest;
}

function accountIdFromRequest(request: Pick<GetReportingStatusRequest, 'account'>): string | undefined {
  const accountId = (request.account as { account_id?: unknown } | undefined)?.account_id;
  if (accountId === undefined) return undefined;
  boundedString(accountId, 'request.account.account_id', 512);
  return accountId;
}

function revisionReadPosition(
  source: Pick<ReportingRevisionReadStateV1, 'revisionReadAfter' | 'revisionReadNewest' | 'revisionReadRotation'> = {}
): ReportingRevisionReadStateV1 {
  return {
    ...(source.revisionReadAfter ? { revisionReadAfter: source.revisionReadAfter } : {}),
    ...(source.revisionReadNewest ? { revisionReadNewest: source.revisionReadNewest } : {}),
    ...(source.revisionReadRotation ? { revisionReadRotation: source.revisionReadRotation } : {}),
  };
}

function abortableClient(
  client: ReportingReconciliationClient,
  runtimeSignal: AbortSignal,
  expectedAccountId: string,
  revisionReadObserver?: {
    interrupted(reportingRevisionId: string): void;
  },
  withPageContext?: <T>(cursor: string | undefined, work: () => Promise<T>) => Promise<T>,
  commitExecution?: ReportingCommitExecution
): ReportingReconciliationClient {
  const signal = (callSignal?: AbortSignal): AbortSignal => combineSignals(callSignal, runtimeSignal);
  const wrapped: ReportingReconciliationClient = {
    getReportingStatus: async (params, options) => {
      const read = () => {
        const callSignal = signal(options?.signal);
        const call = (boundedSignal: AbortSignal) =>
          client.getReportingStatus(params, { ...options, signal: boundedSignal });
        return commitExecution
          ? commitExecution.invoke(
              callSignal,
              (_commit, boundedSignal) => call(boundedSignal),
              undefined,
              false,
              commitExecution.isOptionalRead(options?.signal)
            )
          : call(callSignal);
      };
      const response = await (params.view === 'periods' && withPageContext
        ? withPageContext(params.pagination?.cursor, read)
        : read());
      if (response.account_id !== undefined && response.account_id !== expectedAccountId) {
        throw consumerError(
          'ACCOUNT_SCOPE_MISMATCH',
          'reporting reconciliation returned a different resolved account than the configured durable partition'
        );
      }
      return response;
    },
    syncReportingReceipts: (params, options) =>
      client.syncReportingReceipts(params, { ...options, signal: signal(options?.signal) }),
    ...(client.syncReportingStatus
      ? {
          syncReportingStatus: (
            params: Parameters<NonNullable<typeof client.syncReportingStatus>>[0],
            options?: { signal?: AbortSignal }
          ) => client.syncReportingStatus!(params, { ...options, signal: signal(options?.signal) }),
        }
      : {}),
    ...(client.commitEmptyRevisions
      ? {
          commitEmptyRevisions: async (
            entries: Parameters<NonNullable<typeof client.commitEmptyRevisions>>[0],
            options: { signal: AbortSignal }
          ) => {
            let callSignal = signal(options.signal);
            try {
              runtimeSignal.throwIfAborted();
              const results = await (commitExecution
                ? commitExecution.invoke(
                    callSignal,
                    (commit, boundedSignal) => {
                      callSignal = boundedSignal;
                      return client.commitEmptyRevisions!(entries, { signal: boundedSignal, commit });
                    },
                    entries.map(
                      entry => `${entry.obligation.reporting_obligation_id}:${entry.revision.reporting_revision_id}`
                    )
                  )
                : client.commitEmptyRevisions!(entries, { signal: callSignal }));
              runtimeSignal.throwIfAborted();
              return results;
            } finally {
              if (callSignal.aborted && entries.length) {
                revisionReadObserver?.interrupted(entries[0]!.revision.reporting_revision_id);
              }
            }
          },
        }
      : {}),
    ...(client.getMediaBuyDelivery
      ? {
          getMediaBuyDelivery: async (
            params: Parameters<NonNullable<typeof client.getMediaBuyDelivery>>[0],
            options?: Parameters<NonNullable<typeof client.getMediaBuyDelivery>>[1]
          ) => {
            runtimeSignal.throwIfAborted();
            let callSignal = signal(options?.signal);
            try {
              return await (commitExecution
                ? commitExecution.invoke(callSignal, (commit, boundedSignal) => {
                    callSignal = boundedSignal;
                    return client.getMediaBuyDelivery!(params, { ...options, signal: boundedSignal, commit });
                  })
                : client.getMediaBuyDelivery!(params, { ...options, signal: callSignal }));
            } finally {
              if (callSignal.aborted) revisionReadObserver?.interrupted(params.reporting_revision_id);
            }
          },
        }
      : {}),
  };
  if (commitExecution) bindReportingCommitExecution(wrapped, commitExecution);
  return wrapped;
}

function combineSignals(left: AbortSignal | undefined, right: AbortSignal): AbortSignal {
  if (!left) return right;
  return AbortSignal.any([left, right]);
}

async function callWithDeadline<T>(operation: (signal: AbortSignal) => Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw consumerError('CHANGE_LIMIT_EXCEEDED', CHANGE_DEADLINE_MESSAGE);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = consumerError('CHANGE_LIMIT_EXCEEDED', CHANGE_DEADLINE_MESSAGE);
      controller.abort(error);
      reject(error);
    }, remaining);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([operation(controller.signal), timeout]);
    if (Date.now() >= deadline) {
      throw consumerError('CHANGE_LIMIT_EXCEEDED', CHANGE_DEADLINE_MESSAGE);
    }
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function reportingNotification(value: unknown): ReportingNotificationV1 | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as { notification_type?: unknown; account_id?: unknown };
  if (
    candidate.notification_type !== 'reporting.delivery_ready' &&
    candidate.notification_type !== 'reporting.ledger_changed' &&
    candidate.notification_type !== 'reporting.status_changed'
  ) {
    return null;
  }
  const idempotencyKey = (value as { idempotency_key?: unknown }).idempotency_key;
  try {
    boundedString(candidate.account_id, 'notification.account_id', 512);
    boundedString(idempotencyKey, 'notification.idempotency_key', 255);
  } catch {
    throw consumerError('INVALID_NOTIFICATION', 'reporting notification has invalid identity fields');
  }
  if (idempotencyKey.length < 16 || !/^[A-Za-z0-9_.:-]+$/.test(idempotencyKey)) {
    throw consumerError('INVALID_NOTIFICATION', 'reporting notification has an invalid idempotency key');
  }
  return value as ReportingNotificationV1;
}

function principalChangedNotification(value: unknown): PrincipalChangedWebhook | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as { notification_type?: unknown; idempotency_key?: unknown; reason?: unknown };
  if (candidate.notification_type !== 'principal.changed') return null;
  try {
    boundedString(candidate.idempotency_key, 'notification.idempotency_key', 255);
    boundedString(candidate.reason, 'notification.reason', 128);
  } catch {
    throw consumerError('INVALID_NOTIFICATION', 'principal.changed notification has invalid identity fields');
  }
  return value as PrincipalChangedWebhook;
}

function runtimeAccountKey(consumerScope: string, accountId: string): string {
  return canonicalJsonSha256({ consumerScope, accountId });
}

function consumerError(code: string, message: string): ReportingReconciliationError {
  return new ReportingReconciliationError(code, message);
}

function isReportingConsumerPersistenceConflict(error: unknown): error is ReportingConsumerPersistenceConflictError {
  return (
    error instanceof Error &&
    error.name === ReportingConsumerPersistenceConflictError.name &&
    'code' in error &&
    error.code === ReportingConsumerPersistenceConflictError.code
  );
}

function boundedInteger(value: number, name: string, minimum: number, maximum: number): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`${name} must be an integer from ${minimum} through ${maximum}`);
  }
}

function boundedString(value: unknown, name: string, maxBytes: number): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || Buffer.byteLength(value) > maxBytes) {
    throw new TypeError(`${name} must be a non-empty UTF-8 string of at most ${maxBytes} bytes without NUL`);
  }
}
