/**
 * Reliable Reporting service wiring and conformance runner.
 *
 * `createReliableReportingService` takes any `ReportingLedgerStore`. The PostgreSQL store, the production
 * composition (`createPostgresReliableReportingProductionService`) and ledger maintenance
 * (`reportingLedgerMaintenance`) live in `@adcp/reporting-storage`.
 *
 * The scheduler primitives (`reportingSchedulerDelay`, `rotateReportingRoster`, ...) and
 * `REPORTING_MANAGED_DELIVERY_COMPOSITION_V1` are storage-facing building blocks for compositions such as
 * `@adcp/reporting-storage/service`, covered by the experimental policy below; applications should not use them.
 *
 * Stability policy: https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 *
 * @packageDocumentation
 */
import type { Account } from '../../server/decisioning/account';
import type { RequestContext } from '../../server/decisioning/context';
import type { DecisioningPlatform } from '../../server/decisioning/platform';
import type { ReliableReportingPlatform } from '../../server/decisioning/specialisms/reporting';
import {
  acceptsReportDefinition12,
  REPORT_DEFINITION_CONTRACT_VERSIONS_V1,
  reportingOfferingRequiresAdcp33Error,
  type ReportDefinitionContractVersionV1,
  type ReportingAdcp33OnlyReasonV1,
} from '../../server/reporting-definition-release';
import { scanArgsForCredentials } from '../../server/credential-policy';
import { PlatformConfigError } from '../../server/decisioning/runtime/validate-platform';
import { canonicalize } from '../../utils/jcs';
import type { ReportingDeliveryCapabilities, ReportingDeliveryOffering } from '../../types/tools.generated';
import { ReportingDeliveryOfferingSchema } from '../../types/schemas.generated';
import {
  assertReportingConsumerMismatchEscalation,
  reportingConsumerStatusCapabilityV1,
  reportingEffectiveConsumerMismatchEscalationV1,
  createReportingDeliveryHandler,
  createReportingProducer,
  createReportingStatusHandler,
  createSyncReportingStatusHandler,
  createReportingIssueEventDispatcherV1,
  isReportingLedgerOwedSetV1,
  supportsReportingIssueEventsV1,
  type CreateReportingProducerOptionsV1,
  type ReportingConsumerMismatchEscalationV1,
  type ReportingIssueEventDeliveryV1,
  type ReportingIssueEventDispatcherV1,
  type ReportingIssueObserverV1,
  type ReportingConsumerStatusLedgerStore,
  type ReportingLedgerConfigurationV1,
  type ReportingLedgerStore,
  type ReportingLegacyRevisionReaderV1,
  type ReportingProducerContactV1,
  type ReportingProducerV1,
  type ReportingSourceWithReaderV1,
  type ReportingSubscriptionConfigurationInputV1,
  type ReportingSubscriptionLedgerObligationInputV1,
} from '../ledger';
import {
  reportReportingSchedulerError,
  reportingDeploymentWideAccountIds,
  reportingSchedulerDelay,
  rotateReportingRoster,
} from './scheduler-support';
import { installReportingConfigurationInCallerTransactionV1, reserveReportingBoundaries } from '../ledger/producer';
import type { InlineReportingReplayRetentionV1 } from '../source';
import { listedReportingSourceProductIdsV1 } from '../source/applicability';
import {
  assertReportingCalendarDaySource,
  assertReportingLocalSubdaySchedule,
  assertReportingUtcAlignedSourceTimezone,
  isReportingCalendarDay,
  reportingCalendarDayOrigin,
} from '../ledger/schedule';
import {
  ReportingCoverageConstituentIdentityV1Schema,
  SOURCE_BATCH_MANIFEST_MAX_METRIC_AVAILABILITY_V1,
  ReportingSourceOfferingV1Schema,
  ReportingSourceScopeV1Schema,
  reportingIsSourceLocalMidnightV1,
  reportingScheduleOriginV1,
  reportingUtcOffsetMinutesV1,
  createInlineReportingSourceExecutor,
  reportingIsoDurationMillisecondsV1,
  reportingSourceCapabilitiesV1,
  type InlineReportingDeliveryFetchV1,
  type ReportingSourceExecutorResultV1,
  type ReportingSourceOfferingV1,
} from '../source';

import { createReportingPeriodCalendarV1, reportingLocalDayStartDateV1 } from '../subscriptions/calendar';
import type { ReportingSubscriptionFrozenOwedSetV1 } from '../subscriptions/engine';
import type { PrincipalRef } from '../../server/principal/types';
import type { PrincipalLifecycleRuntime } from '../../server/principal/runtime';
import { reportingSubscriptionDestinationForAccount } from '../../server/principal/reporting-subscriptions';
import { isReportingStorage, requireDurable, type ReportingStorage } from '../../storage';
import {
  checkReportingSubscriptionOfferingsV1,
  reportingConfigurationCapabilitiesV1,
} from '../subscriptions/capabilities';
import {
  assertReportingTaskGrantedV1,
  type ReliableReportingSubscriptionsOptionsV1,
  withReportingSubscriptionCoverageV1,
} from './subscriptions';
import {
  createManagedReportingSubscriptions,
  isManagedSubscriptionOptions,
  type ExplainCoverageInput,
  type SubscriptionGrants,
  type SubscriptionOptions,
  type SubscriptionPlanningFailure,
} from './managed';
import type { CoverageTrace } from '../subscriptions/explain';

const ADAPTER_SCOPE_KEY = '_adcp_reporting_adapter';

/** Undeclared definitions already warned about in this process, so each is named once. */
const warnedUndeclaredReportDefinitions = new Set<string>();

/**
 * Offerings this service serves to AdCP 3.3 callers only, with the reason: those whose definition
 * `reportDefinitionVersions` declares 1.2, and, under `withhold_from_pre_3_3`, those it does not
 * declare. Under the default, each undeclared offering is named once with the entry to add. Keys
 * match case-insensitively, as in the Python SDK.
 */
function reportingAdcp33OnlyOfferings(
  deliveryOfferings: readonly ReportingDeliveryOffering[],
  versions: Readonly<Record<string, ReportDefinitionContractVersionV1>> | undefined,
  undeclared: 'assume_pre_1_2' | 'withhold_from_pre_3_3' = 'assume_pre_1_2'
): ReadonlyMap<string, ReportingAdcp33OnlyReasonV1> {
  if (undeclared !== 'assume_pre_1_2' && undeclared !== 'withhold_from_pre_3_3') {
    throw new TypeError("undeclaredReportDefinitions must be 'assume_pre_1_2' or 'withhold_from_pre_3_3'");
  }
  if (versions !== undefined && (versions === null || typeof versions !== 'object' || Array.isArray(versions))) {
    throw new TypeError('reportDefinitionVersions must map report_definition_sha256 values to contract versions');
  }
  const declared = new Map<string, ReportDefinitionContractVersionV1>();
  for (const [sha256, version] of Object.entries(versions ?? {})) {
    if (!/^[A-Fa-f0-9]{64}$/.test(sha256)) {
      throw new TypeError(
        `reportDefinitionVersions key ${JSON.stringify(sha256)} must be a hex report_definition_sha256`
      );
    }
    if (!REPORT_DEFINITION_CONTRACT_VERSIONS_V1.includes(version)) {
      throw new TypeError(
        `reportDefinitionVersions[${JSON.stringify(sha256)}] must be one of ${REPORT_DEFINITION_CONTRACT_VERSIONS_V1.join(', ')}`
      );
    }
    const key = sha256.toLowerCase();
    if (declared.has(key) && declared.get(key) !== version) {
      throw new TypeError(`reportDefinitionVersions declares ${key} twice with different versions`);
    }
    declared.set(key, version);
  }
  const adcp33Only = new Map<string, ReportingAdcp33OnlyReasonV1>();
  for (const offering of deliveryOfferings) {
    const version = declared.get(offering.report_definition_sha256.toLowerCase());
    if (version === '1.2') adcp33Only.set(offering.offering_id, '1.2');
    else if (version === undefined && undeclared === 'withhold_from_pre_3_3') {
      adcp33Only.set(offering.offering_id, 'undeclared');
    }
    const warningKey = `${offering.offering_id}\u0000${offering.report_definition_sha256}`;
    if (
      version === undefined &&
      undeclared === 'assume_pre_1_2' &&
      !warnedUndeclaredReportDefinitions.has(warningKey)
    ) {
      warnedUndeclaredReportDefinitions.add(warningKey);
      console.warn(
        `[adcp/reporting] Reporting offering ${JSON.stringify(offering.offering_id)} (report_definition_sha256 ` +
          `${offering.report_definition_sha256}, ${offering.report_definition_uri}) has no reportDefinitionVersions ` +
          'entry, so it is served to callers pinned below AdCP 3.3 as a 1.0 or 1.1 definition. A 1.2 definition ' +
          'left undeclared is served to pre-3.3 buyers, which must reject it. Add ' +
          `reportDefinitionVersions: { '${offering.report_definition_sha256}': '<its contract_version>' }.`
      );
    }
  }
  return adcp33Only;
}

/** The intentionally small provider boundary: one bounded slice fetch plus immutable metadata. */
export interface ReliableReportingAdapterV1 {
  readonly sourceOffering: ReportingSourceOfferingV1;
  readonly deliveryOffering: ReportingDeliveryOffering;
  /** Additional contracts accepted for installed configurations under this offering ID. */
  readonly installedOfferings?: readonly ReportingSourceOfferingV1[];
  /**
   * Adapted through the bounded inline executor, which retains every admitted
   * execution so an admitted key stays replayable — and therefore caps a scope
   * at 100 slices. A scheduled feed that outlives that ceiling must supply
   * `executor`, or opt in to `inlineReplayRetention`; without one of those it
   * terminalizes with QUOTA_EXHAUSTED and does not recover.
   */
  readonly fetchSlice?: InlineReportingDeliveryFetchV1;
  /**
   * Explicit bounded replay window for the inline executor. Trades the lifetime
   * replay guarantee for a feed that keeps producing; never applied silently.
   */
  readonly inlineReplayRetention?: InlineReportingReplayRetentionV1;
  /**
   * Escape hatch for feeds the inline executor cannot serve: pagination,
   * durable staged objects, or replay that must survive process restarts.
   * Mutually exclusive with `fetchSlice`.
   */
  readonly executor?: ReportingSourceWithReaderV1;
}

/**
 * The media-buy/package denominator this account's credential is authorized to
 * report on. `mediaBuyIds` is always derived from `constituents`, so the two
 * can never disagree.
 */
export interface ReliableReportingCoverageV1 {
  constituents: ReportingLedgerConfigurationV1['constituents'];
  packageBindings?: ReportingLedgerConfigurationV1['packageBindings'];
}

export interface ReliableReportingSourceRouteV1 {
  /** Key in `adapters`; selected by trusted host code, never by buyer input. */
  adapterId: string;
  /** Durable non-secret upstream identifiers used to re-derive authorization per request. */
  sourceScope: Record<string, unknown>;
  /** Trusted upstream reporting clock for this account/scope. */
  sourceTimezone: string;
}

type LedgerInstallInput = Omit<
  ReportingLedgerConfigurationV1,
  | 'configurationId'
  | 'installedAt'
  | 'semanticFingerprint'
  | 'calendarRules'
  | 'historyStart'
  | 'historyStartOrdinal'
  | 'planningEnd'
  | 'subscription'
  | 'owedSet'
  | 'account'
  | 'sourceScope'
  | 'sourceTimezone'
  | 'sourceSettings'
  | 'contract'
  | 'constituents'
  | 'mediaBuyIds'
  | 'packageBindings'
>;

/**
 * Seller-resolved configuration facts. `currency`, account identity, source
 * scope, timezone, and source contract are deliberately absent.
 */
export interface ReliableReportingConfigurationInputV1 extends LedgerInstallInput {
  sourceSettings: Omit<ReportingLedgerConfigurationV1['sourceSettings'], 'currency'>;
  /** Optional assertion from the commercial flow; disagreement fails closed. */
  expectedCurrency?: string;
  /** Optional assertion from account setup; disagreement fails closed. */
  expectedSourceTimezone?: string;
  /** Optional assertion of the requested media-buy scope; disagreement fails closed. */
  expectedMediaBuyIds?: readonly string[];
}

export interface ReliableReportingInstallContextV1<TCtxMeta = Record<string, unknown>> {
  /** Must be the framework-resolved account from RequestContext. */
  account: Pick<Account<TCtxMeta>, 'id' | 'ctx_metadata'>;
  /** Trusted host history entitlement; never copy from buyer configuration input. */
  historyStart?: string;
  /**
   * The release the request was served at: pass `ctx.servedAdcpVersion`. A caller pinned below
   * AdCP 3.3 is then refused an offering that serves 3.3 callers only (see
   * `reportDefinitionVersions`). Absent means the SDK's pinned release. `createAdcpServerFromPlatform`
   * already refuses such entries before `accounts.upsert` runs; this covers a `sync_accounts` handler
   * supplied another way.
   */
  servedAdcpVersion?: string;
}

export type ReliableReportingCallerConfigurationV1 = Omit<
  ReportingLedgerConfigurationV1,
  'historyStart' | 'historyStartOrdinal' | 'planningEnd' | 'subscription' | 'owedSet'
> & {
  historyStart?: never;
  historyStartOrdinal?: never;
  planningEnd?: never;
  subscription?: never;
  owedSet?: never;
};

export type ReliableReportingCallerInstallContextV1<TCtxMeta = Record<string, unknown>> = Omit<
  ReliableReportingInstallContextV1<TCtxMeta>,
  'historyStart'
> & {
  historyStart?: never;
};

export interface ReliableReportingCallerConfigurationRecordV1 {
  data: ReportingLedgerConfigurationV1;
}

export interface ReliableReportingCallerAuthorityV1<TCtxMeta = Record<string, unknown>> {
  resolveSource(
    account: Pick<Account<TCtxMeta>, 'id' | 'ctx_metadata'>,
    configuration: Readonly<ReliableReportingConfigurationInputV1>
  ): ReliableReportingSourceRouteV1 | Promise<ReliableReportingSourceRouteV1>;
  resolveCurrency(
    account: Pick<Account<TCtxMeta>, 'id' | 'ctx_metadata'>,
    configuration: Readonly<ReliableReportingConfigurationInputV1>
  ): string | Promise<string>;
  resolveCoverage(
    account: Pick<Account<TCtxMeta>, 'id' | 'ctx_metadata'>,
    configuration: Readonly<ReliableReportingConfigurationInputV1>
  ): ReliableReportingCoverageV1 | Promise<ReliableReportingCoverageV1>;
}

export interface ReliableReportingCallerAuthorizationV1 {
  accountId: string;
  projectionId: string;
  fenceRevision: string;
}

export interface ReliableReportingCallerTransactionPortV1 {
  listConfigurations(accountId: string): Promise<readonly ReliableReportingCallerConfigurationRecordV1[]>;
  putConfiguration(
    configuration: ReliableReportingCallerConfigurationV1,
    authorization: ReliableReportingCallerAuthorizationV1
  ): Promise<{ inserted: boolean; record: ReliableReportingCallerConfigurationRecordV1 }>;
}

interface ReliableReportingSchedulerBaseOptionsV1 {
  intervalMilliseconds: number;
  maxObligationsPerAccount?: number;
  maxWorkerIterationsPerAccount?: number;
  maxHistoryObligationsPerSource?: number;
  maxHistorySlicesPerSource?: number;
  /** Bounded transactional notification claims per auxiliary pass. Defaults to 25. */
  notificationRecoveryLimit?: number;
  /** Independent notification recovery workers. Defaults to 4. */
  notificationRecoveryConcurrency?: number;
  /** Bounded webhook-outbox claims per auxiliary pass. Defaults to 10. */
  webhookRecoveryLimit?: number;
  retryDelayMilliseconds?: number;
  executionDeadlineMilliseconds?: number;
  settlementGraceMilliseconds?: number;
  onError?: (error: unknown) => void | Promise<void>;
  /**
   * Destination for the scheduler's own warn-level diagnostics. Defaults to
   * `console.warn`.
   *
   * The scheduler is a durable background loop: a roster resolver that keeps
   * throwing runs zero tenants every interval, and a tenant whose cycle keeps
   * failing produces nothing, in both cases indefinitely and by design — the
   * loop must not die. That makes silence the dangerous outcome, so a failure
   * no `onError` was configured to observe is warned here instead of dropped.
   *
   * A configured `onError` owns reporting and nothing is warned alongside it,
   * so an adopter's own pipeline is never duplicated. The one exception is an
   * `onError` that itself throws: it would otherwise take both its own failure
   * and the one it was handed down with it.
   *
   * Messages carry the failure phase, the account when there is one, and the
   * error's `message` passed through credential redaction — never a stack,
   * never the error object. Pass `{ warn: () => {} }` to opt out entirely.
   */
  logger?: { warn: (message: string) => void };
}

export type ReliableReportingSchedulerOptionsV1 = ReliableReportingSchedulerBaseOptionsV1 &
  (
    | { /** Explicit opt-in to scanning every account in the ledger. */ deploymentWide: true; accountIds?: never }
    | {
        deploymentWide?: false;
        accountIds: readonly string[] | (() => readonly string[] | Promise<readonly string[]>);
      }
  );

interface ReliableReportingCycleBaseOptionsV1 {
  now?: Date;
  maxObligations?: number;
  maxWorkerIterations?: number;
  /** Per source offering planning budget in this cycle; defaults to maxObligations. Zero pauses planning history. */
  maxHistoryObligationsPerSource?: number;
  /** Per source offering execution budget in this cycle; defaults to 10. Zero pauses executing history. */
  maxHistorySlicesPerSource?: number;
  retryDelayMilliseconds?: number;
  executionDeadlineMilliseconds?: number;
  settlementGraceMilliseconds?: number;
  signal?: AbortSignal;
}

export type ReliableReportingCycleOptionsV1 = ReliableReportingCycleBaseOptionsV1 &
  ({ deploymentWide: true; accountId?: never } | { deploymentWide?: false; accountId: string });

export interface CreateReliableReportingServiceOptionsV1<TCtxMeta = Record<string, unknown>> {
  /**
   * The one storage decision: `memoryStorage()` from `@adcp/sdk/storage`, or `postgresStorage({ pool })`
   * from `@adcp/reporting-storage`. It supplies the ledger, the reporting-subscription engine state and
   * the principal records. Process-local storage is refused outside `NODE_ENV=test|development`
   * (`REPORTING_STORAGE_NOT_DURABLE`), and the first cycle runs `storage.checkSchema()`. Pass `storage`
   * or `store`, not both.
   *
   * @experimental Reporting storage (AdCP 3.3).
   */
  storage?: ReportingStorage;
  /** The ledger store. Required without `storage`; `storage.ledger` otherwise. */
  store?: ReportingLedgerStore;
  adapters: Readonly<Record<string, ReliableReportingAdapterV1>>;
  /**
   * Each advertised report definition's `contract_version`, keyed by the offering's hex
   * `report_definition_sha256` (matched case-insensitively), so a declaration cannot drift from the
   * definition the offering pins.
   *
   * Callers pinned below AdCP 3.3 accept only 1.0 and 1.1 definitions, so an offering whose
   * definition is 1.2 serves 3.3 callers only (`core/reporting-report-definition.json`
   * `x-adcp-validation.package_dimension`, adcontextprotocol/adcp#8983):
   * `createAdcpServerFromPlatform` drops it from their `get_adcp_capabilities` and refuses their
   * `sync_accounts` `reporting_delivery_configs` naming it with `UNSUPPORTED_FEATURE`, and a server
   * pinned below 3.3 refuses to start with it. Products are the seller's own catalog: filter 1.2
   * offering ids out of `reporting_capabilities.reporting_delivery_offering_ids` in products served to
   * pre-3.3 callers yourself.
   */
  reportDefinitionVersions?: Readonly<Record<string, ReportDefinitionContractVersionV1>>;
  /**
   * How to serve an advertised offering `reportDefinitionVersions` does not declare.
   * `'assume_pre_1_2'` (default) serves it to every caller as a 1.0 or 1.1 definition, as before,
   * and warns once at construction with the entry to add. `'withhold_from_pre_3_3'` serves it to
   * 3.3 callers only.
   */
  undeclaredReportDefinitions?: 'assume_pre_1_2' | 'withhold_from_pre_3_3';
  contact: ReportingProducerContactV1;
  resolveSource(
    account: Pick<Account<TCtxMeta>, 'id' | 'ctx_metadata'>,
    configuration: Readonly<ReliableReportingConfigurationInputV1>
  ): ReliableReportingSourceRouteV1 | Promise<ReliableReportingSourceRouteV1>;
  resolveCurrency(
    account: Pick<Account<TCtxMeta>, 'id' | 'ctx_metadata'>,
    configuration: Readonly<ReliableReportingConfigurationInputV1>
  ): string | Promise<string>;
  /**
   * Authorize and derive the media-buy/package denominator for this account.
   *
   * This is an authorization boundary, not a convenience: `sourceScope` may
   * legitimately resolve to a shared upstream network, so the constituent list
   * is the only thing separating one buyer's orders from another's on that
   * network. It must be derived from the resolved account, never echoed from
   * the buyer's declaration.
   */
  resolveCoverage(
    account: Pick<Account<TCtxMeta>, 'id' | 'ctx_metadata'>,
    configuration: Readonly<ReliableReportingConfigurationInputV1>
  ): ReliableReportingCoverageV1 | Promise<ReliableReportingCoverageV1>;
  /** Enables authenticated consumer-scoped status reads and sync_reporting_status. */
  resolveConsumerId?: (context: RequestContext<Account<TCtxMeta>>) => string | Promise<string>;
  consumerMismatchEscalation?: ReportingConsumerMismatchEscalationV1;
  automatedRecoveryWindowSeconds: number;
  /** Ledger metadata retention commitment advertised to buyers. */
  statusRetentionDays: number;
  subscribers?: CreateReportingProducerOptionsV1['subscribers'];
  /**
   * Called once per lifecycle transition of a `CONSUMER_STATUS_MISMATCH` occurrence (`opened`, `escalated`,
   * `resolved`), so the seller hears about a caller-scoped issue without waiting for the buyer to poll.
   *
   * - **When.** The ledger records `opened` and `resolved` in the same transaction as the write that caused
   *   them (a `sync_reporting_status` statement, a revision commit). Each `runCycle` sweeps escalations
   *   (`escalated` once `openedAt` passes `consumerMismatchEscalation.escalationSeconds`) and then delivers
   *   committed events, each occurrence's in recording order. Without `runCycle` (`start()` or your own
   *   scheduler) events are recorded but the observer is never called, and `escalated` is never recorded.
   * - **At least once.** A cycle that stops after the observer returned but before the event was marked
   *   delivered delivers it again with the same `eventId`. Deduplicate on it.
   * - **Never in the buyer's call.** An observer that throws, or an async one past 10 seconds, is retried on a
   *   later cycle after a backoff of 30 seconds doubling to one hour, with no limit. The failure goes to the
   *   scheduler's `onError` as a `ReportingIssueObserverError`, and to `runCycle`'s `issueEvents.errors`.
   * - **Kinds.** TypeScript stores never emit `acknowledged` or `waived` yet: the ledger has no operator
   *   issue-state API. The kinds are in the type for parity with the Python SDK.
   *
   * Needs a store that records issue events: `memoryStorage()`, or `postgresStorage({ pool })` from
   * `@adcp/reporting-storage` with migration `0012 reporting_issue_events` applied. Refused at construction
   * against any other store, and at the first cycle before the table exists. A closed occurrence (resolved,
   * statement superseded or obligation gone) is pruned seven days after its last event was delivered; an open
   * one is never pruned.
   *
   * @experimental Reliable Reporting issue observer: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
   */
  issueObserver?: ReportingIssueObserverV1;
  /**
   * Opt in to scheduled ledger maintenance (retention, compaction, change-feed pruning, abandoned-upload
   * sweeps) for a Core-only deployment. `start()` runs it at most once per `intervalMilliseconds`;
   * `runMaintenance()` runs it on demand for a host with its own scheduler.
   *
   * The SDK does not know what maintenance a store needs: the option takes a factory, called once at
   * construction with the store and the retention and recovery-window commitments this service advertises
   * to buyers, so maintenance can never retire a period earlier than that retention. For the PostgreSQL
   * store, pass `reportingLedgerMaintenance({ ... })` from `@adcp/reporting-storage`. A factory that
   * throws fails service construction, not the first scheduled pass. The production service in
   * `@adcp/reporting-storage/service` runs maintenance itself and does not take this option.
   */
  maintenance?: ReliableReportingMaintenanceFactoryV1;
  /**
   * Serve exact revision reads (`get_media_buy_delivery`) for revisions this
   * ledger does not hold, such as a seller's pre-cutover ledger tables. The
   * SDK ledger answers first; the reader is called with the same request and
   * context only when the SDK has no such revision for the resolved account.
   * It is never called for an SDK-owned revision that is expired or has
   * unavailable or corrupt rows, nor on capacity or other errors. A
   * `null`/`undefined` result becomes the SDK's own nondisclosing
   * `REFERENCE_NOT_FOUND`.
   *
   * The reader owns authorization: it MUST scope its lookup by
   * `context.account` and return `null` for another account's revision. Read
   * only; never write to the SDK ledger from it. See
   * `docs/guides/REPORTING-LEDGER-CUTOVER.md`.
   */
  legacyRevisionReader?: ReportingLegacyRevisionReaderV1;
  /**
   * Opt in to principal-level reporting subscriptions (experimental
   * `media_buy.reporting_subscriptions`, AdCP 3.3). Advertises `configuration_tasks` with
   * `sync_principal` and the `subscriptions` block, and adds `subscription_coverage[]` to
   * `get_reporting_status` summary and periods views. Pair it with a principal runtime
   * created with `reportingSubscriptions` and a reporting subscription engine from
   * `@adcp/sdk/reporting/advanced`, where this option's type is also published. Without it
   * capabilities and responses are unchanged.
   */
  subscriptions?: SubscriptionOptions<TCtxMeta> | ReliableReportingSubscriptionsOptionsV1<TCtxMeta>;
  /**
   * @deprecated Renamed `subscriptions`, the service's one reporting-subscription block. Passing both
   * is a configuration error. This alias is removed in a later beta.
   */
  reportingSubscriptions?: ReliableReportingSubscriptionsOptionsV1<TCtxMeta>;
}

/**
 * Outcome of one maintenance task. A task that resolved but could not process some items is `completed`
 * with `partialFailure` set; the pass resumes those items next time.
 */
export type ReliableReportingMaintenanceTaskResultV1 =
  | {
      readonly task: string;
      readonly status: 'completed';
      readonly result: unknown;
      readonly partialFailure?: Error;
    }
  | { readonly task: string; readonly status: 'failed'; readonly error: unknown };

/** One scheduled maintenance pass, as built by a {@link ReliableReportingMaintenanceFactoryV1}. */
export interface ReliableReportingMaintenanceV1 {
  /** Minimum time between scheduled passes. A positive safe integer. */
  readonly intervalMilliseconds: number;
  /**
   * Run one pass. Tasks are isolated: a task failure is reported in its result, never thrown. `report`
   * is awaited, in task order, for every task that rejected or partially failed, unless `signal` has
   * aborted (an abort is shutdown, not a fault).
   */
  run(input: {
    signal?: AbortSignal | undefined;
    report?: (error: unknown) => Promise<void>;
  }): Promise<readonly ReliableReportingMaintenanceTaskResultV1[]>;
}

/** What the service tells a maintenance factory about the store it will maintain. */
export interface ReliableReportingMaintenanceContextV1 {
  readonly store: ReportingLedgerStore;
  /** The `statusRetentionDays` this service advertises. */
  readonly statusRetentionDays: number;
  /** The `automatedRecoveryWindowSeconds` this service advertises. */
  readonly automatedRecoveryWindowSeconds: number;
}

/**
 * Builds the maintenance for one service. Throw from it to refuse a configuration the store cannot
 * serve; the service lets the error reach the caller of `createReliableReportingService`.
 */
export type ReliableReportingMaintenanceFactoryV1 = (
  context: ReliableReportingMaintenanceContextV1
) => ReliableReportingMaintenanceV1;

/**
 * Composition token, for packages that compose this service with a managed-delivery runtime (such as
 * `createPostgresReliableReportingProductionService` in `@adcp/reporting-storage/service`). Such a
 * composition passes `{ [REPORTING_MANAGED_DELIVERY_COMPOSITION_V1]: store }`, naming the very `store` it passes
 * as `store`, so the Core service accepts the managed-delivery and reconciled-billing offerings that only that
 * composition can serve. A plain Core service refuses them.
 *
 * It is an assertion by the composer, not an authentication boundary: it keeps a Core-only service from
 * advertising capabilities it has no runtime for by accident (the value must be the store itself, so a copied
 * `true` does nothing). It is a `Symbol.for` key so it holds across duplicate copies of the SDK. Applications
 * should not use it.
 *
 * @experimental Storage-facing building block: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export const REPORTING_MANAGED_DELIVERY_COMPOSITION_V1: unique symbol = Symbol.for(
  '@adcp/sdk/reporting/managed-delivery-composition'
) as never;

export interface ReliableReportingSetupV1 {
  readonly component: 'reliable-reporting-core';
  /** The store's own `migrations`: what to apply before first use. Empty for a store that needs none. */
  readonly migrations: readonly string[];
  readonly requiresIsolatedLedgerDatabaseAcknowledgement: true;
}

export interface ReliableReportingServiceV1<TCtxMeta = Record<string, unknown>> {
  readonly setup: ReliableReportingSetupV1;
  readonly capabilities: ReportingDeliveryCapabilities;
  readonly producer: ReportingProducerV1;
  readonly platform: ReliableReportingPlatform<TCtxMeta>;
  readonly running: boolean;
  /**
   * The resolved reporting-subscription wiring (the engine and its hooks), whether the
   * `subscriptions` block was managed or advanced. For compositions such as the production service
   * in `@adcp/reporting-storage/service`; applications should not use it.
   *
   * @experimental Storage-facing building block: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
   */
  readonly subscriptionWiring?: ReliableReportingSubscriptionsOptionsV1<TCtxMeta>;
  /**
   * With the managed `subscriptions` block: push grant changes into the grant journal
   * (`grants.changed`).
   *
   * @experimental Reporting subscriptions (AdCP 3.3).
   */
  readonly grants?: SubscriptionGrants;
  /**
   * Why a period is or is not owed, from the engine's own state: one `CoverageTrace` (`side:
   * 'seller'`) per subscription, buy, offering and period. The same JSON a buyer's
   * `client.reporting.explain` returns, plus `seller_only` (send `coverageTraceForBuyer(trace)` if
   * it leaves the seller). Present with the managed `subscriptions` block.
   *
   * @experimental Reporting subscriptions (AdCP 3.3).
   */
  explainCoverage?(input: ExplainCoverageInput): Promise<CoverageTrace[]>;
  /**
   * With the managed `subscriptions` block: the principal runtime the section is installed on, the one
   * passed as `subscriptions.principals` or the one built over `storage.principals`. Serve
   * `get_principal` and `sync_principal` with `protocol: service.principals.protocol`.
   *
   * @experimental Reporting subscriptions (AdCP 3.3).
   */
  readonly principals?: PrincipalLifecycleRuntime;
  /**
   * The `storage` the service was created with.
   *
   * @experimental Reporting storage (AdCP 3.3).
   */
  readonly storage?: ReportingStorage;
  installConfiguration(
    configuration: ReliableReportingConfigurationInputV1,
    context: ReliableReportingInstallContextV1<TCtxMeta>
  ): Promise<ReportingLedgerConfigurationV1>;
  installConfigurationInCallerTransaction(
    configuration: ReliableReportingConfigurationInputV1,
    context: ReliableReportingCallerInstallContextV1<TCtxMeta>,
    authority: ReliableReportingCallerAuthorityV1<TCtxMeta>,
    port: ReliableReportingCallerTransactionPortV1,
    authorization: ReliableReportingCallerAuthorizationV1
  ): Promise<ReportingLedgerConfigurationV1>;
  /** Trusted host operation; does not change the generation version or installedAt. */
  extendConfigurationHistory(input: {
    configurationId: string;
    historyStart: string;
  }): Promise<ReportingLedgerConfigurationV1>;
  endConfigurationPlanning(input: {
    account_id: string;
    configurationId: string;
    planningEnd: string;
  }): ReturnType<ReportingProducerV1['endConfigurationPlanning']>;
  /**
   * Returns the same platform object, narrowed to also carry `reporting`.
   * The input type is preserved: widening to `DecisioningPlatform` would erase
   * literal `capabilities.specialisms` and adopter-declared members, and
   * `createAdcpServerFromPlatform` enforces specialism-required tools off
   * exactly those types.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  install<TPlatform extends DecisioningPlatform<any, TCtxMeta>>(
    platform: TPlatform
  ): TPlatform & { reporting: ReliableReportingPlatform<TCtxMeta> };
  /** Publish only the latest elapsed period of each matching sub-day definition. */
  runLatestClosedSubdayPeriods(options: { now: Date; accountId?: string; definitionIds?: readonly string[] }): Promise<{
    planned: number;
    claimed: number;
    revisionsCommitted: number;
    notReady: number;
    failed: number;
    reconcilesDeferred: number;
    configurationFailures: Array<{ configurationId: string; error: unknown }>;
    lockContendedConfigurationIds?: string[];
  }>;
  runCycle(options: ReliableReportingCycleOptionsV1): Promise<{
    planned: number;
    claimed: number;
    revisionsCommitted: number;
    notReady: number;
    failed: number;
    lockContendedConfigurationIds?: string[];
    /**
     * With the managed `subscriptions` block: the reconcile and planning failures of this cycle,
     * one per principal or subscription. A failure never rejects the cycle.
     */
    subscriptionPlanningFailures?: SubscriptionPlanningFailure[];
    /**
     * With `issueObserver`: what this cycle's issue-event delivery did. Observer and store failures are in
     * `errors` (and go to the scheduler's `onError`); they never reject the cycle.
     *
     * @experimental Reliable Reporting issue observer.
     */
    issueEvents?: ReportingIssueEventDeliveryV1;
  }>;
  /**
   * Run one ledger-maintenance pass now and return each task's outcome. For
   * hosts that run their own scheduler instead of `start()`. A task failure is
   * reported in its result, not thrown. Requires the `maintenance` option.
   */
  runMaintenance(options?: { signal?: AbortSignal }): Promise<readonly ReliableReportingMaintenanceTaskResultV1[]>;
  start(options: ReliableReportingSchedulerOptionsV1): void;
  stop(): Promise<void>;
}

/**
 * Compose the existing source executor, ledger producer, protocol handlers,
 * and scheduler into one Reliable Reporting Core lifecycle owner.
 */
/** Resolve `storage` into the ledger store, refusing both, neither and process-local production storage. */
function withStorage<TCtxMeta>(
  input: CreateReliableReportingServiceOptionsV1<TCtxMeta>
): CreateReliableReportingServiceOptionsV1<TCtxMeta> & { store: ReportingLedgerStore } {
  const storage = input.storage;
  if (storage === undefined) {
    if (!input.store) {
      throw new PlatformConfigError(
        'Reliable Reporting needs storage. Pass storage: memoryStorage() (@adcp/sdk/storage) or postgresStorage({ pool }) (@adcp/reporting-storage).',
        { configField: 'storage' }
      );
    }
    return input as CreateReliableReportingServiceOptionsV1<TCtxMeta> & { store: ReportingLedgerStore };
  }
  if (input.store !== undefined) {
    throw new PlatformConfigError('Pass storage or store, not both. storage already supplies the ledger.', {
      configField: 'store',
    });
  }
  if (!isReportingStorage(storage)) {
    throw new PlatformConfigError(
      'storage must be memoryStorage() (@adcp/sdk/storage) or postgresStorage({ pool }) (@adcp/reporting-storage).',
      { configField: 'storage' }
    );
  }
  requireDurable(storage.durability === 'durable', { stores: 'memoryStorage()' });
  return { ...input, store: storage.ledger };
}

const SIMULATED_CLOCK_ENVIRONMENTS: ReadonlySet<string> = new Set(['test', 'development']);

export function createReliableReportingService<TCtxMeta = Record<string, unknown>>(
  input: CreateReliableReportingServiceOptionsV1<TCtxMeta>
): ReliableReportingServiceV1<TCtxMeta> {
  // The current cycle's simulated now, read by inline executors under a simulated clock.
  let simulatedNow: Date | undefined;
  const options = withStorage(input);
  const storage = options.storage;
  // Startup refuses a schema that is behind; run once, retried after a failure.
  let schemaChecked: Promise<void> | undefined;
  const checkSchema = (): Promise<void> => {
    if (!storage) return Promise.resolve();
    schemaChecked ??= storage.checkSchema().catch(error => {
      schemaChecked = undefined;
      throw error;
    });
    return schemaChecked;
  };
  const allowManagedDelivery =
    (
      options as CreateReliableReportingServiceOptionsV1<TCtxMeta> & {
        [REPORTING_MANAGED_DELIVERY_COMPOSITION_V1]?: ReportingLedgerStore;
      }
    )[REPORTING_MANAGED_DELIVERY_COMPOSITION_V1] === options.store;
  const adapterEntries = Object.entries(options.adapters);
  if (adapterEntries.length === 0) throw new TypeError('Reliable reporting requires at least one adapter');
  positiveInteger(options.automatedRecoveryWindowSeconds, 'automatedRecoveryWindowSeconds');

  const sources = new Map<string, ReportingSourceWithReaderV1>();
  const inlineAdapterIds = new Set<string>();
  const adapterOfferings = new Map<string, ReportingSourceOfferingV1>();
  const offerings = new Map<string, ReportingSourceOfferingV1>();
  const installedOfferings: ReportingSourceOfferingV1[] = [];
  const deliveryOfferings: ReportingDeliveryOffering[] = [];
  for (const [adapterId, adapter] of adapterEntries) {
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(adapterId)) throw new TypeError('Reporting adapter IDs must be bounded IDs');
    const sourceOffering = ReportingSourceOfferingV1Schema.parse(structuredClone(adapter.sourceOffering));
    const deliveryOffering = ReportingDeliveryOfferingSchema.parse(
      structuredClone(adapter.deliveryOffering)
    ) as ReportingDeliveryOffering;
    if (offerings.has(sourceOffering.offeringId)) throw new TypeError('Reporting offering IDs must be unique');
    if ((adapter.fetchSlice === undefined) === (adapter.executor === undefined)) {
      throw new TypeError('Each reporting adapter requires exactly one of fetchSlice or executor');
    }
    if (adapter.fetchSlice !== undefined) inlineAdapterIds.add(adapterId);
    const source =
      adapter.executor ??
      createInlineReportingSourceExecutor(adapter.fetchSlice!, sourceOffering, {
        ...(adapter.inlineReplayRetention ? { replayRetention: adapter.inlineReplayRetention } : {}),
        ...(adapter.installedOfferings ? { installedOfferings: adapter.installedOfferings } : {}),
        // Under a simulated clock (the test kit, a sandbox advance_time), acquisitions are stamped at
        // the cycle's now, so periods that have not ended in real time can still be produced.
        ...(SIMULATED_CLOCK_ENVIRONMENTS.has(process.env.NODE_ENV ?? '')
          ? { now: () => simulatedNow ?? new Date() }
          : {}),
      });
    // The executor's own offering is the one that governs every request and is
    // stored on each generation, so it — not the declaration beside it — is
    // what the delivery metadata must be validated against. Matching on ID
    // alone would let an injected executor answer with a different contract
    // under the same ID: advertise definition A, store and request B.
    const routed = source.capabilities.offerings.filter(
      candidate => candidate.offeringId === sourceOffering.offeringId
    );
    if (routed.length !== 1) {
      throw new TypeError('Reporting adapter executor must expose exactly one offering with its declared ID');
    }
    const routedOffering = routed[0]!;
    if (canonicalize(routedOffering.contract) !== canonicalize(sourceOffering.contract)) {
      throw new TypeError('Reporting adapter executor offering contract differs from its declared source offering');
    }
    for (const input of adapter.installedOfferings ?? []) {
      const installed = ReportingSourceOfferingV1Schema.parse(structuredClone(input));
      if (canonicalize({ ...installed, contract: sourceOffering.contract }) !== canonicalize(sourceOffering)) {
        throw new TypeError('Installed reporting offerings may differ from the current offering only in the contract');
      }
      installedOfferings.push({ ...routedOffering, contract: installed.contract });
    }
    const declaredProducts = listedReportingSourceProductIdsV1(sourceOffering.applicability);
    const routedProducts = listedReportingSourceProductIdsV1(routedOffering.applicability);
    if (declaredProducts !== undefined) {
      const allowed = new Set(declaredProducts);
      if (routedProducts === undefined || routedProducts.some(productId => !allowed.has(productId))) {
        throw new TypeError('Reporting adapter executor must not broaden its declared product applicability');
      }
    }
    // Validated against the routed offering, so the narrowing the inline
    // executor applies (media_buy applicability, one format) is authoritative.
    validateDeliveryOffering(
      routedOffering,
      deliveryOffering,
      allowManagedDelivery,
      (options.subscriptions ?? options.reportingSubscriptions) !== undefined
    );
    sources.set(adapterId, source);
    // Keyed by adapter, not by offering ID: the route must resolve to the exact
    // executor instance whose contract was validated here. A global offering
    // lookup would let an executor that happens to expose another adapter's ID
    // be selected while that other adapter's contract is the one stored.
    adapterOfferings.set(adapterId, routedOffering);
    offerings.set(routedOffering.offeringId, routedOffering);
    deliveryOfferings.push(deliveryOffering);
  }
  const adcp33OnlyOfferings = reportingAdcp33OnlyOfferings(
    deliveryOfferings,
    options.reportDefinitionVersions,
    options.undeclaredReportDefinitions
  );

  const routedSource = createRoutedSource(sources, offerings);
  const producer = createReportingProducer({
    store: options.store,
    source: routedSource,
    offerings: [...offerings.values()],
    installedOfferings,
    contact: options.contact,
    ...(options.subscribers ? { subscribers: options.subscribers } : {}),
  });

  const hasConsumerStatus = options.resolveConsumerId !== undefined;
  if (options.consumerMismatchEscalation && !hasConsumerStatus) {
    throw new TypeError('consumerMismatchEscalation requires resolveConsumerId');
  }
  // The store can carry the escalation window on its own, and the status
  // handler honours it. Advertising only what was passed here published nothing
  // for a store-only deployment while still enforcing the store's clock, so
  // buyers aged issues against a window the capability document denied.
  // Resolve once and use the same value for enforcement and advertisement; two
  // disagreeing values are refused here rather than at the first read.
  const effectiveConsumerMismatchEscalation = assertReportingConsumerMismatchEscalation(
    reportingEffectiveConsumerMismatchEscalationV1(
      options.consumerMismatchEscalation,
      options.store,
      'createReliableReportingService'
    )
  );
  const advertisedConsumerMismatchEscalation = hasConsumerStatus ? effectiveConsumerMismatchEscalation : undefined;
  if (hasConsumerStatus) assertConsumerStatusStore(options.store);
  let issueEvents: ReportingIssueEventDispatcherV1 | undefined;
  if (options.issueObserver !== undefined) {
    if (typeof options.issueObserver !== 'function') {
      throw new PlatformConfigError('issueObserver must be a function.', { configField: 'issueObserver' });
    }
    const issueStore = options.store;
    if (!supportsReportingIssueEventsV1(issueStore)) {
      throw new PlatformConfigError(
        'issueObserver needs a ledger store that records issue events. Use storage: memoryStorage() (@adcp/sdk/storage), ' +
          'or postgresStorage({ pool }) from @adcp/reporting-storage with migration 0012 applied (npx adcp-reporting-storage migrate).',
        { configField: 'issueObserver' }
      );
    }
    issueEvents = createReportingIssueEventDispatcherV1({
      store: issueStore,
      observer: options.issueObserver,
      // The same window the reads enforce and the capability document advertises.
      ...(effectiveConsumerMismatchEscalation ? { escalation: effectiveConsumerMismatchEscalation } : {}),
    });
  }
  // Startup refuses an issue observer before its table exists; checked once, retried after a failure.
  let issueEventsChecked: Promise<void> | undefined;
  const checkIssueEvents = (): Promise<void> => {
    if (!issueEvents || !supportsReportingIssueEventsV1(options.store)) return Promise.resolve();
    const store = options.store;
    issueEventsChecked ??= store
      .issueEventsReady()
      .then(ready => {
        if (!ready) {
          throw new PlatformConfigError(
            'issueObserver needs the issue-event table (migration 0012 reporting_issue_events). Run "npx adcp-reporting-storage migrate" against this database.',
            { code: 'REPORTING_SCHEMA_BEHIND', configField: 'issueObserver' }
          );
        }
      })
      .catch(error => {
        issueEventsChecked = undefined;
        throw error;
      });
    return issueEventsChecked;
  };
  const retentionDays = options.statusRetentionDays;
  positiveInteger(retentionDays, 'statusRetentionDays');
  // Built here, not on the first scheduled pass: a factory that cannot serve this store or these
  // retention commitments fails service construction.
  let maintenance: ReliableReportingMaintenanceV1 | undefined;
  if (options.maintenance !== undefined) {
    if (typeof options.maintenance !== 'function') {
      throw new TypeError(
        'createReliableReportingService: `maintenance` must be a factory, not an options object. For a PostgreSQL ledger wrap ' +
          'your options with `reportingLedgerMaintenance({ ... })` from the `@adcp/reporting-storage` package, ' +
          'for example `maintenance: reportingLedgerMaintenance({ retention: { enabled: true } })`. ' +
          'See docs/migration-reporting-storage-package.md.'
      );
    }
    maintenance = options.maintenance({
      store: options.store,
      statusRetentionDays: retentionDays,
      automatedRecoveryWindowSeconds: options.automatedRecoveryWindowSeconds,
    });
    if (
      !maintenance ||
      typeof maintenance.run !== 'function' ||
      !Number.isSafeInteger(maintenance.intervalMilliseconds) ||
      maintenance.intervalMilliseconds <= 0
    ) {
      throw new TypeError(
        'maintenance factory must return { intervalMilliseconds: positive integer, run(): Promise<results> }'
      );
    }
  }
  const runLedgerMaintenance = (
    signal: AbortSignal | undefined,
    report?: (error: unknown) => Promise<void>
  ): Promise<readonly ReliableReportingMaintenanceTaskResultV1[]> =>
    maintenance!.run({ signal, ...(report ? { report } : {}) });

  if (options.subscriptions !== undefined && options.reportingSubscriptions !== undefined) {
    throw new PlatformConfigError(
      'Pass subscriptions or the deprecated reportingSubscriptions, not both. Move the block to subscriptions.',
      { configField: 'subscriptions' }
    );
  }
  const subscriptionBlock = options.subscriptions ?? options.reportingSubscriptions;
  // The managed block: the service builds the engine, installs the principal section and
  // derives the host inputs. The advanced block (with an engine) is used as given.
  const managed =
    subscriptionBlock !== undefined && isManagedSubscriptionOptions(subscriptionBlock)
      ? createManagedReportingSubscriptions(subscriptionBlock, {
          offerings: deliveryOfferings,
          statusRetentionDays: options.statusRetentionDays,
          ...(storage ? { storage } : {}),
          ledger: options.store,
        })
      : undefined;
  const subscriptionOptions: ReliableReportingSubscriptionsOptionsV1<TCtxMeta> | undefined =
    managed?.advanced ?? (subscriptionBlock as ReliableReportingSubscriptionsOptionsV1<TCtxMeta> | undefined);
  if (subscriptionOptions !== undefined) {
    if (
      typeof subscriptionOptions.engine?.subscriptionCoverage !== 'function' ||
      typeof subscriptionOptions.engine.frozenOwedSets !== 'function'
    ) {
      throw new PlatformConfigError(
        'subscriptions requires a reporting subscription engine. Pass engine: createReportingSubscriptionEngineV1(...) from @adcp/sdk/reporting/advanced.',
        { configField: 'subscriptions.engine' }
      );
    }
    if (typeof subscriptionOptions.resolvePrincipal !== 'function') {
      throw new PlatformConfigError(
        "subscriptions requires resolvePrincipal. Pass the principal runtime's authenticated mapping.",
        { configField: 'subscriptions.resolvePrincipal' }
      );
    }
    // A seller that advertises subscriptions owes their obligations: the service writes them into
    // the ledger every cycle, so it must know whose to write.
    if (typeof subscriptionOptions.listSubscriptionPrincipals !== 'function') {
      throw new PlatformConfigError(
        'subscriptions requires listSubscriptionPrincipals. Return engine.listSubscriptionPrincipals(tenantId) across your tenants.',
        { configField: 'subscriptions.listSubscriptionPrincipals' }
      );
    }
    if (typeof subscriptionOptions.resolveSubscriptionConfiguration !== 'function') {
      throw new PlatformConfigError(
        'subscriptions requires resolveSubscriptionConfiguration. Return the metrics, dimensions and source settings for each subscription generation.',
        { configField: 'subscriptions.resolveSubscriptionConfiguration' }
      );
    }
    // Sellers advertising subscriptions MUST publish standard_dimensions on every offering
    // (adcontextprotocol/adcp#8585), and every managed-delivery offering keys its rows by account_id,
    // because rows of several accounts may land in one consolidated destination (adcp#8619). The codes
    // are the frozen ones of the spec's error-codes.json (adcp#8718).
    const [failure, ...others] = checkReportingSubscriptionOfferingsV1(deliveryOfferings);
    if (failure) {
      const more = others.length > 0 ? ` (${others.length} more offering check(s) also fail)` : '';
      throw new PlatformConfigError(
        failure.code === 'SUBSCRIPTIONS_REQUIRE_STANDARD_DIMENSIONS'
          ? `Reporting offering ${JSON.stringify(failure.offering_id)} must publish standard_dimensions when ` +
              `reporting subscriptions are advertised. Publish standard_dimensions (empty for totals-only) on the offering${more}.`
          : `Reporting offering ${JSON.stringify(failure.offering_id)} delivers to a managed destination but its ` +
              'reporting_profile.primary_keys omit account_id. Declare account_id as a required string in the row ' +
              `schema and list it in primary_keys when reporting subscriptions are advertised${more}.`,
        { code: failure.code, configField: 'adapters' }
      );
    }
  }
  // Without subscriptions this is exactly the pre-3.3 shape.
  const registration = subscriptionOptions
    ? reportingConfigurationCapabilitiesV1({
        subscriptions: {
          ...(subscriptionOptions.engine.settings.maxAccounts !== undefined
            ? { maxAccounts: subscriptionOptions.engine.settings.maxAccounts }
            : {}),
          backfillOnRegrant: subscriptionOptions.engine.settings.backfillOnRegrant,
          ...(subscriptionOptions.dimensions ? { dimensions: subscriptionOptions.dimensions } : {}),
        },
        ...(subscriptionOptions.accountConfigurations !== undefined
          ? { accountConfigurations: subscriptionOptions.accountConfigurations }
          : {}),
      })
    : ({ configuration_task: 'sync_accounts' } as ReturnType<typeof reportingConfigurationCapabilitiesV1>);
  if (subscriptionOptions && subscriptionOptions.engine.settings.statusRetentionDays !== options.statusRetentionDays) {
    throw new PlatformConfigError(
      'The reporting subscription engine must use the statusRetentionDays this service advertises. Pass the same statusRetentionDays to both.',
      { configField: 'statusRetentionDays' }
    );
  }
  const servesAccountConfigurations = registration.configuration_task === 'sync_accounts';

  const capabilities = deepFreeze({
    supported: true as const,
    reliable_reporting_version: '1.0' as const,
    ...registration,
    status_task: 'get_reporting_status' as const,
    ...(hasConsumerStatus ? { consumer_status_task: 'sync_reporting_status' as const } : {}),
    revision_content_task: 'get_media_buy_delivery' as const,
    offerings: deliveryOfferings as [ReportingDeliveryOffering, ...ReportingDeliveryOffering[]],
    automated_recovery_window_seconds: options.automatedRecoveryWindowSeconds,
    status_retention_days: retentionDays,
    ...(advertisedConsumerMismatchEscalation
      ? reportingConsumerStatusCapabilityV1(advertisedConsumerMismatchEscalation)
      : {}),
  }) satisfies ReportingDeliveryCapabilities;

  // Subscription generations are visible only to their owning principal. Without subscriptions
  // nothing is passed, so every handler is exactly the pre-3.3 one.
  const subscriptionScope = subscriptionOptions
    ? {
        resolveSubscriptionPrincipal: async (context: unknown) => {
          const principal = await subscriptionOptions.resolvePrincipal(context as RequestContext<Account<TCtxMeta>>);
          return { tenantId: principal.tenantId, principalId: principal.principalId };
        },
      }
    : undefined;
  const getReportingStatus = options.resolveConsumerId
    ? createReportingStatusHandler(options.store, {
        resolveConsumerId: options.resolveConsumerId,
        ...(effectiveConsumerMismatchEscalation
          ? { consumerMismatchEscalation: effectiveConsumerMismatchEscalation }
          : {}),
        ...(subscriptionScope ?? {}),
      })
    : subscriptionScope
      ? createReportingStatusHandler(options.store, subscriptionScope)
      : createReportingStatusHandler(options.store);
  const getMediaBuyDelivery = createReportingDeliveryHandler(options.store, {
    ...(options.legacyRevisionReader ? { legacyRevisionReader: options.legacyRevisionReader } : {}),
    ...(subscriptionScope ?? {}),
  });
  const syncReportingStatus = options.resolveConsumerId
    ? createSyncReportingStatusHandler(options.store as unknown as ReportingConsumerStatusLedgerStore, {
        resolveConsumerId: options.resolveConsumerId,
        ...(subscriptionScope ?? {}),
      })
    : undefined;

  const reportingPlatform: ReliableReportingPlatform<TCtxMeta> = {
    capabilities,
    ...(adcp33OnlyOfferings.size > 0
      ? { adcp33OnlyOfferings: Object.freeze(Object.fromEntries(adcp33OnlyOfferings)) }
      : {}),
    getReportingStatus: subscriptionOptions
      ? async (request, context) => {
          // adcp#8718: a grant reduced without get_reporting_status is a loss of reporting authority,
          // and get_reporting_status for that account is refused with SCOPE_INSUFFICIENT.
          assertReportingTaskGrantedV1(context, 'get_reporting_status');
          const response = await getReportingStatus(request, context as never);
          return withReportingSubscriptionCoverageV1(response, context as never, subscriptionOptions);
        }
      : (request, context) => getReportingStatus(request, context as never),
    getMediaBuyDelivery: (request, context) => getMediaBuyDelivery(request, context as never),
    ...(syncReportingStatus && {
      syncReportingStatus: (request, context) => {
        // adcp#8619: with subscriptions, a partial grant refuses the missing task with SCOPE_INSUFFICIENT.
        if (subscriptionOptions) assertReportingTaskGrantedV1(context, 'sync_reporting_status');
        return syncReportingStatus(request, context);
      },
      // Published so `createAdcpServerFromPlatform` can scope replay by the
      // identity the receipt is actually recorded under, rather than by the
      // caller's credential.
      resolveConsumerId: options.resolveConsumerId!,
    }),
  };

  let schedulerAbort: AbortController | undefined;
  let schedulerPromise: Promise<void> | undefined;

  /**
   * The trusted install path shared by account configurations and subscription generations:
   * offering and delivery-offering checks, the host's source route, currency and authorized
   * coverage, and the frozen schedule identity. An owed-set (subscription) generation takes every
   * period from the engine, so it skips the grid schedule checks and never reuses a keyless
   * predecessor scope.
   */
  async function prepareGeneration(
    configuration: ReliableReportingConfigurationInputV1,
    account: Pick<Account<TCtxMeta>, 'id' | 'ctx_metadata'>,
    ownership: 'account' | 'owed_set',
    configurations?: readonly ReportingLedgerConfigurationV1[],
    authority: ReliableReportingCallerAuthorityV1<TCtxMeta> = options,
    authorityExecution: 'parallel' | 'serial' = 'parallel'
  ) {
    assertNoUntrustedLineageFields(configuration as unknown as Record<string, unknown>);
    if (Object.prototype.hasOwnProperty.call(configuration.sourceSettings, 'currency')) {
      throw new TypeError('Reporting configuration must not supply trusted lineage field sourceSettings.currency');
    }
    const frozenInput = structuredClone(configuration);
    const authorityAccount = Object.freeze({ id: account.id, ctx_metadata: account.ctx_metadata });
    const offering = offerings.get(frozenInput.offeringId);
    if (!offering) throw new TypeError('Reporting configuration selected an unknown offering');
    const deliveryOffering = deliveryOfferings.find(value => value.offering_id === offering.offeringId)!;
    validateConfigurationAgainstDeliveryOffering(frozenInput, deliveryOffering, options.automatedRecoveryWindowSeconds);
    const resolvedAuthority =
      authorityExecution === 'serial'
        ? ([
            await authority.resolveSource(authorityAccount, structuredClone(frozenInput)),
            await authority.resolveCurrency(authorityAccount, structuredClone(frozenInput)),
            await authority.resolveCoverage(authorityAccount, structuredClone(frozenInput)),
          ] as const)
        : await Promise.all([
            Promise.resolve().then(() => authority.resolveSource(authorityAccount, structuredClone(frozenInput))),
            Promise.resolve().then(() => authority.resolveCurrency(authorityAccount, structuredClone(frozenInput))),
            Promise.resolve().then(() => authority.resolveCoverage(authorityAccount, structuredClone(frozenInput))),
          ] as const);
    const [resolvedRoute, currency, resolvedCoverage] = resolvedAuthority;
    const route = structuredClone(resolvedRoute);
    const coverage = structuredClone(resolvedCoverage);
    if (!route || typeof route !== 'object' || !route.sourceScope || typeof route.sourceScope !== 'object') {
      throw new TypeError('resolveSource must return an adapter, sourceScope, and sourceTimezone');
    }
    const source = sources.get(route.adapterId);
    const adapterOffering = adapterOfferings.get(route.adapterId);
    if (!source || !adapterOffering) throw new TypeError('resolveSource selected an unknown reporting adapter');
    // The adapter's own validated offering must be the selected one — not
    // merely an offering its executor happens to expose.
    if (adapterOffering.offeringId !== offering.offeringId) {
      throw new TypeError('Resolved reporting adapter does not provide the selected offering');
    }
    if (canonicalize(adapterOffering.contract) !== canonicalize(offering.contract)) {
      throw new TypeError('Resolved reporting adapter contract differs from the selected offering');
    }
    const normalizedCurrency = trustedCurrency(currency);
    const normalizedTimezone = trustedTimezone(route.sourceTimezone);
    if (frozenInput.expectedCurrency !== undefined && frozenInput.expectedCurrency !== normalizedCurrency) {
      throw new TypeError('Trusted reporting currency conflicts with the configuration currency assertion');
    }
    if (frozenInput.expectedSourceTimezone !== undefined && frozenInput.expectedSourceTimezone !== normalizedTimezone) {
      throw new TypeError('Trusted reporting timezone conflicts with the configuration timezone assertion');
    }
    if (ownership === 'account') {
      assertSupportedScheduleSemantics(frozenInput.schedule, deliveryOffering, normalizedTimezone, offering);
    }
    const { constituents, mediaBuyIds, packageBindings } = trustedCoverage(coverage, frozenInput.requestedMetrics);
    if (
      inlineAdapterIds.has(route.adapterId) &&
      packageBindings.length > 0 &&
      !frozenInput.requestedDimensions.includes('package_id')
    ) {
      throw new TypeError('Inline package reporting requires package_id in requestedDimensions');
    }
    if (frozenInput.expectedMediaBuyIds !== undefined && !sameIdMembers(frozenInput.expectedMediaBuyIds, mediaBuyIds)) {
      throw new TypeError('Trusted reporting coverage conflicts with the configuration media-buy assertion');
    }
    if (Object.prototype.hasOwnProperty.call(route.sourceScope, ADAPTER_SCOPE_KEY)) {
      throw new TypeError('Reporting sourceScope contains an SDK-reserved key');
    }
    const credentialPaths = scanArgsForCredentials(route.sourceScope);
    if (credentialPaths.length > 0 || containsContextMetadata(route.sourceScope)) {
      throw new TypeError('Reporting sourceScope must contain non-secret routing identifiers only');
    }
    const routedScope = ReportingSourceScopeV1Schema.parse({
      ...structuredClone(route.sourceScope),
      [ADAPTER_SCOPE_KEY]: route.adapterId,
    });
    const predecessor =
      ownership === 'account'
        ? predecessorGeneration(
            configurations ?? (await options.store.listConfigurations(authorityAccount.id)),
            frozenInput
          )
        : undefined;
    const sourceScope = keylessPredecessorScope(predecessor, route.sourceScope, sources.size) ?? routedScope;
    // A generation installed before the identity was stored keeps its shape,
    // or replaying it would change the semantic fingerprint.
    const scheduleIdentity =
      predecessor && predecessor.schedule.alignment === undefined
        ? {}
        : {
            periodDuration: deliveryOffering.schedule.period_duration,
            deliverySlaDuration: deliveryOffering.schedule.delivery_sla,
            alignment: deliveryOffering.schedule.alignment,
            // reporting-schedule.json: utc and account_timezone carry no period timezone.
            ...(deliveryOffering.schedule.alignment === 'utc' ||
            deliveryOffering.schedule.alignment === 'account_timezone'
              ? {}
              : { periodTimezone: normalizedTimezone }),
          };
    const {
      expectedCurrency: _currency,
      expectedSourceTimezone: _timezone,
      expectedMediaBuyIds: _mediaBuyIds,
      sourceSettings,
      ...ledgerInput
    } = frozenInput;
    void _currency;
    void _timezone;
    void _mediaBuyIds;
    return {
      input: {
        ...ledgerInput,
        schedule: { ...ledgerInput.schedule, ...scheduleIdentity },
        account: { account_id: authorityAccount.id },
        sourceScope,
        sourceTimezone: normalizedTimezone,
        sourceSettings: { ...sourceSettings, currency: normalizedCurrency },
        contract: structuredClone(offering.contract),
        constituents,
        mediaBuyIds,
        ...(packageBindings.length ? { packageBindings } : {}),
      },
      requestedMetrics: frozenInput.requestedMetrics,
    };
  }

  /**
   * Write every frozen subscription owed set the engine holds (for the cycle's account) into the
   * ledger. Failures are isolated per subscription and returned, never thrown here.
   */
  async function planSubscriptionCycle(
    subscriptions: ReliableReportingSubscriptionsOptionsV1<TCtxMeta>,
    accountId: string | undefined,
    now: Date,
    signal: AbortSignal | undefined
  ): Promise<{
    planned: number;
    failures: Array<{
      error: unknown;
      context: { principal: PrincipalRef; accountId?: string; subscriptionId?: string };
    }>;
  }> {
    const principals = await subscriptions.listSubscriptionPrincipals();
    if (!Array.isArray(principals)) throw new TypeError('listSubscriptionPrincipals must return an array');
    let planned = 0;
    const failures: Awaited<ReturnType<typeof planSubscriptionCycle>>['failures'] = [];
    for (const principal of principals) {
      signal?.throwIfAborted();
      const scope = { tenantId: principal.tenantId, principalId: principal.principalId };
      let sets: ReportingSubscriptionFrozenOwedSetV1[];
      try {
        sets = await subscriptions.engine.frozenOwedSets(scope, accountId !== undefined ? { accountId } : {});
      } catch (error) {
        failures.push({ error, context: { principal: scope, ...(accountId !== undefined ? { accountId } : {}) } });
        continue;
      }
      for (const set of sets) {
        if (accountId !== undefined && set.account_id !== accountId) continue;
        signal?.throwIfAborted();
        try {
          planned += await planFrozenOwedSet(subscriptions, scope, set, now);
        } catch (error) {
          failures.push({
            error,
            context: { principal: scope, accountId: set.account_id, subscriptionId: set.subscription_id },
          });
        }
      }
    }
    return { planned, failures };
  }

  async function planFrozenOwedSet(
    subscriptions: ReliableReportingSubscriptionsOptionsV1<TCtxMeta>,
    principal: PrincipalRef,
    set: ReportingSubscriptionFrozenOwedSetV1,
    now: Date
  ): Promise<number> {
    // Only periods the engine froze, and never past this cycle's clock.
    const owedThroughMs = Math.min(Date.parse(set.through), now.getTime());
    if (!Number.isFinite(owedThroughMs)) throw new TypeError('Frozen owed set has no valid horizon');
    const account = subscriptions.resolveSubscriptionAccount
      ? await subscriptions.resolveSubscriptionAccount(set.account_id)
      : ({ id: set.account_id, ctx_metadata: {} } as Pick<Account<TCtxMeta>, 'id' | 'ctx_metadata'>);
    if (account?.id !== set.account_id) {
      throw new TypeError('resolveSubscriptionAccount must return the account it was asked for');
    }
    const generations = new Map<string, Awaited<ReturnType<typeof subscriptionGeneration>>>();
    const obligations: ReportingSubscriptionLedgerObligationInputV1[] = [];
    for (const owed of set.obligations) {
      if (Date.parse(owed.period_end) > owedThroughMs) continue;
      const key = `${owed.subscription_version}\0${owed.offering_id}`;
      let generation = generations.get(key);
      if (!generation) {
        const version = set.versions.find(value => value.subscription_version === owed.subscription_version);
        if (!version) {
          throw new TypeError(`Subscription version ${owed.subscription_version} owes periods but is not retained`);
        }
        generation = await subscriptionGeneration(subscriptions, principal, account, version, owed.offering_id);
        generations.set(key, generation);
      }
      if (owed.report_definition_id !== generation.input.report_definition_id) {
        throw new TypeError('Subscription obligation names a report definition its offering does not publish');
      }
      if (generation.input.schedule.alignment === 'account_timezone' && owed.stub !== true) {
        assertSourceLocalOwedPeriod(owed, generation.input.sourceTimezone, generation.input.schedule.periodDuration);
      }
      const owedBuys = new Set(owed.media_buy_ids);
      // Each obligation freezes its own denominator: the host-authorized constituents of exactly
      // the media buys owed for that period.
      const packageBindings = generation.packageBindings.filter(value => owedBuys.has(value.mediaBuyId));
      const packageConstituentIds = new Set(packageBindings.map(value => value.constituentId));
      const constituents = generation.pool.filter(value =>
        value.constituentKind === 'package_item'
          ? packageConstituentIds.has(value.constituentId)
          : Boolean(value.mediaBuyId && owedBuys.has(value.mediaBuyId))
      );
      const covered = new Set(constituents.map(value => value.mediaBuyId));
      if (owed.media_buy_ids.some(mediaBuyId => !covered.has(mediaBuyId))) {
        throw new TypeError('resolveCoverage did not authorize every media buy the subscription owes');
      }
      if (
        constituents.length * generation.input.requestedMetrics.length >
        SOURCE_BATCH_MANIFEST_MAX_METRIC_AVAILABILITY_V1
      ) {
        throw new TypeError('Subscription obligation exceeds the per-slice metric availability bound');
      }
      obligations.push({
        delivery_config_version: owed.subscription_version,
        offeringId: owed.offering_id,
        period: { start: owed.period_start, end: owed.period_end },
        mediaBuyIds: [...owed.media_buy_ids],
        constituents: structuredClone(constituents),
        ...(packageBindings.length ? { packageBindings: structuredClone(packageBindings) } : {}),
        ...(owed.stub === true ? { stub: true as const } : {}),
      });
    }
    const result = await producer.planSubscriptionObligations({
      account_id: set.account_id,
      principal,
      subscriptionId: set.subscription_id,
      configurations: [...generations.values()].map(value => value.input),
      bindGeneration: async configuration => {
        const generation = [...generations.values()].find(
          value =>
            value.input.delivery_config_version === configuration.delivery_config_version &&
            value.input.offeringId === configuration.offeringId
        );
        if (!generation?.managedOffering) return;
        const routed = reportingSubscriptionDestinationForAccount(generation.version.configuration, {
          account_id: set.account_id,
          ...(set.operator !== undefined ? { operator: set.operator } : {}),
        });
        await subscriptions.bindManagedGeneration!({
          principal,
          configuration,
          subscription: structuredClone(generation.version.configuration),
          ...(routed ? { destination: routed } : {}),
          ...(generation.version.destination_method
            ? { destinationMethod: structuredClone(generation.version.destination_method) }
            : {}),
          offering: structuredClone(generation.managedOffering),
        });
      },
      obligations,
      owedThrough: new Date(owedThroughMs).toISOString(),
      now: now.toISOString(),
    });
    return result.created.length;
  }

  /** One (version, offering) generation through the same trusted path as installConfiguration. */
  async function subscriptionGeneration(
    subscriptions: ReliableReportingSubscriptionsOptionsV1<TCtxMeta>,
    principal: PrincipalRef,
    account: Pick<Account<TCtxMeta>, 'id' | 'ctx_metadata'>,
    version: ReportingSubscriptionFrozenOwedSetV1['versions'][number],
    offeringId: string
  ): Promise<{
    input: ReportingSubscriptionConfigurationInputV1;
    pool: ReportingLedgerConfigurationV1['constituents'];
    packageBindings: NonNullable<ReportingLedgerConfigurationV1['packageBindings']>;
    /** The resolved offering when it is managed, so the generation needs a managed binding. */
    managedOffering?: ReportingDeliveryOffering;
    version: ReportingSubscriptionFrozenOwedSetV1['versions'][number];
  }> {
    const deliveryOffering = deliveryOfferings.find(value => value.offering_id === offeringId);
    const sourceOffering = offerings.get(offeringId);
    if (!deliveryOffering || !sourceOffering) {
      throw new TypeError(
        `Subscription resolved offering ${JSON.stringify(offeringId)}, which this service does not serve`
      );
    }
    // A managed offering (one with a delivery method) is delivered to the subscription's
    // destination, which only a composition that owns managed delivery can bind. Selection
    // matches the method to the version's destination, so the destination is always present.
    const managed = deliveryOffering.method !== undefined;
    if (managed && typeof subscriptions.bindManagedGeneration !== 'function') {
      throw new TypeError(
        'A managed subscription offering needs a composition that binds managed delivery, such as ' +
          'createPostgresReliableReportingProductionService from @adcp/reporting-storage/service'
      );
    }
    if (!managed && deliveryOffering.reconciliation_mode !== 'delivery_only') {
      throw new TypeError('A consumer-receipt subscription offering must be managed');
    }
    const subscription = version.configuration;
    const policy = await subscriptions.resolveSubscriptionConfiguration({
      principal,
      account,
      subscription: structuredClone(subscription),
      offering: structuredClone(deliveryOffering),
      sourceOffering: structuredClone(sourceOffering),
    });
    if (!policy || !Array.isArray(policy.requestedMetrics) || !Array.isArray(policy.requestedDimensions)) {
      throw new TypeError(
        'resolveSubscriptionConfiguration must return requested metrics, dimensions and source settings'
      );
    }
    const configuration: ReliableReportingConfigurationInputV1 = {
      delivery_config_id: subscription.subscription_id,
      delivery_config_version: version.subscription_version,
      offeringId,
      report_definition_id: deliveryOffering.report_definition_id,
      feedPurpose: subscription.selector.feed_purpose,
      requiredFinality: subscription.selector
        .required_finality as ReliableReportingConfigurationInputV1['requiredFinality'],
      ...(policy.finalityPolicy ? { finalityPolicy: structuredClone(policy.finalityPolicy) } : {}),
      ...(policy.canonicalization ? { canonicalization: structuredClone(policy.canonicalization) } : {}),
      requestedMetrics: [...policy.requestedMetrics],
      requestedDimensions: [...policy.requestedDimensions],
      // Descriptive only: an owed set takes every period from the engine. The offering is
      // authoritative for timing, so expected_at is period end plus its delivery_sla.
      schedule: {
        anchor: '1970-01-01T00:00:00.000Z',
        periodMilliseconds: reportingIsoDurationMillisecondsV1(deliveryOffering.schedule.period_duration),
        deliverySlaMilliseconds: reportingIsoDurationMillisecondsV1(deliveryOffering.schedule.delivery_sla),
        recoveryWindowMilliseconds: options.automatedRecoveryWindowSeconds * 1_000,
      },
      sourceSettings: structuredClone(policy.sourceSettings),
    };
    const { input } = await prepareGeneration(configuration, account, 'owed_set');
    const { constituents, mediaBuyIds: _mediaBuyIds, packageBindings, ...generation } = input;
    void _mediaBuyIds;
    return {
      input: {
        ...generation,
        subscription: {
          tenantId: principal.tenantId,
          principalId: principal.principalId,
          subscriptionId: subscription.subscription_id,
          offeringId,
          ownership: 'owed_set',
        },
      },
      pool: constituents,
      packageBindings: packageBindings ?? [],
      ...(managed ? { managedOffering: structuredClone(deliveryOffering) } : {}),
      version,
    };
  }

  async function prepareCycle(cycle: ReliableReportingCycleOptionsV1) {
    const accountId = cycleAccountId(cycle);
    const planningNow = cycle.now ?? new Date();
    simulatedNow = cycle.now;
    cycle.signal?.throwIfAborted();
    await checkSchema();
    await checkIssueEvents();
    // The boundary sweep: reconcile every subscribed principal before planning, so each elapsed
    // period is frozen by the cycle that follows its end.
    const sweepFailures = managed ? await managed.sweep(cycle.signal) : [];
    // Subscription obligations first: the engine's frozen owed sets, never grid-filled.
    const subscriptionPlanning = subscriptionOptions
      ? await planSubscriptionCycle(subscriptionOptions, accountId, planningNow, cycle.signal)
      : undefined;
    const planned = (
      await producer.planObligations(planningNow.toISOString(), {
        ...(accountId !== undefined ? { account_id: accountId } : {}),
        ...(cycle.maxObligations !== undefined ? { maxObligations: cycle.maxObligations } : {}),
        ...(cycle.maxHistoryObligationsPerSource !== undefined
          ? { maxHistoryObligationsPerSource: cycle.maxHistoryObligationsPerSource }
          : {}),
      })
    ).length;

    return async () => {
      cycle.signal?.throwIfAborted();
      const result = await producer.runWorker({
        ...(cycle.signal ? { signal: cycle.signal } : {}),
        ...(cycle.now ? { now: () => cycle.now! } : {}),
        ...(accountId !== undefined ? { account_id: accountId } : {}),
        ...(cycle.maxWorkerIterations !== undefined ? { maxIterations: cycle.maxWorkerIterations } : {}),
        ...(cycle.maxHistorySlicesPerSource !== undefined
          ? { maxHistorySlicesPerSource: cycle.maxHistorySlicesPerSource }
          : {}),
        ...(cycle.retryDelayMilliseconds !== undefined ? { retryDelayMilliseconds: cycle.retryDelayMilliseconds } : {}),
        ...(cycle.executionDeadlineMilliseconds !== undefined
          ? { executionDeadlineMilliseconds: cycle.executionDeadlineMilliseconds }
          : {}),
        ...(cycle.settlementGraceMilliseconds !== undefined
          ? { settlementGraceMilliseconds: cycle.settlementGraceMilliseconds }
          : {}),
      });
      // After the worker, so a revision it committed has already recorded its events. Observer and store
      // failures come back in `errors`; they never reject the cycle.
      const issueDelivery =
        issueEvents && !cycle.signal?.aborted
          ? await issueEvents.runOnce({
              ...(accountId !== undefined ? { accountId } : {}),
              ...(cycle.signal ? { signal: cycle.signal } : {}),
            })
          : undefined;
      if (subscriptionPlanning?.failures.length) {
        if (subscriptionOptions!.onPlanningError) {
          for (const failure of subscriptionPlanning.failures) {
            await subscriptionOptions!.onPlanningError(failure.error, failure.context);
          }
        } else {
          throw new AggregateError(
            subscriptionPlanning.failures.map(failure => failure.error),
            `Reporting subscription obligations could not be written for ${subscriptionPlanning.failures.length} subscription(s)`
          );
        }
      }
      return {
        planned: planned + (subscriptionPlanning?.planned ?? 0),
        ...result,
        ...(issueDelivery ? { issueEvents: issueDelivery } : {}),
        ...(managed
          ? {
              subscriptionPlanningFailures: [
                ...sweepFailures,
                ...(subscriptionPlanning?.failures ?? []).map(failure => ({
                  ...failure.context,
                  error: failure.error,
                })),
              ],
            }
          : {}),
      };
    };
  }

  const service: ReliableReportingServiceV1<TCtxMeta> = {
    setup: Object.freeze({
      component: 'reliable-reporting-core',
      migrations: Object.freeze([...(options.store.migrations ?? [])]),
      requiresIsolatedLedgerDatabaseAcknowledgement: true,
    }),
    capabilities,
    producer,
    platform: reportingPlatform,
    ...(subscriptionOptions ? { subscriptionWiring: subscriptionOptions } : {}),
    ...(managed
      ? { grants: managed.grants, principals: managed.principals, explainCoverage: managed.explainCoverage }
      : {}),
    ...(storage ? { storage } : {}),
    get running() {
      return schedulerPromise !== undefined;
    },

    async installConfiguration(configuration, context) {
      if (!context?.account?.id) throw new TypeError('Reporting configuration requires a framework-resolved account');
      const adcp33OnlyReason = adcp33OnlyOfferings.get(configuration.offeringId);
      if (adcp33OnlyReason !== undefined && !acceptsReportDefinition12(context.servedAdcpVersion)) {
        throw reportingOfferingRequiresAdcp33Error(configuration.offeringId, adcp33OnlyReason);
      }
      const { input } = await prepareGeneration(configuration, context.account, 'account');
      return producer.installConfiguration(input, {
        ...(context.historyStart !== undefined ? { historyStart: context.historyStart } : {}),
      });
    },

    async installConfigurationInCallerTransaction(configuration, context, authority, port, authorization) {
      const capturedConfiguration = structuredClone(configuration);
      assertNoUntrustedLineageFields(capturedConfiguration as unknown as Record<string, unknown>);
      if (!context?.account?.id) throw new TypeError('Reporting configuration requires a framework-resolved account');
      if (Object.hasOwn(context, 'historyStart')) {
        throw new TypeError('Caller transaction cannot install reporting history ownership');
      }
      if (
        !authority ||
        typeof authority.resolveSource !== 'function' ||
        typeof authority.resolveCurrency !== 'function' ||
        typeof authority.resolveCoverage !== 'function'
      ) {
        throw new TypeError('Caller transaction must provide reporting authority resolvers');
      }
      if (!port || typeof port.listConfigurations !== 'function' || typeof port.putConfiguration !== 'function') {
        throw new TypeError('Caller transaction must provide reporting configuration read and write operations');
      }
      if (
        !authorization ||
        typeof authorization.accountId !== 'string' ||
        typeof authorization.projectionId !== 'string' ||
        typeof authorization.fenceRevision !== 'string'
      ) {
        throw new TypeError('Caller transaction must provide reporting projection authorization');
      }
      const account = {
        id: context.account.id,
        ctx_metadata: context.account.ctx_metadata,
      };
      const servedAdcpVersion = context.servedAdcpVersion;
      const capturedAuthorization = Object.freeze({
        accountId: authorization.accountId,
        projectionId: authorization.projectionId,
        fenceRevision: authorization.fenceRevision,
      });
      if (capturedAuthorization.accountId !== account.id) {
        throw new TypeError('Caller transaction authorization names another reporting account');
      }
      const resolveSource = authority.resolveSource.bind(authority);
      const resolveCurrency = authority.resolveCurrency.bind(authority);
      const resolveCoverage = authority.resolveCoverage.bind(authority);
      const listConfigurations = port.listConfigurations.bind(port);
      const putConfiguration = port.putConfiguration.bind(port);
      const adcp33OnlyReason = adcp33OnlyOfferings.get(capturedConfiguration.offeringId);
      if (adcp33OnlyReason !== undefined && !acceptsReportDefinition12(servedAdcpVersion)) {
        throw reportingOfferingRequiresAdcp33Error(capturedConfiguration.offeringId, adcp33OnlyReason);
      }
      const records = await listConfigurations(account.id);
      const configurations = records.map(record => {
        const stored = structuredClone(record.data);
        if (stored?.account?.account_id !== account.id) {
          throw new TypeError('Caller transaction returned a reporting configuration for another account');
        }
        return stored;
      });
      const { input } = await prepareGeneration(
        capturedConfiguration,
        account,
        'account',
        configurations,
        {
          resolveSource,
          resolveCurrency,
          resolveCoverage,
        },
        'serial'
      );
      return installReportingConfigurationInCallerTransactionV1(
        producer,
        input,
        {},
        {
          async listConfigurations(accountId) {
            if (accountId !== account.id) {
              throw new TypeError('Caller transaction cannot read reporting configurations for another account');
            }
            return structuredClone(configurations);
          },
          async putConfiguration(candidate) {
            if (
              Object.hasOwn(candidate, 'historyStart') ||
              Object.hasOwn(candidate, 'historyStartOrdinal') ||
              Object.hasOwn(candidate, 'planningEnd') ||
              Object.hasOwn(candidate, 'subscription') ||
              Object.hasOwn(candidate, 'owedSet')
            ) {
              throw new TypeError('Caller transaction cannot install reporting lifecycle metadata');
            }
            const result = await putConfiguration(
              candidate as ReliableReportingCallerConfigurationV1,
              capturedAuthorization
            );
            const stored = structuredClone(result.record.data);
            if (stored?.account?.account_id !== account.id) {
              throw new TypeError('Caller transaction stored a reporting configuration for another account');
            }
            return { inserted: result.inserted, value: stored };
          },
        }
      );
    },

    extendConfigurationHistory(input) {
      return producer.extendConfigurationHistory(input);
    },

    endConfigurationPlanning(input) {
      return producer.endConfigurationPlanning(input);
    },

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    install<TPlatform extends DecisioningPlatform<any, TCtxMeta>>(platform: TPlatform) {
      if (managed) {
        managed.bindPlatform(platform);
        // The grant journal is the one source of authorized_at: serve it on list_accounts and
        // sync_accounts to callers holding subscriptions, so buyers read what coverage uses.
        const accounts = platform.accounts as unknown as Record<string, unknown>;
        const list = accounts.list as ((...args: unknown[]) => Promise<{ items?: unknown[] }>) | undefined;
        if (typeof list === 'function') {
          accounts.list = async (request: unknown, ctx: unknown) => {
            const page = await list.call(platform.accounts, request, ctx);
            return page && Array.isArray(page.items)
              ? { ...page, items: await managed.projectAccounts(page.items, ctx) }
              : page;
          };
        }
        const upsert = accounts.upsert as ((...args: unknown[]) => Promise<unknown>) | undefined;
        if (typeof upsert === 'function') {
          accounts.upsert = async (...args: unknown[]) => {
            const rows = await upsert.apply(platform.accounts, args);
            return Array.isArray(rows) ? managed.projectAccounts(rows, args[args.length - 1]) : rows;
          };
        }
        // The service owns the principal section it installed: advertise it unless the host did.
        const capabilities = platform.capabilities as unknown as Record<string, unknown> | undefined;
        if (capabilities && capabilities.principal === undefined) {
          capabilities.principal = managed.principals.capabilities;
        }
        // A runtime the service built pairs notification_configs with sync_principal, so it also
        // advertises how buyers learn its capabilities changed, unless the host did.
        if (capabilities && managed.ownsPrincipalRuntime && capabilities.capability_changes === undefined) {
          capabilities.capability_changes = {
            capabilities_version: 'reporting-subscriptions-1',
            cache_ttl_seconds: 3600,
            notifications: {
              supported: true,
              registration_task: 'sync_principal',
              event_types: ['capabilities.changed'],
            },
          };
        }
      }
      if (servesAccountConfigurations && typeof platform.accounts.upsert !== 'function') {
        throw new TypeError(
          'Reliable reporting requires accounts.upsert so the advertised sync_accounts configuration task is installed'
        );
      }
      if (platform.reporting && platform.reporting !== reportingPlatform) {
        throw new TypeError('DecisioningPlatform already has a reporting lifecycle installed');
      }
      if (!platform.reporting) {
        Object.defineProperty(platform, 'reporting', {
          value: reportingPlatform,
          enumerable: true,
          configurable: false,
          writable: false,
        });
      }
      return platform as TPlatform & { reporting: ReliableReportingPlatform<TCtxMeta> };
    },

    async runLatestClosedSubdayPeriods(runOptions) {
      if (!Number.isFinite(runOptions.now.getTime())) throw new TypeError('now must be a valid Date');
      await checkSchema();
      const definitionIds = runOptions.definitionIds ? new Set(runOptions.definitionIds) : undefined;
      const configurations = (await options.store.listConfigurations(runOptions.accountId)).filter(
        configuration =>
          !isReportingLedgerOwedSetV1(configuration) &&
          configuration.schedule.periodMilliseconds > 0 &&
          configuration.schedule.periodMilliseconds < DAY_MILLISECONDS &&
          (!definitionIds || definitionIds.has(configuration.report_definition_id))
      );
      const aggregate = {
        planned: 0,
        claimed: 0,
        revisionsCommitted: 0,
        notReady: 0,
        failed: 0,
        reconcilesDeferred: 0,
        configurationFailures: [] as Array<{ configurationId: string; error: unknown }>,
      };
      const lockContendedConfigurationIds = new Set<string>();
      for (const configuration of configurations) {
        try {
          const result = await producer.runLatestClosedPeriod({
            configurationId: configuration.configurationId,
            now: runOptions.now,
          });
          aggregate.planned += result.planned;
          aggregate.claimed += result.claimed;
          aggregate.revisionsCommitted += result.revisionsCommitted;
          aggregate.notReady += result.notReady;
          aggregate.failed += result.failed;
          aggregate.reconcilesDeferred += result.reconcilesDeferred;
          for (const id of result.lockContendedConfigurationIds ?? []) lockContendedConfigurationIds.add(id);
        } catch (error) {
          aggregate.failed += 1;
          aggregate.configurationFailures.push({ configurationId: configuration.configurationId, error });
        }
      }
      return {
        ...aggregate,
        ...(lockContendedConfigurationIds.size
          ? { lockContendedConfigurationIds: [...lockContendedConfigurationIds] }
          : {}),
      };
    },

    async runCycle(cycle) {
      const execute = await prepareCycle(cycle);
      return execute();
    },

    async runMaintenance(maintenanceOptions) {
      if (maintenance === undefined) {
        throw new TypeError('runMaintenance requires the maintenance option');
      }
      maintenanceOptions?.signal?.throwIfAborted();
      return runLedgerMaintenance(maintenanceOptions?.signal);
    },

    start(scheduler) {
      if (schedulerPromise) throw new Error('Reliable reporting scheduler is already running');
      positiveInteger(scheduler.intervalMilliseconds, 'intervalMilliseconds');
      schedulerAbort = new AbortController();
      const signal = schedulerAbort.signal;
      const scheduledMaintenance =
        maintenance === undefined
          ? undefined
          : {
              intervalMilliseconds: maintenance.intervalMilliseconds,
              run: () =>
                runLedgerMaintenance(signal, error =>
                  reportReportingSchedulerError(scheduler, signal, error, { phase: 'maintenance' })
                ),
            };
      schedulerPromise = schedulerLoop(
        service,
        prepareCycle,
        scheduler,
        signal,
        options.store,
        options.subscribers,
        scheduledMaintenance
      ).finally(() => {
        schedulerPromise = undefined;
        schedulerAbort = undefined;
      });
    },

    async stop() {
      const running = schedulerPromise;
      schedulerAbort?.abort();
      if (running) await running;
    },
  };

  return service;
}

function createRoutedSource(
  sources: ReadonlyMap<string, ReportingSourceWithReaderV1>,
  offerings: ReadonlyMap<string, ReportingSourceOfferingV1>
): ReportingSourceWithReaderV1 {
  const capabilities = reportingSourceCapabilitiesV1([...offerings.values()], 'reliable-reporting-service-v1');
  return {
    capabilities,
    execute(request, context): Promise<ReportingSourceExecutorResultV1> {
      return routeSource(sources, request.sourceScope).execute(request, context);
    },
    read(input) {
      return routeSource(sources, input.sourceScope).read(input);
    },
  };
}

function routeSource(
  sources: ReadonlyMap<string, ReportingSourceWithReaderV1>,
  sourceScope: Record<string, unknown>
): ReportingSourceWithReaderV1 {
  const adapterId = sourceScope[ADAPTER_SCOPE_KEY];
  const source =
    typeof adapterId === 'string'
      ? sources.get(adapterId)
      : sources.size === 1
        ? sources.values().next().value
        : undefined;
  if (!source) throw new TypeError('Reporting sourceScope has no installed adapter route');
  return source;
}

async function schedulerLoop<TCtxMeta>(
  service: ReliableReportingServiceV1<TCtxMeta>,
  prepareCycle: (
    cycle: ReliableReportingCycleOptionsV1
  ) => Promise<() => ReturnType<ReliableReportingServiceV1<TCtxMeta>['runCycle']>>,
  options: ReliableReportingSchedulerOptionsV1,
  signal: AbortSignal,
  store: ReportingLedgerStore,
  subscribers: CreateReportingProducerOptionsV1['subscribers'],
  maintenance?: { intervalMilliseconds: number; run: () => Promise<unknown> }
): Promise<void> {
  // Rotation cursor. Without it the same ledger order runs every interval, so a
  // tenant early in that order can consume the whole per-pass budget and the
  // tenants behind it never produce.
  let rotation = 0;
  let lastMaintenanceAt: number | undefined;
  const generationRetries = new Map<string, Promise<void>>();
  let activeGenerationRetries = 0;
  const scheduleGenerationRetry = (accountId: string, configurationId: string) => {
    const key = `${accountId}\u0000${configurationId}`;
    if (signal.aborted || generationRetries.has(key)) return;
    const task = (async () => {
      let delay = 1_000;
      while (!signal.aborted) {
        await reportingSchedulerDelay(delay * (0.8 + Math.random() * 0.4), signal);
        if (signal.aborted) return;
        while (activeGenerationRetries >= 4 && !signal.aborted) {
          await reportingSchedulerDelay(50, signal);
        }
        if (signal.aborted) return;
        activeGenerationRetries += 1;
        try {
          await service.producer.planObligations(new Date().toISOString(), {
            account_id: accountId,
            configurationId,
            ...(options.maxObligationsPerAccount !== undefined
              ? { maxObligations: options.maxObligationsPerAccount }
              : {}),
            ...(options.maxHistoryObligationsPerSource !== undefined
              ? { maxHistoryObligationsPerSource: options.maxHistoryObligationsPerSource }
              : {}),
          });
          const outcome = await service.producer.runWorker({
            account_id: accountId,
            retryConfigurationId: configurationId,
            signal,
            ...(options.maxWorkerIterationsPerAccount !== undefined
              ? { maxIterations: options.maxWorkerIterationsPerAccount }
              : {}),
            ...(options.maxHistorySlicesPerSource !== undefined
              ? { maxHistorySlicesPerSource: options.maxHistorySlicesPerSource }
              : {}),
            ...(options.retryDelayMilliseconds !== undefined
              ? { retryDelayMilliseconds: options.retryDelayMilliseconds }
              : {}),
            ...(options.executionDeadlineMilliseconds !== undefined
              ? { executionDeadlineMilliseconds: options.executionDeadlineMilliseconds }
              : {}),
            ...(options.settlementGraceMilliseconds !== undefined
              ? { settlementGraceMilliseconds: options.settlementGraceMilliseconds }
              : {}),
          });
          if (!outcome.lockContendedConfigurationIds?.includes(configurationId)) return;
        } catch (error) {
          if (signal.aborted) return;
          if (isReportingProducerLockContention(error)) {
            delay = Math.min(delay * 2, 30_000);
            continue;
          }
          await reportReportingSchedulerError(options, signal, error, { phase: 'cycle', accountId });
          return;
        } finally {
          activeGenerationRetries -= 1;
        }
        delay = Math.min(delay * 2, 30_000);
      }
    })().finally(() => generationRetries.delete(key));
    generationRetries.set(key, task);
  };
  async function forAccount(accountId: string | undefined, action: () => Promise<void>) {
    try {
      await action();
    } catch (error) {
      if (accountId !== undefined && isReportingProducerLockContention(error)) {
        const configurationId = (error as Error & { configurationId?: unknown }).configurationId;
        if (typeof configurationId === 'string') {
          scheduleGenerationRetry(accountId, configurationId);
          return;
        }
      }
      // One tenant's cycle failure must not starve the tenants queued behind
      // it: a persistently failing account would otherwise skip every later
      // account on every interval, indefinitely.
      await reportReportingSchedulerError(options, signal, error, { phase: 'cycle', accountId });
    }
  }

  async function planDuringPublication(since: number, until: AbortSignal) {
    let offset = 0;
    while (!until.aborted) {
      await reportingSchedulerDelay(options.intervalMilliseconds, until);
      if (until.aborted) break;
      let accounts: string[];
      try {
        accounts = rotateReportingRoster(await reportingDeploymentWideAccountIds(store), offset++);
      } catch (error) {
        await reportReportingSchedulerError(options, signal, error, { phase: 'roster' });
        continue;
      }
      for (const accountId of accounts) {
        if (until.aborted) break;
        await forAccount(accountId, () =>
          reserveReportingBoundaries(store, accountId, since, until, subscribers, options.maxObligationsPerAccount)
        );
      }
    }
  }

  while (!signal.aborted) {
    let accountIds: Array<string | undefined> = [];
    try {
      accountIds = options.deploymentWide
        ? // A single deployment-wide sweep shares one budget across every
          // tenant, so whichever account the ledger returns first can consume
          // it — the producer's own default cap starves the rest just as an
          // explicit per-account cap would. Enumerate the roster so each tenant
          // gets its own bounded cycle, and rotate the starting point each pass.
          rotateReportingRoster(await reportingDeploymentWideAccountIds(store), rotation)
        : rotateReportingRoster(
            validateAccountIds(
              typeof options.accountIds === 'function' ? await options.accountIds() : options.accountIds
            ),
            rotation
          );
    } catch (error) {
      await reportReportingSchedulerError(options, signal, error, { phase: 'roster' });
    }
    rotation += 1;
    // Reserve open periods across the deployment before a slow source can
    // carry later accounts past their period boundary without an obligation.
    const planningStartedAt = Date.now();
    const workers: Array<() => Promise<void>> = [];
    for (const accountId of accountIds) {
      if (signal.aborted) break;
      await forAccount(accountId, async () => {
        const cycleOptions: ReliableReportingCycleOptionsV1 = {
          ...(accountId === undefined ? { deploymentWide: true as const } : { accountId }),
          signal,
          ...(options.maxHistoryObligationsPerSource !== undefined
            ? { maxHistoryObligationsPerSource: options.maxHistoryObligationsPerSource }
            : {}),
          ...(options.maxHistorySlicesPerSource !== undefined
            ? { maxHistorySlicesPerSource: options.maxHistorySlicesPerSource }
            : {}),
          ...(options.maxObligationsPerAccount !== undefined
            ? { maxObligations: options.maxObligationsPerAccount }
            : {}),
          ...(options.maxWorkerIterationsPerAccount !== undefined
            ? { maxWorkerIterations: options.maxWorkerIterationsPerAccount }
            : {}),
          ...(options.retryDelayMilliseconds !== undefined
            ? { retryDelayMilliseconds: options.retryDelayMilliseconds }
            : {}),
          ...(options.executionDeadlineMilliseconds !== undefined
            ? { executionDeadlineMilliseconds: options.executionDeadlineMilliseconds }
            : {}),
          ...(options.settlementGraceMilliseconds !== undefined
            ? { settlementGraceMilliseconds: options.settlementGraceMilliseconds }
            : {}),
        };
        const execute = options.deploymentWide
          ? await prepareCycle(cycleOptions)
          : () => service.runCycle(cycleOptions);
        const run = async () => {
          const cycle = await execute();
          if (accountId !== undefined) {
            for (const configurationId of cycle.lockContendedConfigurationIds ?? []) {
              scheduleGenerationRetry(accountId, configurationId);
            }
          }
          // The issue observer's failures never fail the cycle; each still reaches onError.
          for (const error of cycle.issueEvents?.errors ?? []) {
            await reportReportingSchedulerError(options, signal, error, { phase: 'issue_observer', accountId });
          }
        };
        if (options.deploymentWide) workers.push(() => forAccount(accountId, run));
        else await run();
      });
    }
    const published = new AbortController();
    const planning = options.deploymentWide
      ? planDuringPublication(planningStartedAt, AbortSignal.any([signal, published.signal]))
      : undefined;
    try {
      for (const run of workers) {
        if (signal.aborted) break;
        await run();
      }
    } finally {
      published.abort();
      await planning;
    }
    // Maintenance is paced independently of the cycle interval: it runs on the
    // first pass and then at most once per its own interval, after the tenants'
    // cycles so it never delays them.
    if (
      maintenance &&
      !signal.aborted &&
      (lastMaintenanceAt === undefined || Date.now() - lastMaintenanceAt >= maintenance.intervalMilliseconds)
    ) {
      lastMaintenanceAt = Date.now();
      try {
        await maintenance.run();
      } catch (error) {
        // A failing maintenance pass must not stop the producer loop.
        await reportReportingSchedulerError(options, signal, error, { phase: 'maintenance' });
      }
    }
    if (!signal.aborted) await reportingSchedulerDelay(options.intervalMilliseconds, signal);
  }
  await Promise.allSettled([...generationRetries.values()]);
}

function validateAccountIds(values: readonly string[]): Array<string | undefined> {
  if (!Array.isArray(values)) {
    throw new TypeError('Reporting scheduler accountIds resolver must return an array');
  }
  const unique = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 255) {
      throw new TypeError('Reporting scheduler accountIds must contain bounded non-empty strings');
    }
    unique.add(value);
  }
  return [...unique];
}

function isReportingProducerLockContention(value: unknown): value is Error {
  return value instanceof Error && value.name === 'ReportingProducerLockContentionError';
}

/**
 * Resolve the account a cycle may touch, failing closed.
 *
 * `accountId: ''` is a well-typed value that would otherwise fall through the
 * old truthiness test and silently widen one tenant's cycle into a
 * deployment-wide scan. Widening the scope is only ever reachable through the
 * explicit `deploymentWide: true` opt-in.
 */
function cycleAccountId(cycle: ReliableReportingCycleOptionsV1): string | undefined {
  const requested = (cycle as { accountId?: unknown }).accountId;
  if (cycle.deploymentWide === true) {
    if (requested !== undefined) {
      throw new TypeError('Reliable reporting cycles cannot combine deploymentWide with an accountId');
    }
    return undefined;
  }
  if (typeof requested !== 'string' || requested.length === 0 || requested.length > 255) {
    throw new TypeError('Reliable reporting cycles require deploymentWide: true or a bounded non-empty accountId');
  }
  return requested;
}

/**
 * Keep pre-service configuration generations replayable.
 *
 * Generations installed through the producer directly stored `sourceScope`
 * exactly as the seller resolved it, without the reserved adapter route key.
 * Adding that key on a same-generation replay would change the semantic
 * fingerprint and surface as `Reporting configuration generation is immutable`,
 * contradicting the documented migration path. Reuse the stored keyless scope
 * when it matches the freshly resolved route; the producer still refuses the
 * install if any other semantic field moved, and a keyless generation can never
 * be created here because only an existing record is ever reused.
 */
/** The stored generation this install would replay, if any. */
function predecessorGeneration(
  configurations: readonly ReportingLedgerConfigurationV1[],
  configuration: Pick<ReliableReportingConfigurationInputV1, 'delivery_config_id' | 'delivery_config_version'>
): ReportingLedgerConfigurationV1 | undefined {
  return configurations.find(
    value =>
      value.subscription === undefined &&
      value.delivery_config_id === configuration.delivery_config_id &&
      value.delivery_config_version === configuration.delivery_config_version
  );
}

function keylessPredecessorScope(
  predecessor: ReportingLedgerConfigurationV1 | undefined,
  resolvedScope: Record<string, unknown>,
  adapterCount: number
): Record<string, unknown> | undefined {
  if (!predecessor || Object.prototype.hasOwnProperty.call(predecessor.sourceScope, ADAPTER_SCOPE_KEY)) {
    return undefined;
  }
  // A keyless scope only routes through the sole-adapter fallback. Replaying
  // one into a multi-adapter deployment would hand back a configuration that
  // cannot name an adapter, so every later execute and read would fail. Refuse
  // the replay instead of succeeding into a permanently broken generation.
  if (adapterCount > 1) {
    throw new TypeError(
      'Reporting configuration generation predates the adapter route key and cannot be routed with ' +
        'multiple adapters installed; install a new generation with an explicit adapter route'
    );
  }
  if (canonicalize(predecessor.sourceScope) !== canonicalize(resolvedScope)) return undefined;
  return structuredClone(predecessor.sourceScope);
}

function validateDeliveryOffering(
  source: ReportingSourceOfferingV1,
  delivery: ReportingDeliveryOffering,
  allowManagedDelivery = false,
  servesSubscriptions = false
): void {
  if (delivery.offering_id !== source.offeringId) throw new TypeError('Source and delivery offering IDs differ');
  if (delivery.report_definition_id !== source.contract.report_definition_id) {
    throw new TypeError('Source and delivery report definitions differ');
  }
  if (
    delivery.report_definition_uri !== source.contract.reportDefinitionUri ||
    delivery.report_definition_sha256 !== source.contract.reportDefinitionSha256 ||
    delivery.reporting_profile.id !== source.contract.reportingProfile ||
    delivery.reporting_profile.version !== source.contract.schemaVersion ||
    delivery.reporting_profile.schema_uri !== source.contract.schemaUri ||
    delivery.reporting_profile.schema_sha256 !== source.contract.schemaSha256 ||
    delivery.reporting_profile.schema_dialect !== source.contract.schemaDialect ||
    delivery.reporting_profile.schema_ref_policy !== source.contract.schemaRefPolicy
  ) {
    throw new TypeError('Delivery offering does not describe the source contract');
  }
  if (
    !allowManagedDelivery &&
    (delivery.method !== undefined ||
      delivery.reconciliation_mode !== 'delivery_only' ||
      delivery.feed_purpose === 'billing')
  ) {
    throw new TypeError(
      'Managed Delivery and Reconciled Billing require createPostgresReliableReportingProductionService from @adcp/reporting-storage/service'
    );
  }
  // Refused here rather than at install: capabilities are built from these
  // offerings, so accepting one whose alignment can never be installed would
  // advertise a schedule to every buyer that the service always rejects.
  if (delivery.schedule.alignment === 'account_timezone') {
    // Each account's periods follow that account's timezone and its cutovers, which only the
    // subscription engine resolves (from `accounts.list` items' `timezone`). Account-level
    // generations run one grid from the routed source timezone and cannot follow them.
    if (!servesSubscriptions) {
      throw new TypeError(
        "ReliableReportingService serves 'account_timezone' period alignment only on the subscription path; " +
          'pass a subscriptions block so each account owes the periods of its own timezone'
      );
    }
    // The source is asked for whole local dates, so it must report in each account's zone, which
    // resolveSource returns. A source pinned to one zone cannot produce another zone's days.
    if (source.sourceTimezone.ianaTimezone !== undefined) {
      throw new TypeError(
        "An 'account_timezone' delivery offering needs a source offering whose timezone is resolved per " +
          "account (omit sourceTimezone.ianaTimezone); a source pinned to one zone cannot report other accounts' days"
      );
    }
  } else if (delivery.schedule.alignment !== 'utc' && delivery.schedule.alignment !== 'source_timezone') {
    throw new TypeError(
      `ReliableReportingService cannot honor '${delivery.schedule.alignment}' period alignment; ` +
        'it generates periods only for utc and source_timezone alignments'
    );
  }
  assertOfferingScheduleShape(delivery);
  // Parse both advertised durations here. A snapshot offering advertising, say,
  // P1M is published happily and then throws `Invalid reporting duration` on
  // every install, because only the official branch parsed the SLA.
  const advertisedSla = parseAdvertisedDuration(delivery.schedule.delivery_sla, 'delivery_sla');
  const advertisedPeriod = parseAdvertisedDuration(delivery.schedule.period_duration, 'period_duration');
  if (delivery.supported_finality.includes('official') && source.publicationClass !== 'AUTHORITATIVE') {
    throw new TypeError('Official delivery finality requires an authoritative source offering');
  }
  // The ledger refuses any non-official configuration against an authoritative
  // source, so advertising snapshot for one publishes a finality every install
  // rejects.
  if (source.publicationClass === 'AUTHORITATIVE' && delivery.supported_finality.includes('snapshot')) {
    throw new TypeError(
      'Authoritative source offerings cannot advertise snapshot delivery finality; the ledger installs them ' +
        'as official only'
    );
  }
  if (delivery.supported_finality.includes('official') && source.publicationClass === 'AUTHORITATIVE') {
    // `expected_at` for an official period is period end + delivery_sla, but the
    // source cannot publish before its own declared finalization moment plus the
    // availability lag it expects after it. Advertising a shorter SLA promises a
    // deadline the adapter is structurally unable to meet on any period.
    const { finalization } = source;
    const readyOffset =
      finalization.schedule.daysAfterPeriodEnd * 86_400_000 +
      localTimeOfDayMilliseconds(finalization.schedule.sourceLocalReadyTime);
    // Worst case, not expected: the SLA is a maximum the seller promises for
    // every period, so a deadline only the typical period meets is untruthful.
    const earliest = readyOffset + reportingIsoDurationMillisecondsV1(finalization.worstCaseAvailabilityLag);
    if (advertisedSla < earliest) {
      throw new TypeError(
        'Official reporting delivery SLA is shorter than the source can finalize and publish; ' +
          'the advertised deadline is unreachable for every period'
      );
    }
  }
  if (source.publicationClass === 'PROVISIONAL_SNAPSHOT') {
    // A snapshot SLA is a promise about every period too. Advertising PT0S
    // against a source whose own worst case is PT6H tells buyers data is due at
    // period close while the upstream may still be six hours from having it.
    const worstCase = reportingIsoDurationMillisecondsV1(source.cadence.worstCaseAvailabilityLag);
    if (advertisedSla < worstCase) {
      throw new TypeError(
        'Snapshot reporting delivery SLA is shorter than the source worst-case availability lag; ' +
          'the advertised deadline is unreachable for every period'
      );
    }
  }
  // Decide pinned-zone feasibility before advertising the offering. Civil P1D
  // and source-local sub-day periods use the shared calendar resolver;
  // day-sized elapsed grids require a stable offset.
  const pinnedTimezone =
    delivery.schedule.period_timezone_policy === 'fixed'
      ? delivery.schedule.period_timezone
      : source.sourceTimezone.ianaTimezone;
  const pinnedSchedule = pinnedTimezone
    ? {
        anchor: new Date(reportingCalendarDayOrigin(pinnedTimezone)).toISOString(),
        periodMilliseconds: advertisedPeriod,
        deliverySlaMilliseconds: advertisedSla,
        recoveryWindowMilliseconds: DAY_MILLISECONDS,
        periodDuration: delivery.schedule.period_duration,
        alignment: delivery.schedule.alignment,
        periodTimezone: pinnedTimezone,
        deliverySlaDuration: delivery.schedule.delivery_sla,
      }
    : undefined;
  if (pinnedTimezone && pinnedSchedule && isReportingCalendarDay(pinnedSchedule, pinnedTimezone)) {
    assertReportingCalendarDaySource(pinnedSchedule, pinnedTimezone, source, Date.now());
  } else if (pinnedTimezone) {
    const now = Date.now();
    if (delivery.schedule.alignment === 'utc') assertReportingUtcAlignedSourceTimezone(pinnedTimezone, now);
    if (
      delivery.schedule.alignment === 'source_timezone' &&
      advertisedPeriod < DAY_MILLISECONDS &&
      /^PT/.test(delivery.schedule.period_duration)
    ) {
      createReportingPeriodCalendarV1({
        period_duration: delivery.schedule.period_duration,
        alignment: 'source_timezone',
        timezone: pinnedTimezone,
      });
    } else if (advertisedPeriod >= DAY_MILLISECONDS) {
      // Boundaries are derived from the protocol origin, so the zone has to hold
      // one offset all the way from 1970 — not merely today. Asia/Singapore
      // (+07:30 to +08:00) and Asia/Kathmandu (+05:30 to +05:45) are rock stable
      // now, yet their 1970 grid is half an hour off local midnight, so no P1D
      // anchor is installable and the offering must not be advertised.
      //
      // That is a comparison of two instants, not a scan of the whole span:
      // Asia/Shanghai and Asia/Seoul each ran DST in the 1980s and returned to
      // the offset they had in 1970, so their grid still lands on local midnight
      // and a recent generation installs fine. Scanning from the origin refused
      // them for history no obligation will ever be generated in. Stability is
      // then checked over the same operational horizon installation uses.
      const originMs = reportingScheduleOriginV1(
        delivery.schedule.alignment === 'utc' ? 'utc' : 'source_timezone',
        pinnedTimezone
      );
      if (reportingUtcOffsetMinutesV1(pinnedTimezone, originMs) !== reportingUtcOffsetMinutesV1(pinnedTimezone, now)) {
        throw new TypeError(
          'Reporting source timezone no longer observes its schedule-origin offset; no anchor derived from the ' +
            'protocol origin can land on source-local midnight'
        );
      }
      assertConstantUtcOffset(
        pinnedTimezone,
        now - OFFSET_BACKWARD_HORIZON_DAYS * DAY_MILLISECONDS,
        now + OFFSET_FORWARD_HORIZON_DAYS * DAY_MILLISECONDS
      );
    }
  }
  validateDeliveryWindow(source, delivery, advertisedPeriod);
  if (delivery.reporting_profile.primary_keys.length === 0) {
    throw new TypeError('Delivery offering requires at least one reporting primary key');
  }
  if (delivery.reporting_profile.grain !== source.grain) {
    throw new TypeError('Delivery offering grain does not match its source offering grain');
  }
  if (
    delivery.schedule.period_timezone_policy === 'fixed' &&
    source.sourceTimezone.ianaTimezone !== undefined &&
    delivery.schedule.period_timezone !== source.sourceTimezone.ianaTimezone
  ) {
    throw new TypeError('Delivery offering pins a period timezone its source offering does not declare');
  }
  if (delivery.supported_finality.length === 0) {
    throw new TypeError('Delivery offering must advertise at least one supported finality');
  }
  if (new Set(delivery.supported_finality).size !== delivery.supported_finality.length) {
    throw new TypeError('Delivery offering supported finality values must be unique');
  }
}

function validateDeliveryWindow(
  source: ReportingSourceOfferingV1,
  delivery: ReportingDeliveryOffering,
  period: number
): void {
  const min = reportingIsoDurationMillisecondsV1(source.windowing.minimumWindow);
  const max = reportingIsoDurationMillisecondsV1(source.windowing.maximumWindow);
  if (period < min || period > max) throw new TypeError('Delivery schedule is outside source window bounds');
  // Day-sized elapsed grids still need source-local midnight boundaries.
  // Sub-day source windows carry exact instants and remain representable
  // across an offset transition inside the source-local day.
  if (period >= DAY_MILLISECONDS && period % DAY_MILLISECONDS !== 0) {
    throw new TypeError(
      `Delivery schedule period '${delivery.schedule.period_duration}' is not a whole number of source-local ` +
        'days; the service generates period boundaries only on source-local midnight'
    );
  }
  // The offering's declared window bounds and the executor's per-request
  // ceiling are separate limits. A period inside the window but over the
  // request ceiling would install cleanly and then fail on every execution.
  const executorCeiling = source.sourceExecution.maximumWindowDaysPerRequest * 86_400_000;
  if (period > executorCeiling) {
    throw new TypeError(
      'Delivery schedule period exceeds the source executor maximumWindowDaysPerRequest; ' +
        'no single request could cover one period'
    );
  }
}

/**
 * An `account_timezone` period is asked of the source as whole local dates in the zone
 * resolveSource returned, so its boundaries must start local days there (midnight, or the instant
 * a midnight DST gap advances to). Refusing here names the cause, where the source would only
 * refuse the window.
 */
function assertSourceLocalOwedPeriod(
  owed: { period_start: string; period_end: string },
  sourceTimezone: string,
  periodDuration: string | undefined
): void {
  if (
    periodDuration &&
    /^PT/.test(periodDuration) &&
    reportingIsoDurationMillisecondsV1(periodDuration) < DAY_MILLISECONDS
  ) {
    const calendar = createReportingPeriodCalendarV1({
      period_duration: periodDuration,
      alignment: 'account_timezone',
      timezone: sourceTimezone,
    });
    const start = Date.parse(owed.period_start);
    const end = Date.parse(owed.period_end);
    if (calendar.floor(start) !== start || calendar.next(start) !== end) {
      throw new TypeError(
        `Subscription owes the account_timezone period [${owed.period_start}, ${owed.period_end}), which is not ` +
          `a ${periodDuration} source-local period in ${sourceTimezone}`
      );
    }
    return;
  }
  if (
    reportingLocalDayStartDateV1(Date.parse(owed.period_start), sourceTimezone) === undefined ||
    reportingLocalDayStartDateV1(Date.parse(owed.period_end), sourceTimezone) === undefined
  ) {
    throw new TypeError(
      `Subscription owes the account_timezone period [${owed.period_start}, ${owed.period_end}), which is not ` +
        `whole local days in the source timezone ${sourceTimezone}. resolveSource must return the account's ` +
        "timezone for an 'account_timezone' offering; a generation does not follow a later account timezone " +
        'change, nor a selector.period_timezone override the source does not report in'
    );
  }
}

function validateConfigurationAgainstDeliveryOffering(
  configuration: ReliableReportingConfigurationInputV1,
  offering: ReportingDeliveryOffering,
  automatedRecoveryWindowSeconds: number
): void {
  if (
    configuration.feedPurpose !== offering.feed_purpose ||
    configuration.report_definition_id !== offering.report_definition_id
  ) {
    throw new TypeError('Reporting configuration does not match its delivery offering');
  }
  if (!offering.supported_finality.includes(configuration.requiredFinality)) {
    throw new TypeError('Reporting configuration finality is not supported by its delivery offering');
  }
  if (
    configuration.schedule.periodMilliseconds !==
      reportingIsoDurationMillisecondsV1(offering.schedule.period_duration) ||
    configuration.schedule.deliverySlaMilliseconds !==
      reportingIsoDurationMillisecondsV1(offering.schedule.delivery_sla)
  ) {
    throw new TypeError('Reporting configuration schedule does not match its delivery offering');
  }
  // The public obligation due time always derives from `deliverySlaMilliseconds`.
  // Keep any private official/finalization cutoff aligned with the advertised
  // offering too, so source readiness cannot contradict discovery's availability
  // promise even though it never replaces protocol `expected_at`.
  if (
    configuration.schedule.officialAfterMilliseconds !== undefined &&
    configuration.schedule.officialAfterMilliseconds !== configuration.schedule.deliverySlaMilliseconds
  ) {
    throw new TypeError('Reporting official deadline must equal the advertised delivery SLA of its offering');
  }
  // `automated_recovery_window_seconds` is advertised once for the whole
  // service, and `recoveryDeadlineAt` — which drives the buyer-facing
  // consumer_status_pending signal — is computed from the configured window. A
  // configuration that undercuts the advertised value therefore marks a buyer
  // pending hours before the deadline the capability promised it. The two must
  // be the same number.
  if (configuration.schedule.recoveryWindowMilliseconds !== automatedRecoveryWindowSeconds * 1_000) {
    throw new TypeError(
      'Reporting configuration recovery window must equal the advertised automated recovery window; ' +
        'the advertised value is what buyer-facing deadlines are measured against'
    );
  }
}

/**
 * Validate the seller-resolved denominator and derive its media-buy scope.
 *
 * Deriving `mediaBuyIds` here rather than accepting it keeps the producer's
 * "media-buy scope equals the constituent denominator" invariant unreachable by
 * construction, so no buyer-named ID can ride along beside an authorized
 * constituent and reach `fetchSlice`.
 */
function trustedCoverage(
  coverage: ReliableReportingCoverageV1,
  requestedMetrics: readonly string[]
): {
  constituents: ReportingLedgerConfigurationV1['constituents'];
  mediaBuyIds: string[];
  packageBindings: NonNullable<ReportingLedgerConfigurationV1['packageBindings']>;
} {
  if (!coverage || typeof coverage !== 'object' || !Array.isArray(coverage.constituents)) {
    throw new TypeError('resolveCoverage must return an authorized constituent denominator');
  }
  const constituents = ReportingCoverageConstituentIdentityV1Schema.array()
    .min(1)
    .max(SOURCE_BATCH_MANIFEST_MAX_METRIC_AVAILABILITY_V1)
    .parse(structuredClone(coverage.constituents)) as ReportingLedgerConfigurationV1['constituents'];
  // Every slice carries one metric-availability cell per constituent-metric
  // pair, and the source contract bounds that product — not the constituent
  // count alone. 501 constituents against two metrics installed cleanly and
  // then failed every execution.
  if (constituents.length * requestedMetrics.length > SOURCE_BATCH_MANIFEST_MAX_METRIC_AVAILABILITY_V1) {
    throw new TypeError(
      'Reporting coverage exceeds the per-slice metric availability bound; reduce constituents or metrics'
    );
  }
  const constituentIds = new Set(constituents.map(value => value.constituentId));
  if (constituentIds.size !== constituents.length) {
    throw new TypeError('resolveCoverage must return unique constituent identities');
  }
  // The identity schema types each arm but does not tie the constituent's own
  // ids to the binding it carries. Contradictory lineage would be frozen into
  // the generation and every obligation, so refuse it before it is durable.
  for (const constituent of constituents) {
    const binding = constituent.productBinding as
      | { productId?: string; mediaBuyId?: string; packageId?: string }
      | undefined;
    if (!binding) continue;
    if (binding.productId !== constituent.productId) {
      throw new TypeError('resolveCoverage constituent productId contradicts its product binding');
    }
    if (constituent.constituentKind === 'media_buy' && binding.mediaBuyId !== constituent.mediaBuyId) {
      throw new TypeError('resolveCoverage constituent mediaBuyId contradicts its product binding');
    }
    if (constituent.constituentKind === 'package_item' && binding.packageId !== constituent.packageId) {
      throw new TypeError('resolveCoverage constituent packageId contradicts its product binding');
    }
  }
  const mediaBuyIds = [
    ...new Set(constituents.map(value => value.mediaBuyId).filter((value): value is string => Boolean(value))),
  ].sort();
  const rawBindings = coverage.packageBindings ?? [];
  if (!Array.isArray(rawBindings)) throw new TypeError('resolveCoverage packageBindings must be an array');
  const packageConstituents = constituents.filter(value => value.constituentKind === 'package_item');
  if (rawBindings.length !== packageConstituents.length) {
    throw new TypeError('resolveCoverage must bind every package_item constituent to one media buy');
  }
  const packageConstituentIds = new Set(packageConstituents.map(value => value.constituentId));
  const packageBindings = rawBindings.map(binding => {
    if (
      !binding ||
      typeof binding.constituentId !== 'string' ||
      typeof binding.mediaBuyId !== 'string' ||
      !packageConstituentIds.has(binding.constituentId) ||
      !mediaBuyIds.includes(binding.mediaBuyId)
    ) {
      throw new TypeError('resolveCoverage package binding is outside its authorized constituents');
    }
    return { constituentId: binding.constituentId, mediaBuyId: binding.mediaBuyId };
  });
  if (new Set(packageBindings.map(value => value.constituentId)).size !== packageBindings.length) {
    throw new TypeError('resolveCoverage package bindings must name unique constituents');
  }
  packageBindings.sort((left, right) =>
    left.constituentId < right.constituentId ? -1 : left.constituentId > right.constituentId ? 1 : 0
  );
  return { constituents, mediaBuyIds, packageBindings };
}

function sameIdMembers(left: readonly string[], right: readonly string[]): boolean {
  if (!Array.isArray(left)) throw new TypeError('expectedMediaBuyIds must be an array of media buy IDs');
  const expected = new Set(left);
  return expected.size === right.length && right.every(value => expected.has(value));
}

const DAY_MILLISECONDS = 86_400_000;
/**
 * Shorter than any real IANA offset era, so no offset change can hide between
 * two probes.
 */
const OFFSET_PROBE_STEP_DAYS = 10;
/** Construction-time window when no anchor exists yet. */
const OFFSET_BACKWARD_HORIZON_DAYS = 400;
/** Periods the planner will generate before this configuration is revisited. */
const OFFSET_FORWARD_HORIZON_DAYS = 400;

/**
 * Refuse a schedule the installed executor could never satisfy.
 *
 * The P1D and source-local sub-day calendar paths resolve civil boundaries and
 * check source feasibility. Other supported schedules retain the elapsed grid
 * `anchor + n * periodMilliseconds` and its phase constraint:
 *
 *  - **Phase.** `core/reporting-schedule.json` fixes interval zero: `utc` uses
 *    1970-01-01T00:00:00Z, `source_timezone` uses local midnight on that date
 *    in the period timezone. A compliant generation anchors on that origin, so
 *    the anchor is validated as "sits on a protocol boundary", not as "is
 *    recent" — a 1970 origin is the compliant case, not a suspect one.
 * Day-sized elapsed grids additionally require offset stability. The spec
 *    generates calendar durations with local civil-time arithmetic across DST;
 *    this service multiplies fixed milliseconds. The two agree only while the
 *    zone's UTC offset holds still, so a zone that moves its offset is refused
 *    rather than silently drifting to 23:00 local.
 *
 * Both checks are bounded: the phase test is arithmetic, and the offset scan
 * covers only the operational window around now, never the whole span back to
 * the origin.
 */
function assertSupportedScheduleSemantics(
  schedule: ReliableReportingConfigurationInputV1['schedule'],
  offering: ReportingDeliveryOffering,
  sourceTimezone: string,
  sourceOffering: ReportingSourceOfferingV1
): void {
  const { alignment } = offering.schedule;
  if (alignment === 'account_timezone') {
    throw new TypeError(
      "Reporting offerings with 'account_timezone' alignment are served only through reporting subscriptions, " +
        'which owe each account the periods of its own timezone; subscribe to the offering instead of ' +
        'installing an account-level configuration'
    );
  }
  if (alignment !== 'utc' && alignment !== 'source_timezone') {
    throw new TypeError(
      `ReliableReportingService cannot honor '${alignment}' period alignment; it generates fixed-length ` +
        'periods from the utc and source_timezone origins'
    );
  }
  if (offering.schedule.period_timezone_policy === 'fixed' && offering.schedule.period_timezone !== sourceTimezone) {
    throw new TypeError('Reporting offering pins a period timezone that is not the resolved source timezone');
  }
  if (schedule.periodMilliseconds >= DAY_MILLISECONDS && schedule.periodMilliseconds % DAY_MILLISECONDS !== 0) {
    throw new TypeError('Reporting periods at least one day long must be a whole number of source-local days');
  }
  const anchorMs = Date.parse(schedule.anchor);
  if (!Number.isFinite(anchorMs)) throw new TypeError('Reporting configuration anchor must be a valid instant');

  const calendarDaySchedule = {
    ...schedule,
    periodDuration: offering.schedule.period_duration,
    alignment,
    periodTimezone: sourceTimezone,
    deliverySlaDuration: offering.schedule.delivery_sla,
  };
  if (isReportingCalendarDay(calendarDaySchedule, sourceTimezone)) {
    assertReportingCalendarDaySource(calendarDaySchedule, sourceTimezone, sourceOffering, Date.now());
    return;
  }

  const now = Date.now();
  if (alignment === 'utc') assertReportingUtcAlignedSourceTimezone(sourceTimezone, now);

  if (schedule.periodMilliseconds < DAY_MILLISECONDS && /^PT/.test(offering.schedule.period_duration)) {
    if (alignment === 'source_timezone') {
      assertReportingLocalSubdaySchedule(
        {
          ...schedule,
          periodDuration: offering.schedule.period_duration,
          alignment,
          periodTimezone: sourceTimezone,
          deliverySlaDuration: offering.schedule.delivery_sla,
        },
        sourceTimezone
      );
    }
    return;
  }

  const originMs = reportingScheduleOriginV1(alignment, sourceTimezone);
  const phase =
    (((anchorMs - originMs) % schedule.periodMilliseconds) + schedule.periodMilliseconds) % schedule.periodMilliseconds;
  if (phase !== 0) {
    throw new TypeError(
      `Reporting configuration anchor is not on a '${alignment}' period boundary; boundaries are derived from ` +
        'the protocol origin (1970-01-01 local midnight) plus whole periods'
    );
  }

  // Scan the whole span the planner can generate obligations across, from the
  // anchor through the forward horizon. A window around today would miss a zone
  // that changed and changed back: today's offset matches the anchor's, every
  // boundary the window samples is local midnight, and the periods in between
  // silently land at 01:00 local while the planner still schedules them.
  // Default ownership begins at `max(anchor, installedAt)` (producer.ts), with
  // explicit history validated separately. History the planner will not touch
  // must not refuse a configuration. Scanning from the anchor rejected
  // the protocol's own 1970 origin for any zone that ran DST decades ago —
  // Asia/Shanghai, Asia/Seoul — while the same offering accepted a recent
  // anchor, which is the same schedule. Validate the operational span instead,
  // and confirm separately that the grid the anchor sits on still lands on
  // source-local midnight today.
  const spanStartMs = Math.max(anchorMs, now - OFFSET_BACKWARD_HORIZON_DAYS * DAY_MILLISECONDS);
  const spanEndMs = Math.max(now, anchorMs) + OFFSET_FORWARD_HORIZON_DAYS * DAY_MILLISECONDS;
  if (reportingUtcOffsetMinutesV1(sourceTimezone, originMs) !== reportingUtcOffsetMinutesV1(sourceTimezone, now)) {
    throw new TypeError(
      'Reporting source timezone no longer observes its schedule-origin offset; no anchor derived from the ' +
        'protocol origin can land on source-local midnight'
    );
  }
  assertConstantUtcOffset(sourceTimezone, spanStartMs, spanEndMs);
  if (!reportingIsSourceLocalMidnightV1(spanStartMs === anchorMs ? anchorMs : now, sourceTimezone)) {
    // A boundary in the operational window, not merely the historical anchor.
    const ordinal = Math.ceil((spanStartMs - originMs) / schedule.periodMilliseconds);
    if (!reportingIsSourceLocalMidnightV1(originMs + ordinal * schedule.periodMilliseconds, sourceTimezone)) {
      throw new TypeError('Reporting configuration boundaries do not land on source-local midnight');
    }
  }
}

/**
 * Refuse a zone whose UTC offset moves anywhere in `[startMs, endMs]`.
 *
 * The spec generates calendar durations with local civil-time arithmetic across
 * transitions; this service multiplies fixed milliseconds. The two agree only
 * while the offset holds still, so any change in the operational span means
 * boundaries drift off source-local midnight.
 */
function assertConstantUtcOffset(timeZone: string, startMs: number, endMs: number): void {
  const baseline = reportingUtcOffsetMinutesV1(timeZone, startMs);
  for (let instant = startMs; instant < endMs; instant += OFFSET_PROBE_STEP_DAYS * DAY_MILLISECONDS) {
    if (reportingUtcOffsetMinutesV1(timeZone, instant) !== baseline) {
      throw new TypeError(
        'Reporting source timezone changes its UTC offset; fixed-length periods cannot express its local days'
      );
    }
  }
  if (reportingUtcOffsetMinutesV1(timeZone, endMs) !== baseline) {
    throw new TypeError(
      'Reporting source timezone changes its UTC offset; fixed-length periods cannot express its local days'
    );
  }
}

/**
 * Enforce the conditional field shape `core/reporting-schedule-offering.json`
 * defines per alignment. The generated Zod mirrors the property types but not
 * the `allOf`/`if` branches, so an offering can otherwise advertise a
 * `period_anchor` that the alignment forbids.
 */
function assertOfferingScheduleShape(offering: ReportingDeliveryOffering): void {
  const advertised = offering.schedule as Record<string, unknown>;
  const forbid = (fields: readonly string[]): void => {
    for (const field of fields) {
      if (advertised[field] !== undefined) {
        throw new TypeError(
          `Reporting offering advertises ${field}, which '${offering.schedule.alignment}' alignment forbids`
        );
      }
    }
  };
  if (offering.schedule.alignment === 'utc' || offering.schedule.alignment === 'account_timezone') {
    forbid(['period_anchor', 'period_anchor_policy', 'period_timezone', 'period_timezone_policy']);
    return;
  }
  forbid(['period_anchor', 'period_anchor_policy']);
  const policy = offering.schedule.period_timezone_policy;
  if (policy === undefined) {
    throw new TypeError('source_timezone reporting offerings must advertise a period_timezone_policy');
  }
  if (policy === 'fixed') {
    if (offering.schedule.period_timezone === undefined) {
      throw new TypeError('A fixed source_timezone reporting offering must advertise its period_timezone');
    }
    return;
  }
  if (offering.schedule.period_timezone !== undefined) {
    forbid(['period_timezone']);
  }
}

function parseAdvertisedDuration(value: string, field: string): number {
  try {
    return reportingIsoDurationMillisecondsV1(value);
  } catch {
    throw new TypeError(
      `Reporting offering advertises a ${field} of '${value}' that this service cannot express as a fixed ` +
        'duration; every installation would reject it'
    );
  }
}

/** `HH:MM` local wall-clock offset from that day's local midnight. */
function localTimeOfDayMilliseconds(value: string): number {
  const [hours = 0, minutes = 0] = value.split(':').map(Number);
  return hours * 3_600_000 + minutes * 60_000;
}

function trustedCurrency(value: string): string {
  if (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value)) {
    throw new TypeError('resolveCurrency must return an ISO 4217-style three-letter uppercase currency');
  }
  return value;
}

function trustedTimezone(value: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) {
    throw new TypeError('resolveSource must return a bounded IANA sourceTimezone');
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(0);
  } catch {
    throw new TypeError('resolveSource must return a valid IANA sourceTimezone');
  }
  return value;
}

function assertNoUntrustedLineageFields(configuration: Record<string, unknown>): void {
  for (const field of [
    'account',
    'configurationId',
    'installedAt',
    'semanticFingerprint',
    'calendarRules',
    'historyStart',
    'historyStartOrdinal',
    'planningEnd',
    'sourceScope',
    'sourceTimezone',
    'contract',
    'currency',
    'ctx_metadata',
    'constituents',
    'mediaBuyIds',
    'packageBindings',
    'applicability',
    'products',
    'productIds',
    'subscription',
    'owedSet',
  ]) {
    if (Object.prototype.hasOwnProperty.call(configuration, field)) {
      throw new TypeError(`Reporting configuration must not supply trusted lineage field ${field}`);
    }
  }
}

function containsContextMetadata(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsContextMetadata);
  for (const [key, child] of Object.entries(value)) {
    if (/^(?:ctx_metadata|authInfo|auth_info)$/i.test(key) || containsContextMetadata(child)) return true;
  }
  return false;
}

function assertConsumerStatusStore(store: ReportingLedgerStore): void {
  const candidate = store as unknown as Record<string, unknown>;
  for (const method of ['getRevisionMetadata', 'getConsumerStatusBatchReplay', 'syncConsumerStatusBatch']) {
    if (typeof candidate[method] !== 'function') {
      throw new TypeError(`Consumer status requires a reporting ledger store with ${method}()`);
    }
  }
}

function positiveInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${field} must be a positive safe integer`);
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

export { ReportingConfigurationImmutableError, isReportingConfigurationImmutableError } from '../ledger';
export { ReportingIssueObserverError, createReportingIssueEventDispatcherV1 } from '../ledger';
export type {
  ReportingIssueEventDeliveryV1,
  ReportingIssueEventDispatcherOptionsV1,
  ReportingIssueEventDispatcherV1,
  ReportingIssueEventKindV1,
  ReportingIssueEventV1,
  ReportingIssueObserverV1,
} from '../ledger';
export { defaultSubscriptionConfiguration } from './managed';
export type {
  ReportDefinitionContractVersionV1,
  ReportingAdcp33OnlyReasonV1,
} from '../../server/reporting-definition-release';
export { coverageTraceForBuyer, diffCoverageTraces } from '../subscriptions/explain';
export type { CoverageTrace, CoverageTraceDifference, CoverageTraceStep } from '../subscriptions/explain';
export type {
  ExplainCoverageInput,
  SubscriptionAccountsPage,
  SubscriptionGrants,
  SubscriptionOptions,
  SubscriptionPlanningFailure,
} from './managed';
export * from './conformance';
export * from './scheduler-support';
