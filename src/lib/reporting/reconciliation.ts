import { createHash } from 'crypto';
import { reportingCommitExecution, type ReportingCommitHandleV1 } from './commit-coordination';
import { isAbortOrTimeoutError } from '../protocols/abort';
import { withMCPConnectionScope } from '../protocols/mcp-scope';
import type {
  GetReportingStatusRequest,
  GetReportingStatusResponse,
  ReportingAdjustment,
  ReportingAdjustmentReceipt,
  ReportingCanonicalContentDigest,
  ReportingControlTotal,
  ReportingMaterialization,
  ReportingObligation,
  ReportingReceipt,
  ReportingConsumerStatus,
  ReportingRevision,
  SyncReportingReceiptsRequest,
  SyncReportingReceiptsResponse,
} from '../types/tools.generated';
import { generateIdempotencyKey } from '../utils/idempotency';
import { canonicalize } from '../utils/jcs';
import { reportingMaxPageSize } from './pagination';
import { compareReportingInstants } from './ledger/instant';
import { REPORTING_LEDGER_CAPACITY_ERROR_CODE } from './ledger/types';
import {
  detectReportingContentMismatch,
  type ReportingContractFactsV1,
  type ReportingMismatchCodeV1,
  type ReportingRowEvidenceV1,
} from './content-mismatch';
import { isReportingControlTotals, isReportingReceiptEvidence, isReportingVerificationEvidence } from './evidence';
import {
  createReportingManifestInspector,
  ReportingInspectionError,
  type ReportingCredentialProvider,
  type ReportingManifestInspectorOptions,
  type ReportingResourceReader,
} from './inspection';

/** `sync-reporting-status-request.json` caps `statuses` at 100 per batch. */
const CONSUMER_STATUS_BATCH_MAX = 100;
const PENDING_STATUS_CONFIRMATION_MAX = 128;
const EMPTY_REVISION_COMMIT_BATCH_MAX = 16;
const EMPTY_REVISION_COMMIT_RESERVE_MS = 15_000;
const EMPTY_REVISION_COMMIT_RESERVE_SHARE = 1 / 12;
// Share each bounded pass even when the cost of an exact read is unknown.
const DAILY_OPENING_READS = 2;
const DAY_MILLISECONDS = 86_400_000;
const RECONCILIATION_BATCH_SIZE = 256;

/**
 * Ceiling on the accumulated rows of one revision read, in approximate bytes.
 *
 * `maxRecords` bounds the row *count*; this bounds their size, which is the
 * dimension a seller actually controls. Exceeding it is a buyer-side budget,
 * so it suppresses rather than accusing.
 */
const MAX_CONSUMED_REVISION_BYTES = 32 * 1024 * 1024;

/**
 * Containers the estimator will walk into for one row.
 *
 * Only containers count. An ordinary wide row — an array of a hundred thousand
 * numbers — is one container, so it is sized exactly; a structure that needs
 * more than this to describe is one the estimator declines to size.
 */
const MAX_ROW_ESTIMATE_CONTAINERS = 262_144;

/**
 * Marker for a deadline that resolved but fell outside the representable
 * range. Distinct from `undefined`, which means "nothing derived at all" and is
 * reported as a missing pin — a value the adopter did record and which
 * overflowed needs its own diagnosis, or they are sent to fix a field that is
 * not wrong.
 */
const OVERFLOWED_INSTANT = '\u0000overflow';

/**
 * How deep the walk goes before declining.
 *
 * Without it a deeply nested row overflows the stack, and the resulting
 * `RangeError` was being reported as `unreadable` / `transport_failed` — the
 * buyer accusing the seller for its own call stack.
 */
const MAX_ROW_ESTIMATE_DEPTH = 64;

// Runtime guards keep these evidence-bearing fields optional at the boundary so
// malformed or older seller payloads fail with reconciliation diagnostics rather
// than an unchecked property access.
type ManagedReportingObligation = ReportingObligation & {
  scope_resolved_at?: string;
  coverage?: ReportingCoverageEvidence;
};

export interface ReportingCoverageLimitation {
  reason:
    | 'offering_unsupported'
    | 'account_entitlement_unavailable'
    | 'credential_scope_insufficient'
    | 'provider_limitation'
    | 'capability_unknown';
  media_buy_id: string;
  package_ids?: string[];
}

export interface ReportingCoverageEvidence {
  status: 'full' | 'partial' | 'none' | 'unknown';
  evaluated_at: string;
  media_buy_ids: string[];
  fully_covered_media_buy_ids: string[];
  partially_covered_media_buy_ids: string[];
  unsupported_media_buy_ids: string[];
  unknown_media_buy_ids: string[];
  not_owed_media_buy_ids?: string[];
  package_ids: string[];
  covered_package_ids: string[];
  unsupported_package_ids: string[];
  unknown_package_ids: string[];
  not_owed_package_ids?: string[];
  limitations: ReportingCoverageLimitation[];
}

export type ExpectedReportingCoverage = Omit<
  ReportingCoverageEvidence,
  'evaluated_at' | 'limitations' | 'not_owed_media_buy_ids' | 'not_owed_package_ids'
>;

export type ExpectedReportingBuyCoverage = Omit<
  ExpectedReportingCoverage,
  'package_ids' | 'covered_package_ids' | 'unsupported_package_ids' | 'unknown_package_ids'
> & {
  package_ids?: never;
  covered_package_ids?: never;
  unsupported_package_ids?: never;
  unknown_package_ids?: never;
};

export type ReportingCanonicalDigestEvidence = ReportingCanonicalContentDigest & {
  canonicalization_uri: string;
};

type EmptyRevisionCommitResult = 'committed' | 'already_committed' | 'deferred';

type ManagedReportingRevision = Omit<ReportingRevision, 'canonical_content_digest'> & {
  report_definition_uri?: string;
  report_definition_sha256?: string;
  finality_basis?: 'source_final' | 'contractual_cutoff' | 'stabilized';
  finality_policy_id?: string;
  finalized_at?: string;
  coverage?: ReportingCoverageEvidence;
  canonical_content_digest?: ReportingCanonicalDigestEvidence;
};

export interface ReportingReconciliationClient {
  commitCoordination?: 'v1';
  getReportingStatus(
    params: GetReportingStatusRequest,
    options?: { signal?: AbortSignal }
  ): Promise<GetReportingStatusResponse>;
  syncReportingReceipts(
    params: SyncReportingReceiptsRequest,
    options?: { signal?: AbortSignal }
  ): Promise<SyncReportingReceiptsResponse>;
  /**
   * rc.3 consumer-status loop. Optional so existing adopters keep working:
   * when it is absent the reconciler still *plans* every status and reports it
   * on the result, it just cannot post. Supply it only against a seller that
   * advertises `consumer_status_task`.
   */
  syncReportingStatus?(
    params: {
      account?: GetReportingStatusRequest['account'];
      idempotency_key: string;
      statuses: Array<Record<string, unknown>>;
    },
    options?: { signal?: AbortSignal }
  ): Promise<{ status?: string; results?: unknown[] }>;
  /**
   * Exact-revision read, the only way a buyer can *earn* a `received`
   * statement.
   *
   * `observed_revision_content_sha256` is defined as the binding digest
   * "independently recomputed from the exact consumed Core revision binding".
   * Copying the seller's own `revision_content_sha256` out of the ledger would
   * hand that digest back unverified and turn buyer-attributed arrival evidence
   * into an echo. So the reconciler pages `reporting_rows` for the exact
   * revision, concatenates them in cursor order, and recomputes
   * SHA-256(JCS({reporting_revision_id,row_count,control_totals,reporting_rows}))
   * itself.
   *
   * Optional: without it the reconciler still plans `received` and
   * `content_mismatch`, but marks them `suppressed: 'consumption_unavailable'`
   * and posts neither. Attesting consumption we did not perform is the one
   * outcome worse than staying silent.
   *
   * A thrown error is posted as `unreadable` / `transport_failed`. For local,
   * retryable unavailability that must stay silent, throw
   * {@link ReportingRevisionReadDeferredError}. To report that you read the
   * content and rejected it, throw {@link ReportingRevisionContentRejectedError}.
   *
   * `options.reportingObligation` names the obligation the read is for. A
   * revision does not name its obligation, and a seller may list one slice
   * under several obligations — a provisional feed beside an official one —
   * so a client serving several needs it to route or log the read. It is
   * local context only: never send it on the wire, where `reporting_revision_id`
   * is the whole selector.
   */
  getMediaBuyDelivery?(
    params: {
      account?: GetReportingStatusRequest['account'];
      reporting_revision_id: string;
      pagination?: { max_results?: number; cursor?: string };
    },
    options?: {
      signal?: AbortSignal;
      reportingObligation?: ReportingRevisionReadObligation;
      deferEmptyCommit?: true;
      commit?: ReportingCommitHandleV1;
    }
  ): Promise<{
    status?: string;
    reporting_revision_binding?: {
      reporting_revision_id?: string;
      row_count?: number;
      control_totals?: ReportingControlTotal[];
      content_sha256?: string;
    };
    reporting_rows?: unknown[];
    pagination?: { has_more?: boolean; cursor?: string; total_count?: number };
  }>;
  commitEmptyRevisions?(
    entries: readonly Pick<ReportingInspectionContext, 'revision' | 'obligation'>[],
    options: { signal: AbortSignal; commit?: ReportingCommitHandleV1 }
  ): Promise<ReadonlyMap<string, EmptyRevisionCommitResult>>;
}

/**
 * The obligation an exact-revision read is for, passed to
 * `ReportingReconciliationClient.getMediaBuyDelivery` as
 * `options.reportingObligation`.
 */
export interface ReportingRevisionReadObligation {
  /** Seller-issued `reporting_obligation_id` whose current revision is being read. */
  reportingObligationId: string;
  /** The obligation's configuration generation. */
  deliveryConfigId: string;
  deliveryConfigVersion: number;
}

export interface ReportingLedger {
  ledgerSnapshotId: string;
  ledgerAsOf: string;
  /** Persist only after every page in this snapshot has been consumed. */
  changesCheckpoint?: string;
  accountId: string;
  scope: NonNullable<GetReportingStatusResponse['scope']>;
  obligations: ManagedReportingObligation[];
  revisions: ManagedReportingRevision[];
  materializations: ReportingMaterialization[];
  receipts: ReportingReceipt[];
  /** Immutable post-official billing corrections visible in this snapshot. */
  adjustments?: ReportingAdjustment[];
  /** This authenticated consumer's append-only acknowledgement history for corrections. */
  adjustmentReceipts?: ReportingAdjustmentReceipt[];
  /**
   * The authenticated caller's own append-only status history for this scope.
   * Sellers disclose no other consumer's statements, so this is the only way to
   * see the current leaf's *content* — which is what tells the buyer whether it
   * has anything new to say.
   */
  consumerStatuses?: ReportingConsumerStatus[];
}

/** Durable partial state for one snapshot-consistent reporting ledger walk. */
export interface ReportingLedgerWalkCheckpointV1 {
  validatedAgainst?: string;
  /** SHA-256 of the account and period request this walk belongs to. */
  requestSha256: string;
  /** Request pinned to the snapshot cursor until this walk completes. */
  request?: Omit<GetReportingStatusRequest, 'view' | 'pagination'>;
  /** Cursor that requests the first page not represented in this checkpoint. */
  cursor: string;
  ledgerSnapshotId: string;
  ledgerAsOf: string;
  changesCheckpoint?: string;
  changesCheckpointPresent: boolean;
  accountId: string;
  scope: NonNullable<GetReportingStatusResponse['scope']>;
  totalCount?: number;
  totalCountPresent: boolean;
  pageCount: number;
  seenCursors: string[];
  obligations: ReportingObligation[];
  revisions: ReportingRevision[];
  materializations: ReportingMaterialization[];
  receipts: ReportingReceipt[];
  adjustments: ReportingAdjustment[];
  adjustmentReceipts: ReportingAdjustmentReceipt[];
  consumerStatuses: ReportingConsumerStatus[];
}

/** Persistence hook used by a durable consumer to resume a bounded ledger walk. */
export interface ReportingLedgerWalkPersistenceV1 {
  checkpoint?: ReportingLedgerWalkCheckpointV1;
  validated?(checkpoint: ReportingLedgerWalkCheckpointV1): Promise<void>;
  save(checkpoint: ReportingLedgerWalkCheckpointV1 | undefined): Promise<void>;
}

export interface ReportingLedgerLimits {
  /** Cursor pages per read. Bounds the ledger walk and each revision row read. */
  maxPages?: number;
  /** Ledger records (obligations + revisions + adjustments) in one snapshot. */
  maxRecords?: number;
  /**
   * Wall-clock budget, applied per read: the ledger walk, each receipt write,
   * each posting batch, the summary read — and, shared across all of them, the
   * consumer-status consumption pass.
   */
  maxLoadMs?: number;
  /**
   * Rows accumulated from one exact-revision read. Separate from `maxRecords`,
   * which bounds *ledger* records: a caller who capped a small ledger at a few
   * hundred records should not thereby cap every revision read at the same
   * number. Defaults to 100,000, and exceeding it suppresses the statement
   * rather than accusing the seller.
   */
  maxRevisionRows?: number;
  /**
   * Approximate decoded bytes accumulated for one exact revision. Defaults to
   * 32 MiB; set 256 MiB during migration to retain the pre-14 ceiling.
   */
  maxRevisionBytes?: number;
}

interface ExpectedReportingPeriodBase {
  deliveryConfigId: string;
  deliveryConfigVersion: number;
  reportDefinitionId: string;
  feedPurpose: ReportingObligation['feed_purpose'];
  reportingProfile: string;
  destinationRef: string;
  deliveryMethod: ReportingMaterialization['method'];
  requiredFinality: ReportingObligation['required_finality'];
  reconciliationMode: ReportingObligation['reconciliation_mode'];
  /**
   * `full` requires the obligation's `coverage.status` to be `full`, under
   * either membership. An explicitly evaluated zero-buy period (`[]`) is full.
   */
  coverageRequirement: 'full' | 'allow_partial';
  reportDefinitionUri: string;
  reportDefinitionSha256: string;
  schemaVersion: string;
  schemaUri: string;
  schemaSha256: string;
  schemaDialect: 'https://json-schema.org/draft/2020-12/schema';
  schemaRefPolicy: 'local_fragment_only';
  /**
   * `metrics[].name` from the pinned report definition. Supplying it enables
   * the `metric_missing` arm of `content_mismatch`; omitting it means the buyer
   * never claims a promised metric is absent, which is the safe default.
   */
  committedMetrics?: readonly string[];
  /**
   * Units the pinned report definition fixed, keyed by metric/control-total
   * name. Enables the `currency_mismatch` arm. Omit to skip that check.
   */
  metricUnits?: Readonly<Record<string, string>>;
  /**
   * The seller's advertised `automated_recovery_window_seconds`, as the buyer
   * recorded it when accepting the configuration generation.
   *
   * It lives on `reporting-delivery-capabilities.json`, **not** on the
   * obligation, so the ledger cannot supply it — the buyer has to carry its own
   * copy. Without it the SDK cannot compute the rc.3 posting deadline, so it
   * marks nothing overdue and posts nothing automatically: silence is a counted
   * unknown, whereas posting on a guessed clock would churn the status chain.
   */
  automatedRecoveryWindowSeconds?: number;
  /**
   * The accepted configuration generation's `schedule.delivery_sla`, in
   * seconds, as the buyer recorded it.
   *
   * `expected_at` is "the resolved period end plus this duration". The seller
   * publishes `expected_at` on an obligation — but `obligation_missing` exists
   * precisely because there is no obligation, so for that statement the buyer
   * must derive it. Without this pin the SDK cannot prove a missing period is
   * yet owed, so it marks nothing overdue and posts nothing: `expected_period`
   * makes `obligation_missing` valid only at or after `expected_at`, and a
   * statement dated from the period end is rejected outright by a conformant
   * seller.
   */
  deliverySlaSeconds?: number;
  /**
   * Private source-finality cutoff retained for adopter compatibility.
   *
   * This value never replaces the protocol due-time pin: rc.4 defines
   * obligation `expected_at` as `period.end + delivery_sla` for every
   * finality. It may still describe an adopter's source-readiness policy.
   */
  officialAfterSeconds?: number;
  /**
   * `period.source_timezone` for the accepted generation.
   *
   * Preferred over the obligation's echo. The value is part of the
   * consumer-status chain's logical key, so a seller that varies its echo would
   * otherwise make the buyer append a fresh statement on every reconcile; the
   * buyer pinned this when it accepted the generation, and the seller's copy is
   * an echo of that.
   */
  periodSourceTimezone?: string;
  /** Consumer-pinned finality rule, required whenever an official revision is accepted. */
  officialFinality?: {
    policyId: string;
    basis: 'source_final' | 'contractual_cutoff' | 'stabilized';
  };
  periodStart: string;
  periodEnd: string;
}

interface ExpectedCanonicalization {
  id: string;
  uri: string;
  sha256: string;
  primaryKeys: string[];
}

/**
 * Which media buys an expected period covers, and so how an obligation's
 * `media_buy_ids` are matched.
 *
 * - `media_buy_ids` (the default when `membership` is omitted): the buyer
 *   registered an exact buy set (`scope: { media_buy_ids }`), so the
 *   obligation must carry exactly `mediaBuyIds`, and its coverage must equal
 *   the expected `coverage`. Set `packageCoverage: 'seller_frozen'` when the
 *   buyer can pin the buy set but package membership is resolved by the seller
 *   at the period boundary. In that mode `coverage` contains only buy fields;
 *   the obligation and revision must agree on valid package coverage.
 * - `all_media_buys`: the buyer registered `scope: { all_media_buys: true }`,
 *   so the seller freezes the set at `period.end`. The buyer cannot pin it in
 *   advance, so the period matches on its identity alone and pinning
 *   `mediaBuyIds` or `coverage` is a configuration error. To be definitive the
 *   obligation has to carry valid coverage evidence whose partition equals its
 *   own `media_buy_ids`, `scope_resolved_at` and `coverage.evaluated_at` at the
 *   instant `period.end`, and meet `coverageRequirement`; a failure is a
 *   blocking reason on the matched obligation, never a missing period.
 *   `[]` is an explicitly evaluated zero-buy period. Set `requiredMediaBuyIds` only to buys that unambiguously belong
 *   (seller-confirmed before `period.start`, flight covering the whole
 *   period). One the seller did not freeze is a blocking per-buy issue in
 *   `ObligationReconciliation.issues` (`REPORTING_SCOPE_MEMBER_MISSING`): the
 *   obligation still matches for the buys it lists, but the result is not
 *   definitive and the omitted buy must never be treated as reported.
 */
export type ExpectedReportingMembership =
  | { kind: 'media_buy_ids' }
  | {
      kind: 'all_media_buys';
      /** Buys that unambiguously belong to the period; each one the seller omits is a blocking issue. */
      requiredMediaBuyIds?: string[];
    };

/** Pin the buy set while the seller resolves package coverage at the period boundary. */
export type ExpectedReportingSellerPackageMembership = { kind: 'media_buy_ids'; packageCoverage: 'seller_frozen' };

type ExpectedReportingMembershipPins =
  | {
      membership?: { kind: 'media_buy_ids'; packageCoverage?: never };
      mediaBuyIds: string[];
      coverage: ExpectedReportingCoverage;
    }
  | {
      membership: ExpectedReportingSellerPackageMembership;
      mediaBuyIds: string[];
      coverage: ExpectedReportingBuyCoverage;
    }
  | {
      membership: Extract<ExpectedReportingMembership, { kind: 'all_media_buys' }>;
      /** The seller chooses the set; there is none to pin. */
      mediaBuyIds?: never;
      /** The seller's coverage is validated against its own frozen set instead. */
      coverage?: never;
    };

export type ExpectedReportingPeriod = ExpectedReportingPeriodBase &
  ExpectedReportingMembershipPins &
  (
    | { verificationProfile: 'canonical_digest'; canonicalization: ExpectedCanonicalization }
    | { verificationProfile: 'manifest_checksums' | 'native_commit'; canonicalization?: never }
  );

/**
 * A blocking per-buy finding about an obligation's seller-frozen membership.
 *
 * The obligation still matches its expected period and stays definitive for
 * the buys it lists, because that is what the seller attested. The named buy
 * is not reported and not covered for this period: never mark it reported or
 * fully covered from this obligation. Any such issue makes
 * `ReportingReconciliationResult.definitive` false.
 */
export interface ReportingMembershipIssueV1 {
  /** A `requiredMediaBuyIds` entry is absent from the obligation's frozen `media_buy_ids`. */
  code: 'REPORTING_SCOPE_MEMBER_MISSING';
  blocking: true;
  mediaBuyId: string;
  message: string;
}

/** The pinned buy set and buyer-known coverage, or `undefined` when the seller chooses them. */
function pinnedMembership(expected: ExpectedReportingPeriod):
  | {
      mediaBuyIds: string[];
      coverage: ExpectedReportingCoverage | ExpectedReportingBuyCoverage;
      packageCoverage?: 'seller_frozen';
    }
  | undefined {
  if (expected.membership?.kind === 'all_media_buys') return undefined;
  return {
    mediaBuyIds: expected.mediaBuyIds!,
    coverage: expected.coverage!,
    packageCoverage: expected.membership?.packageCoverage,
  };
}

function isExpectedBuyCoverage(value: unknown): value is ExpectedReportingBuyCoverage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const coverage = value as ExpectedReportingBuyCoverage;
  const buyKeys = new Set([
    'status',
    'media_buy_ids',
    'fully_covered_media_buy_ids',
    'partially_covered_media_buy_ids',
    'unsupported_media_buy_ids',
    'unknown_media_buy_ids',
  ]);
  if (Object.keys(coverage).some(key => !buyKeys.has(key))) return false;
  if (!['full', 'partial', 'none', 'unknown'].includes(coverage.status)) return false;
  const arrays = [
    coverage.media_buy_ids,
    coverage.fully_covered_media_buy_ids,
    coverage.partially_covered_media_buy_ids,
    coverage.unsupported_media_buy_ids,
    coverage.unknown_media_buy_ids,
  ];
  if (!arrays.every(uniqueStrings)) return false;
  const parts = [
    ...coverage.fully_covered_media_buy_ids,
    ...coverage.partially_covered_media_buy_ids,
    ...coverage.unsupported_media_buy_ids,
    ...coverage.unknown_media_buy_ids,
  ];
  return (
    new Set(parts).size === parts.length &&
    sameStringSet(parts, coverage.media_buy_ids) &&
    (coverage.status !== 'full' || sameStringSet(coverage.fully_covered_media_buy_ids, coverage.media_buy_ids)) &&
    (coverage.status !== 'none' ||
      (coverage.fully_covered_media_buy_ids.length === 0 &&
        coverage.partially_covered_media_buy_ids.length === 0 &&
        coverage.unknown_media_buy_ids.length === 0)) &&
    (coverage.status !== 'unknown' ||
      (coverage.fully_covered_media_buy_ids.length === 0 && coverage.partially_covered_media_buy_ids.length === 0))
  );
}

/**
 * Refuse a membership the reconciler would otherwise have to guess about:
 * a seller-frozen package roster with package pins,
 * an `all_media_buys` expectation that also pins a buy set or coverage
 * (silently dropping the pins would weaken the check the caller asked for),
 * an unknown kind, or a malformed `requiredMediaBuyIds`.
 */
function assertExpectedMemberships(expectedPeriods: readonly ExpectedReportingPeriod[] | undefined): void {
  for (const expected of expectedPeriods ?? []) {
    const membership: unknown = (expected as { membership?: unknown } | undefined)?.membership;
    if (membership === undefined) continue;
    const refuse = (detail: string): never => {
      throw new ReportingReconciliationError(
        'INVALID_EXPECTED_MEMBERSHIP',
        `Expected period ${boundedDiagnostic(String(expected.deliveryConfigId))} ${boundedDiagnostic(String(expected.periodStart))}: ${detail}`
      );
    };
    if (!membership || typeof membership !== 'object' || Array.isArray(membership)) {
      refuse('membership must be an object');
    }
    const { kind, packageCoverage, requiredMediaBuyIds } = membership as {
      kind?: unknown;
      packageCoverage?: unknown;
      requiredMediaBuyIds?: unknown;
    };
    if (kind === 'media_buy_ids') {
      if (packageCoverage === undefined) continue;
      if (packageCoverage !== 'seller_frozen') refuse("membership.packageCoverage must be 'seller_frozen'");
      const { coverage, mediaBuyIds } = expected as { coverage?: unknown; mediaBuyIds?: unknown };
      if (
        !uniqueStrings(mediaBuyIds) ||
        !isExpectedBuyCoverage(coverage) ||
        !sameStringSet(coverage.media_buy_ids, mediaBuyIds)
      ) {
        refuse('seller-frozen package coverage requires valid buy coverage without package fields');
      }
      continue;
    }
    if (kind !== 'all_media_buys') refuse("membership.kind must be 'media_buy_ids' or 'all_media_buys'");
    if (packageCoverage !== undefined) refuse('all_media_buys cannot set packageCoverage');
    const pins = expected as { mediaBuyIds?: unknown; coverage?: unknown };
    if (pins.mediaBuyIds !== undefined || pins.coverage !== undefined) {
      refuse('an all_media_buys expectation cannot also pin mediaBuyIds or coverage');
    }
    if (
      requiredMediaBuyIds !== undefined &&
      (!Array.isArray(requiredMediaBuyIds) || !requiredMediaBuyIds.every(id => typeof id === 'string' && id.length > 0))
    ) {
      refuse('membership.requiredMediaBuyIds must be an array of non-empty strings');
    }
  }
}

/** Two RFC 3339 instants that name the same moment, whatever their formatting. */
function sameInstant(left: unknown, right: unknown): boolean {
  const identity = instantIdentityKey(left);
  return identity !== undefined && identity === instantIdentityKey(right);
}

function instantIdentityKey(value: unknown): string | undefined {
  const normalized = normalizedInstant(value);
  if (normalized === undefined) return undefined;
  const fraction = (value: unknown): string => {
    if (typeof value !== 'string') return '';
    const separator = value.indexOf('.');
    if (separator < 0) return '';
    let end = separator + 1;
    while (end < value.length && value.charCodeAt(end) >= 48 && value.charCodeAt(end) <= 57) end++;
    while (end > separator + 1 && value.charCodeAt(end - 1) === 48) end--;
    return value.slice(separator + 1, end);
  };
  const leapSecond = (value: unknown): boolean =>
    typeof value === 'string' && RFC3339_INSTANT.exec(value)?.[6] === '60';
  return `${normalized}|${fraction(value)}|${leapSecond(value)}`;
}

function membershipIssues(
  obligation: ManagedReportingObligation,
  expected: ExpectedReportingPeriod | undefined
): ReportingMembershipIssueV1[] {
  const membership = expected?.membership;
  if (membership?.kind !== 'all_media_buys' || !Array.isArray(membership.requiredMediaBuyIds)) return [];
  if (!Array.isArray(obligation.media_buy_ids)) return [];
  const frozen = new Set(obligation.media_buy_ids);
  return [...new Set(membership.requiredMediaBuyIds)]
    .filter(id => !frozen.has(id))
    .map(id => ({
      code: 'REPORTING_SCOPE_MEMBER_MISSING' as const,
      blocking: true as const,
      mediaBuyId: id,
      message: `required media buy ${boundedDiagnostic(id)} is absent from the seller's frozen all_media_buys set: it is not reported or covered for this period`,
    }));
}

export interface ReportingObservation {
  rowCount: number;
  controlTotals: ReportingControlTotal[];
  canonicalContentDigest?: ReportingCanonicalDigestEvidence;
  manifestSha256?: string;
  nativeVersionRef?: string;
  consumerCommitRef?: string;
}

export interface ReportingCheckpointKey {
  /** Caller-defined stable seller + authenticated-principal scope. */
  consumerScope: string;
  accountId: string;
  reportingObligationId: string;
  reportingRevisionId: string;
  reportingMaterializationId: string;
  destinationRef: string;
  /** Versioned immutable-context identity; absent only for legacy custom-store callers. */
  contextFingerprint?: string;
}

export interface ReportingCheckpoint {
  receipt: ReportingReceipt;
  receiptSyncIdempotencyKey: string;
  /** SHA-256 of immutable inspection identity, excluding mutable seller health/counters. */
  contextFingerprint: string;
}

export interface ReportingCheckpointStore {
  get(key: ReportingCheckpointKey): Promise<ReportingCheckpoint | undefined>;
  put(key: ReportingCheckpointKey, checkpoint: ReportingCheckpoint): Promise<void>;
  /** Optional for backwards compatibility; required to make adjustment retries crash-safe. */
  getAdjustment?(key: ReportingAdjustmentCheckpointKey): Promise<ReportingAdjustmentCheckpoint | undefined>;
  /** Optional for backwards compatibility; required to make adjustment retries crash-safe. */
  putAdjustment?(key: ReportingAdjustmentCheckpointKey, checkpoint: ReportingAdjustmentCheckpoint): Promise<void>;
}

export interface ReportingAdjustmentCheckpointKey {
  /** Caller-defined stable seller + authenticated-principal scope. */
  consumerScope: string;
  accountId: string;
  reportingAdjustmentId: string;
  adjustsReportingRevisionId: string;
  /** Rejected leaf this acknowledgement replaces, absent for the first leaf. */
  supersedesReportingReceiptId?: string;
  /** Versioned immutable-context identity; prevents a changed correction from wedging the prior checkpoint. */
  contextFingerprint?: string;
}

export interface ReportingAdjustmentCheckpoint {
  adjustmentReceipt: ReportingAdjustmentReceipt;
  receiptSyncIdempotencyKey: string;
  /** SHA-256 of the immutable adjustment body. */
  contextFingerprint: string;
}

/** One consumer-status supersession chain: the logical key the spec defines. */
export interface ReportingPendingConsumerStatusKey {
  /** Stable, non-secret seller + authenticated-principal identity. */
  consumerScope: string;
  accountId: string;
  deliveryConfigId: string;
  deliveryConfigVersion: number;
  reportDefinitionId: string;
  periodStart: string;
  periodEnd: string;
}

export interface ReportingPendingConsumerStatus {
  /** The exact wire statement, replayed verbatim until the seller confirms it. */
  statement: Record<string, unknown>;
  /** Fingerprint of the claim it makes; a changed claim discards it. */
  claimFingerprint: string;
}

/**
 * Durable memory of a statement that has been built but not yet confirmed.
 *
 * `status_as_of` for `received` and `unreadable` is *when this consumer
 * consumed the revision* — buyer-attributed arrival evidence that the spec
 * explicitly refuses to let a seller substitute publication time for. That
 * makes it irreducibly stateful: a stateless reconciler cannot reproduce it,
 * so after a lost response it would build a different statement for the same
 * claim.
 *
 * Wire this store and the reconciler replays the original statement
 * byte-for-byte until the seller confirms it, which is the "exact retry" the
 * spec's `immutability` and `idempotency_key` rules are written around. Leave
 * it out and a re-plan is a new, valid statement instead: the chain still ends
 * with exactly one, it just is not literally the same one.
 */
export interface ReportingPendingConsumerStatusStore {
  get(key: ReportingPendingConsumerStatusKey): Promise<ReportingPendingConsumerStatus | undefined>;
  findPending?(
    keys: ReportingPendingConsumerStatusKey[],
    after: string | undefined,
    limit: number
  ): Promise<{
    entries: Array<{ key: ReportingPendingConsumerStatusKey; pending: ReportingPendingConsumerStatus }>;
    cursor?: string;
  }>;
  put(
    key: ReportingPendingConsumerStatusKey,
    pending: ReportingPendingConsumerStatus,
    lease?: ReportingPersistenceLeaseFenceV1
  ): Promise<void>;
  clear(
    key: ReportingPendingConsumerStatusKey,
    expected?: ReportingPendingConsumerStatus,
    lease?: ReportingPersistenceLeaseFenceV1
  ): Promise<void>;
}

/** Structural lease fence shared by durable consumer persistence roles. */
export interface ReportingPersistenceLeaseFenceV1 {
  scopeKey: string;
  ownerToken: string;
  generation: number;
  expiresAt: string;
}

export interface ReportingInspectionContext {
  obligation: ManagedReportingObligation;
  revision: ManagedReportingRevision;
  materialization: ReportingMaterialization;
  /** Independently selected consumer contract and coverage expectations. */
  expected: ExpectedReportingPeriod;
}

export interface ObligationReconciliation {
  reportingObligationId: string;
  definitive: boolean;
  reportingRevisionId?: string;
  reportingMaterializationId?: string;
  reasons: string[];
  /**
   * Blocking per-buy membership findings for an `all_media_buys` expectation.
   * Present only when non-empty. They leave this obligation's `definitive`
   * (which covers the buys it lists) unchanged and make the result's
   * `definitive` false.
   */
  issues?: ReportingMembershipIssueV1[];
}

/**
 * One consumer status the buyer owes for an expected period, with the deadline
 * that makes it owed.
 *
 * rc.3 moves the buyer's duty off "before you close the scope" and onto a
 * clock: a current status is owed by `expected_at` plus the seller's advertised
 * `automated_recovery_window_seconds`. A buyer still retrying at that point
 * posts `revision_missing` or `unreadable` and supersedes it later rather than
 * staying silent, because silence is what the seller counts in
 * `obligation_counts.consumer_status_pending`.
 *
 * That instant is the latest a status may be posted, not the earliest: by
 * default a revision the seller lists is read at once, and the `received` or
 * `content_mismatch` it earns is posted before the deadline
 * (`revisionReadTiming`).
 */
export interface ReportingConsumerStatusPlanV1 {
  emptyRevisionCommit?: EmptyRevisionCommitResult | 'failed';
  deliveryConfigId: string;
  deliveryConfigVersion: number;
  reportDefinitionId: string;
  period: { start: string; end: string; source_timezone: string };
  reportingObligationId?: string;
  reportingRevisionId?: string;
  observedRevisionContentSha256?: string;
  /**
   * The caller's current unsuperseded leaf, when the seller published one. A
   * new statement must name it; omitting it on a chain that already has a leaf
   * fails atomically rather than forking.
   */
  supersedesReportingStatusId?: string;
  consumerStatus: 'received' | 'obligation_missing' | 'revision_missing' | 'unreadable' | 'content_mismatch';
  mismatchCode?: ReportingMismatchCodeV1;
  failureCode?:
    | 'access_denied'
    | 'resource_not_found'
    | 'integrity_mismatch'
    | 'reader_incompatible'
    | 'transport_failed';
  /** `expected_at` + `automated_recovery_window_seconds`, when both are known. */
  deadline?: string;
  /**
   * True once the deadline has passed — the status is owed now, not at scope
   * close. Under the default `revisionReadTiming` a `received` or
   * `content_mismatch` is posted while this is still false, so read
   * `postedConsumerStatuses`, not this flag, for what was posted.
   */
  overdue: boolean;
  /**
   * When the consumer established this status.
   *
   * `undefined` while `requiresConsumption` is still true: a `received`
   * statement is dated from when the revision became consumable *to this
   * consumer*, which is not knowable until the buyer has actually read it.
   */
  statusAsOf?: string;
  /**
   * Earliest instant this statement may legally carry: the later of the
   * instant it became true and the superseded leaf's own `status_as_of`, since
   * `time` forbids a chain from moving backwards.
   */
  statusAsOfFloor: string;
  /**
   * True until the buyer has consumed the named revision and recomputed its
   * binding digest. `received` and `content_mismatch` both require that
   * recomputation, so neither may be posted while this is set.
   */
  requiresConsumption?: boolean;
  /**
   * Why this status was planned but not posted.
   *
   * - `unchanged` — the caller's current leaf already says exactly this. Posting
   *   it again would supersede a statement with its own duplicate, forever;
   *   `retention_and_limits` calls that pathological churn.
   * - `leaf_undisclosed` — the seller named a current leaf it did not return, so
   *   the buyer cannot tell whether it has anything new to say and declines to
   *   guess.
   * - `consumption_unavailable` — no exact-revision reader is wired, so the
   *   buyer cannot honestly attest consumption.
   * - `posting_unavailable` — no `syncReportingStatus` is wired, so there is
   *   nothing to append to. Without this the plan reads as live, due and
   *   unsuppressed while silently going nowhere.
   * - `period_identity_unknown` — the seller supplied a `period.source_timezone`
   *   that is not a recognized IANA zone. That value is part of the chain's
   *   logical key, so substituting one produces a statement the seller refuses
   *   on every run; `iana_timezone` forbids the substitution by name.
   * - `local_budget_exhausted` — the buyer's own read budget ran out before it
   *   could consume the revision. Self-inflicted, so it is silence rather than
   *   an `unreadable` claim against a seller that did nothing wrong.
   * - `deferred` — the runtime deliberately limited this pass to a priority
   *   revision. The later revision remains eligible for another pass without
   *   claiming that any wall-clock budget expired.
   * - `deadline_unknown` — no posting deadline could be derived, so this period
   *   will never post. Two causes, both named in `reason`: a pin the buyer has
   *   to supply is missing, or the seller's own `obligation.expected_at` is
   *   unreadable and its `schedule.delivery_sla` did not resolve one either.
   *   Without this value a permanent misconfiguration renders exactly like a
   *   period that is simply not due yet.
   * - `chain_indeterminate` — the seller's revision chain forked, or the buyer
   *   could not walk it. That is the buyer failing to read, not the seller
   *   failing to publish, and `revision_missing` would blame the wrong party.
   * - `outside_answered_scope` — no obligation matches the period, and the
   *   period lies wholly outside the horizon the seller echoed in
   *   `scope.period_start`/`period_end`. The seller was never asked about it,
   *   so its absence is not yet known to be missing, and the planned
   *   `obligation_missing` is withheld. The period is also left out of
   *   `missingExpectedPeriods` and keeps the result non-definitive.
   */
  suppressed?:
    | 'unchanged'
    | 'leaf_undisclosed'
    | 'consumption_unavailable'
    | 'local_budget_exhausted'
    | 'deferred'
    | 'deadline_unknown'
    | 'chain_indeterminate'
    | 'posting_unavailable'
    | 'period_identity_unknown'
    | 'outside_answered_scope';
  /**
   * Set when the seller's own `expected_at` is later than the buyer's pinned
   * expectation by more than its recovery window.
   *
   * The statement is still not posted — `expected_period` makes the seller's
   * instant authoritative, and a locally derived one would be refused. But
   * without this the period sits at `overdue: false` with `suppressed` unset,
   * indistinguishable from one that is simply not due yet, which is a silent
   * kill switch for the whole loop. **Alert on it.**
   */
  deadlineBeyondPin?: { declared: string; pinned: string };
  /** Why this status, in adopter-readable terms. Never a measurement claim. */
  reason: string;
}

/**
 * A seller-reported issue the buyer may need to put in front of a human,
 * carried with the escalation destination so an SDK user can page someone
 * without re-reading the capability document.
 */
export interface ReportingEscalationV1 {
  reportingObligationId: string;
  issueId: string;
  code: string;
  severity: string;
  responsibleParty: string;
  recommendedAction: string;
  /** Fixed at first emission; age the issue from this, not from the read. */
  openedAt?: string;
  issueState?: string;
  /** Inert correlation text. Never dereference or resolve it. */
  externalRef?: string;
  reportingStatusId?: string;
  /**
   * Seller's advertised human escalation path. Display metadata only: agents
   * MUST NOT fetch the URL, send protocol traffic to it, or treat either value
   * as a credential.
   */
  operationsContact?: { url?: string; email?: string };
  /** True when `recommended_action` is in the `contact_*` family. */
  requiresHumanContact: boolean;
}

export interface ReportingReconciliationResult {
  definitive: boolean;
  ledger: ReportingLedger;
  obligations: ObligationReconciliation[];
  /**
   * Expected periods with no matching obligation, among those that intersect
   * the horizon the seller answered for (`ledger.scope.period_start` to
   * `period_end`). An absent period wholly outside that horizon is not yet known, so
   * it is not listed here; its consumer status carries
   * `suppressed: 'outside_answered_scope'` and the result is not definitive.
   */
  missingExpectedPeriods: ExpectedReportingPeriod[];
  submittedReceipts: ReportingReceipt[];
  /** Adjustment acknowledgements submitted during this run. */
  submittedAdjustmentReceipts: ReportingAdjustmentReceipt[];
  /** Every status the buyer owes for the reconciled scope, overdue flagged. */
  consumerStatuses: ReportingConsumerStatusPlanV1[];
  /** The subset actually posted through `syncReportingStatus` this run. */
  postedConsumerStatuses: ReportingConsumerStatusPlanV1[];
  /**
   * Statuses the seller rejected item-locally, carrying the errors it returned.
   * `sync_reporting_status` is a partial-success batch, so a rejection is data
   * the caller has to see — swallowing it leaves a buyer believing it has
   * discharged a duty it has not.
   */
  failedConsumerStatuses: Array<{
    plan: ReportingConsumerStatusPlanV1;
    reportingStatusId?: string;
    errors: unknown[];
  }>;
  pendingStatusCursor?: string;
  revisionReadAfter?: string;
  revisionReadNewest?: string;
  revisionReadRotation?: ReportingRevisionReadRotationV1;
  /**
   * The seller's own count of obligations past the buyer's posting deadline
   * with no current status from this caller. Surfaced verbatim; it is a
   * visibility count over the buyer's silence and never a health input.
   * `undefined` when the read could not establish it: the client carries no
   * `syncReportingStatus` (so this seller is not running the loop), the seller
   * omitted the field, or the summary read failed.
   */
  consumerStatusPending?: number;
  /** Seller-reported issues, with escalation destination attached. */
  escalations: ReportingEscalationV1[];
  totalsByRevision: Array<{
    reportingRevisionId: string;
    rowCount: number;
    controlTotals: ReportingControlTotal[];
    coverageStatus: ReportingCoverageEvidence['status'];
    coveredPackageIds: string[];
    packageIds: string[];
  }>;
}

interface ReconcileReportingBaseOptions {
  client: ReportingReconciliationClient;
  request: Omit<GetReportingStatusRequest, 'view' | 'pagination'>;
  expectedPeriods: ExpectedReportingPeriod[];
  maxSnapshotRestarts?: number;
  maxInspectionAttempts?: number;
  inspectionRetryBaseDelayMs?: number;
  ledgerLimits?: ReportingLedgerLimits;
  pendingStatusCursor?: string;
  /** Durable partial snapshot used when a ledger walk spans consumer runs. */
  ledgerWalk?: ReportingLedgerWalkPersistenceV1;
  now?: Date;
  /**
   * The seller's advertised `operations_contact`, recorded by the buyer from
   * the capability document. Surfaced on every escalation so an SDK user can
   * page a human. Inert display metadata — never dereference it.
   */
  operationsContact?: { url?: string; email?: string };
  /**
   * Buyer-owned commercial decision for an integrity-valid post-official
   * adjustment. Without this callback, the SDK defers and sends no acceptance.
   * A rejection sends a receipt with ADJUSTMENT_POLICY_REJECTED.
   */
  evaluateAdjustment?: (input: {
    adjustment: ReportingAdjustment;
    revision: ReportingRevision;
    signal: AbortSignal;
  }) => 'accept' | 'reject' | 'defer' | Promise<'accept' | 'reject' | 'defer'>;
  /** Deadline for one policy decision. Defaults to 5 seconds. */
  adjustmentPolicyTimeoutMs?: number;
  /**
   * When the buyer reads a revision the seller lists for an expected period.
   *
   * - `'when_advertised'` (default): read it on the first reconcile whose
   *   ledger lists it, and post `received` or `content_mismatch` as soon as the
   *   read succeeds, even before the period's consumer-status deadline. A later
   *   revision for the same period is read the same way. A read that fails
   *   before the deadline posts nothing: it is retried on every reconcile, and
   *   `unreadable` is posted only once the deadline passes.
   * - `'at_deadline'`: read and post nothing for a period until its deadline
   *   passes, the behaviour before this option existed.
   *
   * The deadline is `expected_at` plus `automated_recovery_window_seconds`, the
   * time by which AdCP requires a current status — not the earliest time the
   * buyer may read. `obligation_missing` and `revision_missing` are posted only
   * at that deadline under either value.
   */
  revisionReadTiming?: ReportingRevisionReadTiming;
  /**
   * Start exact-revision reads after this revision in the ordered work set,
   * wrapping once at the end.
   */
  revisionReadAfter?: string;
  revisionReadNewest?: string;
  revisionReadRotation?: ReportingRevisionReadRotationV1;
  /** Read this revision before the rest of the ordered work set. */
  revisionReadPriority?: string;
  /** Return after attesting the priority revision so its status can be committed immediately. */
  revisionReadPriorityOnly?: boolean;
}

export interface ReportingRevisionReadPositionV1 {
  periodEnd: string;
  reportingRevisionId: string;
}

export interface ReportingRevisionReadRotationV1 {
  phase: number;
  unreadableAfter?: ReportingRevisionReadPositionV1;
  integrityAfter?: ReportingRevisionReadPositionV1;
}

/** When `reconcileReporting` reads an advertised revision. See `revisionReadTiming`. */
export type ReportingRevisionReadTiming = 'when_advertised' | 'at_deadline';

type ReportingCheckpointOptions =
  | { checkpointStore?: never; checkpointScope?: never }
  | {
      checkpointStore: ReportingCheckpointStore;
      /** Stable non-secret seller + authenticated-principal scope. */
      checkpointScope: string;
    };

type ReportingPendingConsumerStatusOptions =
  | { pendingConsumerStatusStore?: never; pendingConsumerStatusScope?: never }
  | {
      /** Durable exact-retry memory for consumer status statements. */
      pendingConsumerStatusStore: ReportingPendingConsumerStatusStore;
      /** Stable, non-secret seller + authenticated-principal identity. */
      pendingConsumerStatusScope: string;
    };

export type ReconcileReportingOptions<TCredential = unknown> = ReconcileReportingBaseOptions &
  ReportingCheckpointOptions &
  ReportingPendingConsumerStatusOptions &
  (
    | {
        /** Advanced inspection override. */
        inspect: (context: ReportingInspectionContext) => Promise<ReportingObservation>;
        resourceReader?: never;
        credentialProvider?: never;
        manifestInspectorOptions?: never;
      }
    | {
        inspect?: never;
        /** Pluggable destination reader used by the SDK-managed manifest inspector. */
        resourceReader: ReportingResourceReader<TCredential>;
        credentialProvider?: ReportingCredentialProvider<TCredential>;
        manifestInspectorOptions: Omit<ReportingManifestInspectorOptions<TCredential>, 'reader' | 'credentialProvider'>;
      }
  );

type ReportingStatusFailure = Extract<GetReportingStatusResponse, { status: 'failed' }>;

export class ReportingReconciliationError extends Error {
  declare readonly failure_kind?: ReportingStatusFailure['failure_kind'];
  declare readonly errors?: ReportingStatusFailure['errors'];
  declare readonly retryable?: true;

  constructor(
    readonly code: string,
    message: string,
    failure?: Pick<ReportingStatusFailure, 'failure_kind' | 'errors'>
  ) {
    super(message);
    this.name = 'ReportingReconciliationError';
    if (failure) {
      this.failure_kind = failure.failure_kind;
      this.errors = failure.errors;
      if (code !== REPORTING_LEDGER_CAPACITY_ERROR_CODE) this.retryable = true;
    }
  }
}

const REVISION_READ_DEFERRED_BRAND = Symbol.for('adcp.reportingRevisionReadDeferredError');

/**
 * Throw this from `client.getMediaBuyDelivery` when an exact-revision read is
 * temporarily unavailable and should be retried without consuming the shared
 * reconciliation budget for every later revision.
 */
export class ReportingRevisionReadDeferredError extends Error {
  constructor(options: { cause?: unknown } = {}) {
    super('reporting revision read deferred', options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ReportingRevisionReadDeferredError';
    Object.defineProperty(this, REVISION_READ_DEFERRED_BRAND, { value: true });
  }
}

/** Whether `error` is a {@link ReportingRevisionReadDeferredError}, from any copy of this SDK. */
export function isReportingRevisionReadDeferredError(error: unknown): error is ReportingRevisionReadDeferredError {
  return (
    !!error && typeof error === 'object' && (error as Record<symbol, unknown>)[REVISION_READ_DEFERRED_BRAND] === true
  );
}

/**
 * The `failure_code` values a consumer may claim when it rejects the content of
 * a revision it did read, as opposed to failing to read it.
 *
 * - `integrity_mismatch` — the revision contradicts what the seller itself
 *   declared for it. Use it for rows outside the revision's
 *   `coverage.covered_package_ids` or its `media_buy_ids`: `reporting-revision.json`
 *   requires rows to cover only that coverage, so the fault is the seller's.
 * - `reader_incompatible` — the content may be valid, but this consumer's reader
 *   cannot accept it. That is the buyer's limitation, not the seller's fault.
 *
 * AdCP's `content_mismatch` codes are a closed list with no code for "rows
 * outside coverage" (`coverage_short` is the opposite direction), so a
 * rejection is reported as `unreadable` with one of these codes.
 */
export type ReportingRevisionContentRejectionCodeV1 = 'integrity_mismatch' | 'reader_incompatible';

const REVISION_CONTENT_REJECTION_CODES: ReadonlySet<string> = new Set<ReportingRevisionContentRejectionCodeV1>([
  'integrity_mismatch',
  'reader_incompatible',
]);

const REVISION_CONTENT_REJECTED_BRAND = Symbol.for('adcp.reportingRevisionContentRejectedError');

/**
 * Throw this from `client.getMediaBuyDelivery` to say the consumer read the
 * revision and rejected its content, rather than failed to read it.
 *
 * `reconcileReporting` treats any other error thrown by the read as
 * `unreadable` / `transport_failed`. A consumer that validates the rows before
 * it accepts them would otherwise tell the seller "transport failed" when the
 * real problem is the content. Throwing this instead posts `unreadable` with
 * {@link failureCode}.
 *
 * Only `failureCode` goes to the seller. The wire statement has no free-text
 * field, so `reason` stays on the local plan (`ReportingConsumerStatusPlanV1.reason`),
 * bounded and stripped of control characters. The error's `message` and
 * `cause` are never read. Do not put secrets in `reason`.
 *
 * @example
 * ```ts
 * if (rowsOutsideCoverage(rows, revision.coverage)) {
 *   throw new ReportingRevisionContentRejectedError('integrity_mismatch', {
 *     reason: 'REPORTING_REVISION_SPEND_ROW_INVALID',
 *   });
 * }
 * ```
 */
export class ReportingRevisionContentRejectedError extends Error {
  readonly failureCode: ReportingRevisionContentRejectionCodeV1;
  /** Local diagnostic. Never sent to the seller. */
  readonly reason?: string;

  constructor(
    failureCode: ReportingRevisionContentRejectionCodeV1,
    options: { reason?: string; cause?: unknown } = {}
  ) {
    if (!REVISION_CONTENT_REJECTION_CODES.has(failureCode)) {
      throw new TypeError('failureCode must be integrity_mismatch or reader_incompatible');
    }
    super(
      `reporting revision content rejected: ${failureCode}`,
      options.cause !== undefined ? { cause: options.cause } : undefined
    );
    this.name = 'ReportingRevisionContentRejectedError';
    this.failureCode = failureCode;
    if (options.reason !== undefined) this.reason = options.reason;
    // A symbol brand rather than `instanceof`, so the check survives a host that
    // loads both the CommonJS and ESM builds of this SDK.
    Object.defineProperty(this, REVISION_CONTENT_REJECTED_BRAND, { value: true });
  }
}

/** Whether `error` is a {@link ReportingRevisionContentRejectedError}, from any copy of this SDK. */
export function isReportingRevisionContentRejectedError(
  error: unknown
): error is ReportingRevisionContentRejectedError {
  return (
    !!error && typeof error === 'object' && (error as Record<symbol, unknown>)[REVISION_CONTENT_REJECTED_BRAND] === true
  );
}

async function callBeforeDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  deadline: number,
  code: string,
  message: string
): Promise<T> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) throw new ReportingReconciliationError(code, message);

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ReportingReconciliationError(code, message));
    }, remainingMs);
  });
  try {
    return await Promise.race([operation(controller.signal), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function callReportingFinalization<T>(
  client: ReportingReconciliationClient,
  operation: (signal: AbortSignal) => Promise<T>,
  deadline: number,
  code: string,
  message: string,
  validate: (response: T) => void
): Promise<T> {
  return callBeforeDeadline(
    signal => {
      const submit = async (boundedSignal: AbortSignal) => {
        const response = await operation(boundedSignal);
        validate(response);
        return response;
      };
      const execution = reportingCommitExecution(client);
      return execution ? execution.finalize(signal, submit) : submit(signal);
    },
    deadline,
    code,
    message
  );
}

function canonical(value: unknown): string {
  return canonicalize(value);
}

function same(left: unknown, right: unknown): boolean {
  // Optional protocol fields legitimately arrive as `undefined`. RFC 8785
  // intentionally rejects undefined because it has no JSON representation,
  // so handle absence before canonicalizing the values that do.
  if (left === undefined || right === undefined) return left === right;
  return canonical(left) === canonical(right);
}

function sameSha256(left: string | undefined, right: string | undefined): boolean {
  return Boolean(
    left &&
    right &&
    /^[a-fA-F0-9]{64}$/.test(left) &&
    /^[a-fA-F0-9]{64}$/.test(right) &&
    left.toLowerCase() === right.toLowerCase()
  );
}

function sameCanonicalDigest(
  left: ReportingCanonicalContentDigest | undefined,
  right: ReportingCanonicalContentDigest | undefined
): boolean {
  if (!left || !right) return false;
  const leftWithUri = left as ReportingCanonicalContentDigest & { canonicalization_uri?: string };
  const rightWithUri = right as ReportingCanonicalContentDigest & { canonicalization_uri?: string };
  return (
    left.algorithm === right.algorithm &&
    sameSha256(left.value, right.value) &&
    left.canonicalization_id === right.canonicalization_id &&
    sameSha256(left.canonicalization_sha256, right.canonicalization_sha256) &&
    leftWithUri.canonicalization_uri === rightWithUri.canonicalization_uri
  );
}

function uniqueStrings(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every(item => typeof item === 'string' && item.length > 0) &&
    new Set(value).size === value.length
  );
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  return same([...left].sort(), [...right].sort());
}

export function isReportingCoverageEvidence(value: unknown): value is ReportingCoverageEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const coverage = value as ReportingCoverageEvidence;
  const allowedKeys = new Set([
    'status',
    'evaluated_at',
    'media_buy_ids',
    'fully_covered_media_buy_ids',
    'partially_covered_media_buy_ids',
    'unsupported_media_buy_ids',
    'unknown_media_buy_ids',
    'not_owed_media_buy_ids',
    'package_ids',
    'covered_package_ids',
    'unsupported_package_ids',
    'unknown_package_ids',
    'not_owed_package_ids',
    'limitations',
  ]);
  if (
    Object.keys(coverage).some(key => !allowedKeys.has(key)) ||
    !['full', 'partial', 'none', 'unknown'].includes(coverage.status) ||
    typeof coverage.evaluated_at !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(coverage.evaluated_at) ||
    !Number.isFinite(Date.parse(coverage.evaluated_at))
  ) {
    return false;
  }
  const arrays = [
    coverage.media_buy_ids,
    coverage.fully_covered_media_buy_ids,
    coverage.partially_covered_media_buy_ids,
    coverage.unsupported_media_buy_ids,
    coverage.unknown_media_buy_ids,
    ...(coverage.not_owed_media_buy_ids === undefined ? [] : [coverage.not_owed_media_buy_ids]),
    coverage.package_ids,
    coverage.covered_package_ids,
    coverage.unsupported_package_ids,
    coverage.unknown_package_ids,
    ...(coverage.not_owed_package_ids === undefined ? [] : [coverage.not_owed_package_ids]),
  ];
  if (!arrays.every(uniqueStrings) || !Array.isArray(coverage.limitations)) return false;
  const buyParts = [
    ...coverage.fully_covered_media_buy_ids,
    ...coverage.partially_covered_media_buy_ids,
    ...coverage.unsupported_media_buy_ids,
    ...coverage.unknown_media_buy_ids,
    ...(coverage.not_owed_media_buy_ids ?? []),
  ];
  const packageParts = [
    ...coverage.covered_package_ids,
    ...coverage.unsupported_package_ids,
    ...coverage.unknown_package_ids,
    ...(coverage.not_owed_package_ids ?? []),
  ];
  if (
    new Set(buyParts).size !== buyParts.length ||
    new Set(packageParts).size !== packageParts.length ||
    !sameStringSet(buyParts, coverage.media_buy_ids) ||
    !sameStringSet(packageParts, coverage.package_ids)
  ) {
    return false;
  }
  const limitationReasons = new Set([
    'offering_unsupported',
    'account_entitlement_unavailable',
    'credential_scope_insufficient',
    'provider_limitation',
    'capability_unknown',
  ]);
  for (const limitation of coverage.limitations) {
    if (
      !limitation ||
      typeof limitation !== 'object' ||
      Array.isArray(limitation) ||
      !Object.keys(limitation).every(key => ['reason', 'media_buy_id', 'package_ids'].includes(key)) ||
      !limitationReasons.has(limitation.reason) ||
      typeof limitation.media_buy_id !== 'string' ||
      !coverage.media_buy_ids.includes(limitation.media_buy_id) ||
      (limitation.package_ids !== undefined &&
        (!uniqueStrings(limitation.package_ids) ||
          limitation.package_ids.length === 0 ||
          !limitation.package_ids.every(id => coverage.package_ids.includes(id))))
    ) {
      return false;
    }
  }
  const unknown = coverage.unknown_media_buy_ids.length > 0 || coverage.unknown_package_ids.length > 0;
  const unsupported = coverage.unsupported_media_buy_ids.length > 0 || coverage.unsupported_package_ids.length > 0;
  const partial = coverage.partially_covered_media_buy_ids.length > 0;
  if (!partial && !unsupported && !unknown) return coverage.status === 'full';
  if (partial || coverage.fully_covered_media_buy_ids.length || coverage.covered_package_ids.length)
    return coverage.status === 'partial';
  return coverage.status === (unknown ? 'unknown' : 'none');
}

function revisionCoverageMatchesObligation(
  revision: ReportingCoverageEvidence,
  obligation: ReportingCoverageEvidence
): boolean {
  const notOwedBuys = revision.not_owed_media_buy_ids ?? [];
  const notOwedPackages = revision.not_owed_package_ids ?? [];
  if (
    Date.parse(revision.evaluated_at) < Date.parse(obligation.evaluated_at) ||
    !notOwedBuys.every(id => obligation.fully_covered_media_buy_ids.includes(id)) ||
    !notOwedPackages.every(id => obligation.covered_package_ids.includes(id))
  )
    return false;
  return same(revision, {
    ...obligation,
    status: revision.status,
    evaluated_at: revision.evaluated_at,
    fully_covered_media_buy_ids: obligation.fully_covered_media_buy_ids.filter(id => !notOwedBuys.includes(id)),
    covered_package_ids: obligation.covered_package_ids.filter(id => !notOwedPackages.includes(id)),
    ...(revision.not_owed_media_buy_ids === undefined ? {} : { not_owed_media_buy_ids: notOwedBuys }),
    ...(revision.not_owed_package_ids === undefined ? {} : { not_owed_package_ids: notOwedPackages }),
  });
}

function coverageMatchesExpected(
  coverage: unknown,
  expected: ExpectedReportingCoverage | ExpectedReportingBuyCoverage,
  packageCoverage?: 'seller_frozen'
): boolean {
  if (packageCoverage === 'seller_frozen') {
    if (!coverage || typeof coverage !== 'object' || Array.isArray(coverage)) return false;
    const buyCoverage = coverage as Partial<ReportingCoverageEvidence>;
    if (
      !uniqueStrings(buyCoverage.media_buy_ids) ||
      !uniqueStrings(buyCoverage.fully_covered_media_buy_ids) ||
      !uniqueStrings(buyCoverage.partially_covered_media_buy_ids) ||
      !uniqueStrings(buyCoverage.unsupported_media_buy_ids) ||
      !uniqueStrings(buyCoverage.unknown_media_buy_ids)
    ) {
      return false;
    }
    return (
      buyCoverage.status === expected.status &&
      sameStringSet(buyCoverage.media_buy_ids, expected.media_buy_ids) &&
      sameStringSet(buyCoverage.fully_covered_media_buy_ids, expected.fully_covered_media_buy_ids) &&
      sameStringSet(buyCoverage.partially_covered_media_buy_ids, expected.partially_covered_media_buy_ids) &&
      sameStringSet(buyCoverage.unsupported_media_buy_ids, expected.unsupported_media_buy_ids) &&
      sameStringSet(buyCoverage.unknown_media_buy_ids, expected.unknown_media_buy_ids)
    );
  }
  if (!isReportingCoverageEvidence(coverage)) return false;
  const comparable = {
    status: coverage.status,
    media_buy_ids: coverage.media_buy_ids,
    fully_covered_media_buy_ids: coverage.fully_covered_media_buy_ids,
    partially_covered_media_buy_ids: coverage.partially_covered_media_buy_ids,
    unsupported_media_buy_ids: coverage.unsupported_media_buy_ids,
    unknown_media_buy_ids: coverage.unknown_media_buy_ids,
    package_ids: coverage.package_ids,
    covered_package_ids: coverage.covered_package_ids,
    unsupported_package_ids: coverage.unsupported_package_ids,
    unknown_package_ids: coverage.unknown_package_ids,
  };
  return same(comparable, expected);
}

function scopeMatchesRequest(
  scope: ReportingLedger['scope'],
  request: Omit<GetReportingStatusRequest, 'view' | 'pagination'>
): boolean {
  if (
    request.period &&
    (!sameInstant(scope.period_start, request.period.start) || !sameInstant(scope.period_end, request.period.end))
  ) {
    return false;
  }
  if (request.media_buy_ids) {
    if (scope.all_accessible_media_buys || !sameStringSet(scope.media_buy_ids ?? [], request.media_buy_ids))
      return false;
  } else if (!scope.all_accessible_media_buys) {
    return false;
  }
  if (request.delivery_config_ids) {
    const resolved = [...new Set(scope.delivery_config_generations.map(item => item.delivery_config_id))];
    if (!sameStringSet(resolved, request.delivery_config_ids)) return false;
  }
  if (request.feed_purposes && !sameStringSet(scope.feed_purposes, request.feed_purposes)) return false;
  if (request.finality && !sameStringSet(scope.finality, request.finality)) return false;
  return true;
}

/**
 * Whether the seller's answer speaks for `expected` at all.
 *
 * `scope.period_start`/`period_end` echo the half-open horizon the seller
 * evaluated, and a seller lists every obligation whose period intersects it
 * (the selection rule of both SDK ledgers). An absent obligation is therefore
 * evidence of a missing one only for a period that intersects the horizon; a
 * period wholly outside it was never asked about, so it is not yet known
 * rather than missing.
 */
function scopeAnswersExpectedPeriod(scope: ReportingLedger['scope'], expected: ExpectedReportingPeriod): boolean {
  const scopeStart = Date.parse(scope.period_start);
  const scopeEnd = Date.parse(scope.period_end);
  const start = Date.parse(expected.periodStart);
  const end = Date.parse(expected.periodEnd);
  return (
    Number.isFinite(scopeStart) &&
    Number.isFinite(scopeEnd) &&
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    end > scopeStart &&
    start < scopeEnd
  );
}

function normalizedTotals(totals: ReportingControlTotal[]): ReportingControlTotal[] {
  return [...totals].sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * The current revision and verified materialization of one obligation, from the seller's own ledger,
 * with the selection's reasons when it cannot be used. No buyer expectation is pinned, so the
 * `EXPECTED_*` reasons, which compare against one, are dropped. The buyer receipts policy uses it.
 *
 * @internal
 */
export function selectReportingReceiptCandidate(
  obligation: ManagedReportingObligation,
  ledger: ReportingLedger
): { revision?: ManagedReportingRevision; materialization?: ReportingMaterialization; reasons: string[] } {
  const selected = selectCurrent(obligation, ledger);
  return { ...selected, reasons: selected.reasons.filter(reason => !reason.startsWith('EXPECTED_')) };
}

function receiptMatches(
  receipt: ReportingReceipt,
  revision: ManagedReportingRevision,
  materialization: ReportingMaterialization
): boolean {
  if (
    !isReportingReceiptEvidence(receipt) ||
    receipt.status !== 'accepted' ||
    !materialization.verification ||
    !isReportingVerificationEvidence(materialization.verification) ||
    !isReportingControlTotals(revision.control_totals)
  ) {
    return false;
  }
  if (receipt.reporting_obligation_id !== materialization.reporting_obligation_id) return false;
  if (receipt.reporting_revision_id !== revision.reporting_revision_id) return false;
  if (receipt.reporting_materialization_id !== materialization.reporting_materialization_id) return false;
  if (receipt.verification_profile !== materialization.verification.verification_profile) return false;
  if (receipt.observed_row_count !== revision.row_count) return false;
  if (!same(normalizedTotals(receipt.observed_control_totals), normalizedTotals(revision.control_totals))) return false;

  if (receipt.verification_profile === 'canonical_digest') {
    return Boolean(
      revision.canonical_content_digest &&
      receipt.observed_canonical_content_digest &&
      sameCanonicalDigest(receipt.observed_canonical_content_digest, revision.canonical_content_digest)
    );
  }
  if (receipt.verification_profile === 'manifest_checksums') {
    return Boolean(
      materialization.resource?.manifest_sha256 &&
      sameSha256(receipt.observed_manifest_sha256, materialization.resource.manifest_sha256)
    );
  }
  return Boolean(
    materialization.resource?.native_version_ref &&
    receipt.observed_native_version_ref === materialization.resource.native_version_ref
  );
}

function adjustmentDigest(adjustment: ReportingAdjustment): string {
  const { canonical_adjustment_sha256: _declaredDigest, ...unsigned } = adjustment;
  return createHash('sha256').update(canonicalize(unsigned)).digest('hex');
}

function adjustmentReceiptMatches(
  receipt: ReportingAdjustmentReceipt,
  adjustment: ReportingAdjustment,
  revision: ReportingRevision | undefined
): boolean {
  return (
    revision !== undefined &&
    adjustmentValidationCodes(adjustment, revision).length === 0 &&
    receipt.status === 'accepted' &&
    receipt.reporting_adjustment_id === adjustment.reporting_adjustment_id &&
    receipt.adjusts_reporting_revision_id === adjustment.adjusts_reporting_revision_id &&
    sameSha256(receipt.observed_adjustment_sha256, adjustment.canonical_adjustment_sha256) &&
    sameSha256(receipt.observed_adjustment_sha256, adjustmentDigest(adjustment))
  );
}

function adjustmentValidationCodes(adjustment: ReportingAdjustment, revision: ReportingRevision): string[] {
  const rejectionCodes: string[] = [];
  const observedDigest = adjustmentDigest(adjustment);
  if (!adjustment.canonical_adjustment_sha256) {
    rejectionCodes.push('CANONICAL_ADJUSTMENT_DIGEST_MISSING');
  } else if (!sameSha256(observedDigest, adjustment.canonical_adjustment_sha256)) {
    rejectionCodes.push('CANONICAL_ADJUSTMENT_DIGEST_MISMATCH');
  }

  if (
    !isReportingControlTotals(adjustment.control_total_deltas) ||
    !isReportingControlTotals(revision.control_totals)
  ) {
    rejectionCodes.push('CONTROL_TOTAL_DELTA_MISMATCH');
  } else {
    const revisionTotals = new Map(revision.control_totals.map(total => [total.name, total]));
    for (const delta of adjustment.control_total_deltas) {
      const expected = revisionTotals.get(delta.name);
      if (!expected || expected.value_type !== delta.value_type || expected.unit !== delta.unit) {
        rejectionCodes.push('CONTROL_TOTAL_DELTA_MISMATCH');
        break;
      }
    }
  }

  const periodStart = Date.parse(adjustment.accounting_period.start);
  const periodEnd = Date.parse(adjustment.accounting_period.end);
  const correctionObservedAt = Date.parse(adjustment.correction_observed_at);
  const createdAt = Date.parse(adjustment.created_at);
  const finalizedAt = Date.parse(revision.finalized_at ?? '');
  if (
    !Number.isFinite(periodStart) ||
    !Number.isFinite(periodEnd) ||
    periodEnd <= periodStart ||
    !Number.isFinite(correctionObservedAt) ||
    !Number.isFinite(createdAt) ||
    !Number.isFinite(finalizedAt) ||
    correctionObservedAt < finalizedAt ||
    correctionObservedAt > createdAt
  ) {
    rejectionCodes.push('ADJUSTMENT_TIME_INVALID');
  }
  return [...new Set(rejectionCodes)];
}

function addImmutable<T>(map: Map<string, T>, id: string, value: T, kind: string): void {
  const previous = map.get(id);
  if (previous && !same(previous, value)) {
    throw new ReportingReconciliationError(
      'IMMUTABLE_RECORD_CHANGED',
      `${kind} ${id} changed within one ledger snapshot`
    );
  }
  map.set(id, value);
}

function ledgerWalkRequestSha256(request: Omit<GetReportingStatusRequest, 'view' | 'pagination'>): string {
  return createHash('sha256').update(canonicalize(request)).digest('hex');
}

export function isCursorSnapshotMismatch(response: unknown): boolean {
  if (!response || typeof response !== 'object') return false;
  const { status, errors, adcp_error } = response as { status?: unknown; errors?: unknown; adcp_error?: unknown };
  if (status !== undefined && status !== 'failed') return false;
  return [adcp_error, ...(Array.isArray(errors) ? errors : [])].some(
    error => (error as { code?: unknown } | null | undefined)?.code === 'CURSOR_SNAPSHOT_MISMATCH'
  );
}

function isSnapshotLookupUnavailable(response: GetReportingStatusResponse): boolean {
  return (
    response.status === 'failed' &&
    'failure_kind' in response &&
    response.failure_kind === 'lookup_unavailable' &&
    Array.isArray(response.errors) &&
    response.errors.some(error => error && typeof error === 'object' && error.code === 'NOT_FOUND')
  );
}

const LEDGER_WALK_CHECKPOINT_PAGE_INTERVAL = 64;
const LEDGER_LOAD_DEADLINE_MESSAGE = 'get_reporting_status exceeded the reporting ledger load deadline';

function isRetryableStatusReadTimeout(error: unknown): boolean {
  if (error instanceof ReportingReconciliationError) {
    return error.code === 'LEDGER_LIMIT_EXCEEDED' && error.message === LEDGER_LOAD_DEADLINE_MESSAGE;
  }
  if (!error || typeof error !== 'object' || !isAbortOrTimeoutError(error)) return false;
  if ('name' in error && error.name === 'AbortError') return false;
  return !('retryable' in error && error.retryable === false);
}

export async function loadReportingLedger(
  client: ReportingReconciliationClient,
  request: Omit<GetReportingStatusRequest, 'view' | 'pagination'>,
  maxSnapshotRestarts = 2,
  limits: ReportingLedgerLimits = {},
  walk?: ReportingLedgerWalkPersistenceV1
): Promise<ReportingLedger> {
  // Share discovery across pages and snapshot restarts, even when a caller groups multiple accounts in one scope.
  return withMCPConnectionScope(() => walkReportingLedger(client, request, maxSnapshotRestarts, limits, walk), {
    isolate: true,
    preserveOnInterruption: true,
  });
}

export async function loadReportingLedgerVerificationScope(
  client: ReportingReconciliationClient,
  request: Omit<GetReportingStatusRequest, 'view' | 'pagination'>,
  previous: Pick<ReportingLedger, 'accountId' | 'ledgerSnapshotId' | 'ledgerAsOf'>,
  scope: { deliveryConfigId: string; period: { start: string; end: string } },
  limits: ReportingLedgerLimits
): Promise<ReportingLedger> {
  const ledger = await loadReportingLedger(
    client,
    {
      ...request,
      delivery_config_ids: [scope.deliveryConfigId],
      period: scope.period,
      changes_after: undefined,
    },
    0,
    limits
  );
  if (
    ledger.accountId !== previous.accountId ||
    ledger.ledgerSnapshotId === previous.ledgerSnapshotId ||
    compareReportingInstants(ledger.ledgerAsOf, previous.ledgerAsOf) <= 0
  ) {
    throw new ReportingReconciliationError('SNAPSHOT_CHANGED', 'verification requires a fresh scoped ledger snapshot');
  }
  return ledger;
}

async function walkReportingLedger(
  client: ReportingReconciliationClient,
  request: Omit<GetReportingStatusRequest, 'view' | 'pagination'>,
  maxSnapshotRestarts: number,
  limits: ReportingLedgerLimits,
  walk?: ReportingLedgerWalkPersistenceV1
): Promise<ReportingLedger> {
  if (!Number.isSafeInteger(maxSnapshotRestarts) || maxSnapshotRestarts < 0 || maxSnapshotRestarts > 10) {
    throw new ReportingReconciliationError(
      'INVALID_LEDGER_LIMITS',
      'maxSnapshotRestarts must be an integer from 0 through 10'
    );
  }
  const requestedAccountId = (request.account as { account_id?: unknown }).account_id;
  const maxPages = limits.maxPages ?? 1_000;
  const maxRecords = limits.maxRecords ?? 100_000;
  const maxLoadMs = limits.maxLoadMs ?? 60_000;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 10_000) {
    throw new ReportingReconciliationError('INVALID_LEDGER_LIMITS', 'maxPages must be an integer from 1 through 10000');
  }
  if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 1_000_000) {
    throw new ReportingReconciliationError(
      'INVALID_LEDGER_LIMITS',
      'maxRecords must be an integer from 1 through 1000000'
    );
  }
  if (!Number.isSafeInteger(maxLoadMs) || maxLoadMs < 1 || maxLoadMs > 3_600_000) {
    throw new ReportingReconciliationError(
      'INVALID_LEDGER_LIMITS',
      'maxLoadMs must be an integer from 1 through 3600000'
    );
  }
  const requestSha256 = ledgerWalkRequestSha256(request);
  let resumed = walk?.checkpoint;
  let persistedWalk = resumed !== undefined;
  if (resumed && resumed.requestSha256 !== requestSha256) {
    await walk?.save(undefined);
    resumed = undefined;
    persistedWalk = false;
  }
  const deadline = Math.min(Date.now() + maxLoadMs, reportingCommitExecution(client)?.origin.readDeadline ?? Infinity);
  for (let restart = 0; restart <= maxSnapshotRestarts; restart += 1) {
    try {
      const obligations = new Map<string, ManagedReportingObligation>();
      const revisions = new Map<string, ManagedReportingRevision>();
      const materializations = new Map<string, ReportingMaterialization>();
      const receipts = new Map<string, ReportingReceipt>();
      const adjustments = new Map<string, ReportingAdjustment>();
      const adjustmentReceipts = new Map<string, ReportingAdjustmentReceipt>();
      const consumerStatuses = new Map<string, ReportingConsumerStatus>();
      const checkpoint = restart === 0 ? resumed : undefined;
      const checkpointPageCount = checkpoint?.pageCount ?? 0;
      for (const item of checkpoint?.obligations ?? [])
        addImmutable(obligations, item.reporting_obligation_id, item, 'obligation');
      for (const item of checkpoint?.revisions ?? [])
        addImmutable(revisions, item.reporting_revision_id, item, 'revision');
      for (const item of checkpoint?.materializations ?? [])
        addImmutable(materializations, item.reporting_materialization_id, item, 'materialization');
      for (const item of checkpoint?.receipts ?? []) addImmutable(receipts, item.reporting_receipt_id, item, 'receipt');
      for (const item of checkpoint?.adjustments ?? [])
        addImmutable(adjustments, item.reporting_adjustment_id, item, 'adjustment');
      for (const item of checkpoint?.adjustmentReceipts ?? [])
        addImmutable(adjustmentReceipts, item.reporting_receipt_id, item, 'adjustment receipt');
      for (const item of checkpoint?.consumerStatuses ?? [])
        addImmutable(consumerStatuses, item.reporting_status_id, item, 'consumer status');
      const seenCursors = new Set(checkpoint?.seenCursors ?? []);
      let cursor: string | undefined = checkpoint?.cursor;
      let snapshotId: string | undefined = checkpoint?.ledgerSnapshotId;
      let ledgerAsOf: string | undefined = checkpoint?.ledgerAsOf;
      let changesCheckpoint: string | undefined = checkpoint?.changesCheckpoint;
      let checkpointPresence: boolean | undefined = checkpoint?.changesCheckpointPresent;
      let accountId: string | undefined = checkpoint?.accountId;
      let scope: NonNullable<GetReportingStatusResponse['scope']> | undefined = checkpoint?.scope;
      let totalCount: number | undefined = checkpoint?.totalCount;
      let totalCountPresence: boolean | undefined = checkpoint?.totalCountPresent;
      let pageCount = checkpointPageCount;
      let retryPage = checkpoint;
      let pendingPage: (() => ReportingLedgerWalkCheckpointV1) | undefined;

      do {
        if (pageCount >= maxPages) {
          throw new ReportingReconciliationError('LEDGER_LIMIT_EXCEEDED', 'reporting ledger exceeded load limits');
        }
        const response = await callBeforeDeadline(
          signal =>
            client.getReportingStatus(
              {
                ...request,
                view: 'periods',
                pagination: { max_results: reportingMaxPageSize(), ...(cursor ? { cursor } : {}) },
              },
              { signal }
            ),
          deadline,
          'LEDGER_LIMIT_EXCEEDED',
          LEDGER_LOAD_DEADLINE_MESSAGE
        ).catch(async error => {
          // The maps still contain exactly the validated prefix. The request
          // that exhausted the budget must be retried with the same cursor.
          if (pendingPage && isRetryableStatusReadTimeout(error)) {
            await walk?.save(pendingPage());
          }
          throw error;
        });
        if (cursor && (isCursorSnapshotMismatch(response) || isSnapshotLookupUnavailable(response))) {
          throw new ReportingReconciliationError('SNAPSHOT_CHANGED', 'seller rejected the saved snapshot cursor');
        }
        if (response.status !== 'completed' || response.view !== 'periods') {
          throw new ReportingReconciliationError(
            response.status === 'failed' &&
              'errors' in response &&
              response.errors?.some(error => error.code === REPORTING_LEDGER_CAPACITY_ERROR_CODE)
              ? REPORTING_LEDGER_CAPACITY_ERROR_CODE
              : 'STATUS_READ_FAILED',
            'get_reporting_status did not return a completed periods view',
            response.status === 'failed' && 'failure_kind' in response && 'errors' in response
              ? { failure_kind: response.failure_kind, errors: response.errors }
              : undefined
          );
        }
        if (!response.ledger_snapshot_id || !response.ledger_as_of || !response.account_id || !response.scope) {
          throw new ReportingReconciliationError(
            'INCOMPLETE_LEDGER_PAGE',
            'get_reporting_status omitted required ledger metadata'
          );
        }
        const pagination = response.pagination ?? { has_more: false };
        if (typeof requestedAccountId === 'string' && response.account_id !== requestedAccountId) {
          throw new ReportingReconciliationError(
            'ACCOUNT_SCOPE_MISMATCH',
            'get_reporting_status returned a ledger for a different requested account'
          );
        }
        if (!scopeMatchesRequest(response.scope, request)) {
          throw new ReportingReconciliationError(
            'REQUEST_SCOPE_MISMATCH',
            'get_reporting_status returned a denominator that does not match the requested scope'
          );
        }
        if (
          pagination.total_count !== undefined &&
          (typeof pagination.total_count !== 'number' ||
            !Number.isSafeInteger(pagination.total_count) ||
            pagination.total_count < 0)
        ) {
          throw new ReportingReconciliationError(
            'INCOMPLETE_LEDGER_PAGE',
            'get_reporting_status returned an invalid total_count'
          );
        }
        if (snapshotId && snapshotId !== response.ledger_snapshot_id) {
          throw new ReportingReconciliationError('SNAPSHOT_CHANGED', 'ledger snapshot changed during pagination');
        }
        if (ledgerAsOf && ledgerAsOf !== response.ledger_as_of) {
          throw new ReportingReconciliationError(
            'SNAPSHOT_CHANGED',
            'ledger observation boundary changed during pagination'
          );
        }
        const pageHasCheckpoint = typeof response.changes_checkpoint === 'string';
        const pageHasTotalCount = pagination.total_count !== undefined;
        if (checkpointPresence !== undefined && checkpointPresence !== pageHasCheckpoint) {
          throw new ReportingReconciliationError(
            'SNAPSHOT_CHANGED',
            'reporting changes checkpoint presence changed during pagination'
          );
        }
        if (changesCheckpoint && changesCheckpoint !== response.changes_checkpoint) {
          throw new ReportingReconciliationError(
            'SNAPSHOT_CHANGED',
            'reporting changes checkpoint changed during pagination'
          );
        }
        if (totalCountPresence !== undefined && totalCountPresence !== pageHasTotalCount) {
          throw new ReportingReconciliationError(
            'SNAPSHOT_CHANGED',
            'reporting total_count presence changed during pagination'
          );
        }
        if (accountId && accountId !== response.account_id) {
          throw new ReportingReconciliationError('SNAPSHOT_CHANGED', 'account changed during pagination');
        }
        if (scope && !same(scope, response.scope)) {
          throw new ReportingReconciliationError('SNAPSHOT_CHANGED', 'reporting denominator changed during pagination');
        }
        if (totalCount !== undefined && pagination.total_count !== undefined && pagination.total_count !== totalCount) {
          throw new ReportingReconciliationError('SNAPSHOT_CHANGED', 'ledger total changed during pagination');
        }

        snapshotId = response.ledger_snapshot_id;
        ledgerAsOf = response.ledger_as_of;
        checkpointPresence = pageHasCheckpoint;
        totalCountPresence = pageHasTotalCount;
        changesCheckpoint = response.changes_checkpoint;
        accountId = response.account_id;
        scope = response.scope;
        if (pagination.total_count !== undefined) totalCount = pagination.total_count;
        if (totalCount !== undefined && totalCount > maxRecords) {
          throw new ReportingReconciliationError('LEDGER_LIMIT_EXCEEDED', 'reporting ledger exceeds record limit');
        }
        if (!pagination.has_more && walk?.validated && pendingPage) retryPage = pendingPage();
        for (const item of response.periods ?? [])
          addImmutable(obligations, item.reporting_obligation_id, item, 'obligation');
        for (const item of response.revisions ?? [])
          addImmutable(revisions, item.reporting_revision_id, item as ManagedReportingRevision, 'revision');
        for (const item of response.materializations ?? [])
          addImmutable(materializations, item.reporting_materialization_id, item, 'materialization');
        for (const item of response.receipts ?? []) addImmutable(receipts, item.reporting_receipt_id, item, 'receipt');
        for (const item of response.adjustments ?? [])
          addImmutable(adjustments, item.reporting_adjustment_id, item, 'adjustment');
        for (const item of response.adjustment_receipts ?? [])
          addImmutable(adjustmentReceipts, item.reporting_receipt_id, item, 'adjustment receipt');
        for (const item of response.consumer_statuses ?? [])
          addImmutable(consumerStatuses, item.reporting_status_id, item, 'consumer status');
        if (
          obligations.size +
            revisions.size +
            materializations.size +
            receipts.size +
            adjustments.size +
            adjustmentReceipts.size +
            consumerStatuses.size >
          maxRecords
        ) {
          throw new ReportingReconciliationError('LEDGER_LIMIT_EXCEEDED', 'reporting ledger exceeds record limit');
        }

        pageCount += 1;
        if (pagination.has_more) {
          if (!pagination.cursor || seenCursors.has(pagination.cursor)) {
            throw new ReportingReconciliationError('CURSOR_LOOP', 'ledger pagination did not advance');
          }
          seenCursors.add(pagination.cursor);
          cursor = pagination.cursor;
          // The checkpoint contains every deduplicated record needed to finish
          // this snapshot. Saving every growing page would make persistence
          // quadratic. Materialize the arrays only at the first page of a run,
          // at fixed intervals for crash recovery, or when the next read times out.
          if (walk) {
            const page = {
              requestSha256,
              request,
              cursor,
              ledgerSnapshotId: snapshotId,
              ledgerAsOf,
              ...(changesCheckpoint ? { changesCheckpoint } : {}),
              changesCheckpointPresent: checkpointPresence,
              accountId,
              scope,
              ...(totalCount !== undefined ? { totalCount } : {}),
              totalCountPresent: totalCountPresence,
              pageCount,
            };
            pendingPage = () => ({
              ...page,
              seenCursors: [...seenCursors],
              obligations: [...obligations.values()],
              revisions: [...revisions.values()],
              materializations: [...materializations.values()],
              receipts: [...receipts.values()],
              adjustments: [...adjustments.values()],
              adjustmentReceipts: [...adjustmentReceipts.values()],
              consumerStatuses: [...consumerStatuses.values()],
            });
            if (pageCount === checkpointPageCount + 1 || pageCount % LEDGER_WALK_CHECKPOINT_PAGE_INTERVAL === 0) {
              retryPage = pendingPage();
              await walk.save(retryPage);
              pendingPage = undefined;
              persistedWalk = true;
            }
          }
        } else {
          cursor = undefined;
        }
      } while (cursor);

      // `total_count` is an advisory pagination denominator. Protocol sellers
      // differ on whether contextual evidence repeated beside a page item
      // (consumer statuses, materializations, and receipts) participates in
      // that count. Bound both the declared value and the independently
      // deduplicated records above, but do not reject a complete graph merely
      // because those two legitimate denominators differ.
      if (!snapshotId || !ledgerAsOf || !accountId || !scope) {
        throw new ReportingReconciliationError('EMPTY_LEDGER_RESPONSE', 'get_reporting_status returned no ledger page');
      }
      assertReportingLedgerGraph(
        accountId,
        obligations,
        revisions,
        materializations,
        receipts,
        adjustments,
        adjustmentReceipts
      );
      if (retryPage && walk?.validated) await walk.validated(retryPage);
      else if (persistedWalk) await walk?.save(undefined);
      return {
        ledgerSnapshotId: snapshotId,
        ledgerAsOf,
        ...(changesCheckpoint ? { changesCheckpoint } : {}),
        accountId,
        scope,
        consumerStatuses: [...consumerStatuses.values()],
        obligations: [...obligations.values()],
        revisions: [...revisions.values()],
        materializations: [...materializations.values()],
        receipts: [...receipts.values()],
        adjustments: [...adjustments.values()],
        adjustmentReceipts: [...adjustmentReceipts.values()],
      };
    } catch (error) {
      if (!(error instanceof ReportingReconciliationError) || error.code !== 'SNAPSHOT_CHANGED') {
        throw error;
      }
      if (persistedWalk) await walk?.save(undefined);
      resumed = undefined;
      persistedWalk = false;
      if (restart === maxSnapshotRestarts) throw error;
    }
  }
  throw new ReportingReconciliationError('SNAPSHOT_CHANGED', 'ledger never stabilized');
}

function assertReportingLedgerGraph(
  accountId: string,
  obligations: Map<string, ManagedReportingObligation>,
  revisions: Map<string, ManagedReportingRevision>,
  materializations: Map<string, ReportingMaterialization>,
  receipts: Map<string, ReportingReceipt>,
  adjustments: Map<string, ReportingAdjustment>,
  adjustmentReceipts: Map<string, ReportingAdjustmentReceipt>
): void {
  const fail = (): never => {
    throw new ReportingReconciliationError(
      'LEDGER_GRAPH_INTEGRITY_FAILED',
      'reporting ledger contains an out-of-scope or unjoined record'
    );
  };
  for (const obligation of obligations.values()) {
    if (obligation.account_id !== accountId) fail();
  }
  const referencedRevisions = new Set<string>();
  for (const materialization of materializations.values()) {
    const obligation = obligations.get(materialization.reporting_obligation_id);
    const revision = revisions.get(materialization.reporting_revision_id);
    if (
      !obligation ||
      !revision ||
      revision.account_id !== accountId ||
      materialization.delivery_config_id !== obligation.delivery_config_id ||
      materialization.delivery_config_version !== obligation.delivery_config_version ||
      materialization.destination_ref !== obligation.destination_ref ||
      materialization.feed_purpose !== obligation.feed_purpose ||
      ((materialization.status === 'available' || materialization.status === 'delivered') &&
        !isReportingVerificationEvidence(materialization.verification))
    ) {
      fail();
    }
    referencedRevisions.add(materialization.reporting_revision_id);
  }
  const obligationScopes = new Set<string>();
  for (const obligation of obligations.values()) {
    if (Array.isArray(obligation.media_buy_ids)) {
      obligationScopes.add(reportingRevisionScopeKey(obligation));
    }
  }
  for (const revision of revisions.values()) {
    const referenced = referencedRevisions.has(revision.reporting_revision_id);
    // Revisions identify a logical slice, independently of its destinations.
    // A managed obligation can own a revision before its artifact is ready,
    // including an official close whose retained snapshot has been delivered.
    const scoped = Array.isArray(revision.media_buy_ids) && obligationScopes.has(reportingRevisionScopeKey(revision));
    if (
      revision.account_id !== accountId ||
      (!referenced && !scoped) ||
      !isReportingControlTotals(revision.control_totals)
    ) {
      fail();
    }
  }
  for (const receipt of receipts.values()) {
    const obligation = obligations.get(receipt.reporting_obligation_id);
    const revision = revisions.get(receipt.reporting_revision_id);
    const materialization = materializations.get(receipt.reporting_materialization_id);
    if (
      !isReportingReceiptEvidence(receipt) ||
      !obligation ||
      !revision ||
      !materialization ||
      materialization.reporting_obligation_id !== obligation.reporting_obligation_id ||
      materialization.reporting_revision_id !== revision.reporting_revision_id
    ) {
      fail();
    }
  }
  for (const adjustment of adjustments.values()) {
    const revision = revisions.get(adjustment.adjusts_reporting_revision_id);
    if (!revision || revision.finality !== 'official') fail();
  }
  for (const receipt of adjustmentReceipts.values()) {
    const adjustment = adjustments.get(receipt.reporting_adjustment_id);
    if (!adjustment || adjustment.adjusts_reporting_revision_id !== receipt.adjusts_reporting_revision_id) fail();
    if (receipt.supersedes_reporting_receipt_id) {
      const predecessor = adjustmentReceipts.get(receipt.supersedes_reporting_receipt_id);
      if (
        !predecessor ||
        predecessor.reporting_adjustment_id !== receipt.reporting_adjustment_id ||
        predecessor.status !== 'rejected'
      ) {
        fail();
      }
    }
  }
  const histories = indexAdjustmentReceipts(adjustmentReceipts.values());
  for (const adjustment of adjustments.values()) {
    const history = histories.get(adjustment.reporting_adjustment_id) ?? [];
    const superseded = new Set(
      history.map(receipt => receipt.supersedes_reporting_receipt_id).filter((id): id is string => Boolean(id))
    );
    if (history.filter(receipt => !superseded.has(receipt.reporting_receipt_id)).length > 1) fail();
  }
  // Each receipt has at most one predecessor. Walk the whole forest once,
  // rather than re-walking an increasingly long chain from every receipt.
  const visitState = new Map<string, 'visiting' | 'done'>();
  for (const receipt of adjustmentReceipts.values()) {
    if (visitState.get(receipt.reporting_receipt_id) === 'done') continue;
    const path: string[] = [];
    let cursor: ReportingAdjustmentReceipt | undefined = receipt;
    while (cursor) {
      const state = visitState.get(cursor.reporting_receipt_id);
      if (state === 'visiting') fail();
      if (state === 'done') break;
      visitState.set(cursor.reporting_receipt_id, 'visiting');
      path.push(cursor.reporting_receipt_id);
      cursor = cursor.supersedes_reporting_receipt_id
        ? adjustmentReceipts.get(cursor.supersedes_reporting_receipt_id)
        : undefined;
    }
    for (const receiptId of path) visitState.set(receiptId, 'done');
  }
}

function indexAdjustmentReceipts(
  receipts: Iterable<ReportingAdjustmentReceipt>
): Map<string, ReportingAdjustmentReceipt[]> {
  const histories = new Map<string, ReportingAdjustmentReceipt[]>();
  for (const receipt of receipts) {
    const history = histories.get(receipt.reporting_adjustment_id);
    if (history) history.push(receipt);
    else histories.set(receipt.reporting_adjustment_id, [receipt]);
  }
  return histories;
}

function currentAdjustmentReceipt(
  adjustment: ReportingAdjustment,
  histories: ReadonlyMap<string, readonly ReportingAdjustmentReceipt[]>
): ReportingAdjustmentReceipt | undefined {
  const history = histories.get(adjustment.reporting_adjustment_id) ?? [];
  const superseded = new Set(
    history.map(receipt => receipt.supersedes_reporting_receipt_id).filter((id): id is string => Boolean(id))
  );
  return history.find(receipt => !superseded.has(receipt.reporting_receipt_id));
}

/** The logical-slice identity shared by revisions and obligations. */
type ReportingSliceFields = Pick<
  ManagedReportingRevision & ManagedReportingObligation,
  'account_id' | 'report_definition_id' | 'reporting_profile'
> & { media_buy_ids: unknown; period: unknown };

function sameReportingPeriod(left: unknown, right: unknown): boolean {
  if (!isReportingPeriodShape(left) || !isReportingPeriodShape(right)) return false;
  if (!sameInstant(left.start, right.start) || !sameInstant(left.end, right.end)) return false;
  const leftDimensions: Record<string, unknown> = { ...left };
  const rightDimensions: Record<string, unknown> = { ...right };
  delete leftDimensions.start;
  delete leftDimensions.end;
  delete rightDimensions.start;
  delete rightDimensions.end;
  return same(leftDimensions, rightDimensions);
}

function reportingSliceIdentityKey(value: ReportingSliceFields): string | undefined {
  if (!Array.isArray(value.media_buy_ids) || !isReportingPeriodShape(value.period)) return undefined;
  const start = instantIdentityKey(value.period.start);
  const end = instantIdentityKey(value.period.end);
  if (start === undefined || end === undefined) return undefined;
  const periodDimensions: Record<string, unknown> = { ...value.period };
  delete periodDimensions.start;
  delete periodDimensions.end;
  return canonical({
    account_id: value.account_id,
    report_definition_id: value.report_definition_id,
    reporting_profile: value.reporting_profile,
    media_buy_ids: [...value.media_buy_ids].sort(),
    period: { start, end, dimensions: periodDimensions },
  });
}

interface ReportingSelectionIndex {
  materializationsByObligation: ReadonlyMap<string, readonly ReportingMaterialization[]>;
  receiptsByObligation: ReadonlyMap<string, readonly ReportingReceipt[]>;
  revisionsById: ReadonlyMap<string, ManagedReportingRevision>;
  revisionsBySlice: ReadonlyMap<string, readonly ManagedReportingRevision[]>;
  revisionPositions: ReadonlyMap<string, number>;
  obligationSliceKeys: ReadonlyMap<ManagedReportingObligation, string>;
  finalitiesBySlice: ReadonlyMap<string, ReadonlySet<ManagedReportingObligation['required_finality']>>;
}

function indexReportingSelection(ledger: ReportingLedger): ReportingSelectionIndex {
  const receiptsByObligation = new Map<string, ReportingReceipt[]>();
  for (const receipt of ledger.receipts) {
    const receipts = receiptsByObligation.get(receipt.reporting_obligation_id);
    if (receipts) receipts.push(receipt);
    else receiptsByObligation.set(receipt.reporting_obligation_id, [receipt]);
  }
  const revisionsById = new Map<string, ManagedReportingRevision>();
  const revisionsBySlice = new Map<string, ManagedReportingRevision[]>();
  const revisionPositions = new Map<string, number>();
  for (const [position, revision] of ledger.revisions.entries()) {
    revisionsById.set(revision.reporting_revision_id, revision);
    revisionPositions.set(revision.reporting_revision_id, position);
    const sliceKey = reportingSliceIdentityKey(revision);
    if (sliceKey === undefined) continue;
    const revisions = revisionsBySlice.get(sliceKey);
    if (revisions) revisions.push(revision);
    else revisionsBySlice.set(sliceKey, [revision]);
  }
  const obligationSliceKeys = new Map<ManagedReportingObligation, string>();
  const finalitiesBySlice = new Map<string, Set<ManagedReportingObligation['required_finality']>>();
  for (const obligation of ledger.obligations) {
    const sliceKey = reportingSliceIdentityKey(obligation);
    if (sliceKey === undefined) continue;
    obligationSliceKeys.set(obligation, sliceKey);
    const finalities = finalitiesBySlice.get(sliceKey);
    if (finalities) finalities.add(obligation.required_finality);
    else finalitiesBySlice.set(sliceKey, new Set([obligation.required_finality]));
  }
  return {
    materializationsByObligation: indexMaterializationsByObligation(ledger.materializations),
    receiptsByObligation,
    revisionsById,
    revisionsBySlice,
    revisionPositions,
    obligationSliceKeys,
    finalitiesBySlice,
  };
}

function reportingRevisionScopeKey(value: ManagedReportingRevision | ManagedReportingObligation): string {
  return canonical({
    account_id: value.account_id,
    report_definition_id: value.report_definition_id,
    reporting_profile: value.reporting_profile,
    media_buy_ids: [...value.media_buy_ids].sort(),
    period: value.period,
  });
}

function assertDirectReportingLedgerGraph(ledger: ReportingLedger): void {
  const obligations = new Map(ledger.obligations.map(item => [item.reporting_obligation_id, item]));
  const revisions = new Map(ledger.revisions.map(item => [item.reporting_revision_id, item]));
  const materializations = new Map(ledger.materializations.map(item => [item.reporting_materialization_id, item]));
  const receipts = new Map(ledger.receipts.map(item => [item.reporting_receipt_id, item]));
  const ledgerAdjustments = ledger.adjustments ?? [];
  const ledgerAdjustmentReceipts = ledger.adjustmentReceipts ?? [];
  const adjustments = new Map(ledgerAdjustments.map(item => [item.reporting_adjustment_id, item]));
  const adjustmentReceipts = new Map(ledgerAdjustmentReceipts.map(item => [item.reporting_receipt_id, item]));
  if (
    obligations.size !== ledger.obligations.length ||
    revisions.size !== ledger.revisions.length ||
    materializations.size !== ledger.materializations.length ||
    receipts.size !== ledger.receipts.length ||
    adjustments.size !== ledgerAdjustments.length ||
    adjustmentReceipts.size !== ledgerAdjustmentReceipts.length
  ) {
    throw new ReportingReconciliationError(
      'LEDGER_GRAPH_INTEGRITY_FAILED',
      'reporting ledger contains duplicate record identifiers'
    );
  }
  assertReportingLedgerGraph(
    ledger.accountId,
    obligations,
    revisions,
    materializations,
    receipts,
    adjustments,
    adjustmentReceipts
  );
}

function selectCurrent(
  obligation: ManagedReportingObligation,
  ledger: ReportingLedger,
  expected?: ExpectedReportingPeriod,
  selectionIndex = indexReportingSelection(ledger)
): { revision?: ManagedReportingRevision; materialization?: ReportingMaterialization; reasons: string[] } {
  const reasons: string[] = [];
  const attempts = selectionIndex.materializationsByObligation.get(obligation.reporting_obligation_id) ?? [];
  const revisionIds = new Set(attempts.map(item => item.reporting_revision_id));
  // Include owned revisions even before this destination has an artifact.
  // Keep explicit artifact joins too, so an off-scope reference is diagnosed
  // below instead of being hidden by the logical-slice join.
  const sliceKey = selectionIndex.obligationSliceKeys.get(obligation);
  const revisionsInSlice = sliceKey === undefined ? [] : (selectionIndex.revisionsBySlice.get(sliceKey) ?? []);
  const slice = [...revisionsInSlice];
  const includedRevisionIds = new Set(slice.map(item => item.reporting_revision_id));
  for (const revisionId of revisionIds) {
    const revision = selectionIndex.revisionsById.get(revisionId);
    if (revision && !includedRevisionIds.has(revisionId)) {
      slice.push(revision);
      includedRevisionIds.add(revisionId);
    }
  }
  if (revisionIds.size > 0 && slice.length > 1) {
    slice.sort(
      (left, right) =>
        (selectionIndex.revisionPositions.get(left.reporting_revision_id) ?? Number.MAX_SAFE_INTEGER) -
        (selectionIndex.revisionPositions.get(right.reporting_revision_id) ?? Number.MAX_SAFE_INTEGER)
    );
  }
  // A revision does not name its obligation (`core/reporting-revision.json`:
  // one canonical revision may fan out to many obligations), so it is joined
  // by logical slice. When the only obligation for a slice is this one, every
  // revision in the slice is a candidate, exactly as before. When another
  // obligation for the same slice requires a different finality — a
  // provisional feed beside an official one — a revision at that other
  // finality is the one the sibling requires, not this obligation's
  // (`core/reporting-obligation.json`: `complete` requires "a published
  // revision at required_finality"; a snapshot-required obligation "may
  // therefore become complete from a snapshot revision"). An explicit
  // materialization join is the seller attributing the revision to this
  // obligation, so it stays a candidate whatever its finality.
  const candidates =
    sliceKey !== undefined && (selectionIndex.finalitiesBySlice.get(sliceKey)?.size ?? 0) > 1
      ? slice.filter(
          item => revisionIds.has(item.reporting_revision_id) || item.finality === obligation.required_finality
        )
      : slice;
  const receipts = selectionIndex.receiptsByObligation.get(obligation.reporting_obligation_id) ?? [];
  const successfulAttempts = attempts.filter(item => item.status === 'available' || item.status === 'delivered');
  const acceptedReceipts = receipts.filter(item => item.status === 'accepted');
  const closedHealthy = obligation.health === 'healthy' || obligation.health === 'complete';
  const materializationCountsRequired = closedHealthy && obligation.destination_ref !== undefined;
  const receiptCountsRequired = closedHealthy && obligation.reconciliation_mode === 'consumer_receipt';
  if (obligation.account_id !== ledger.accountId) reasons.push('OBLIGATION_ACCOUNT_MISMATCH');
  // `revision_count` is "revision records for this obligation". A seller that
  // keeps one chain per obligation counts the candidates; one that fans a
  // single chain out to every obligation of the slice counts the slice.
  // Either is complete history. They differ only when a sibling obligation
  // requires another finality, so a single-obligation slice is unchanged.
  if (
    (candidates.length !== obligation.revision_count && slice.length !== obligation.revision_count) ||
    countMismatch(obligation.materialization_count, attempts.length, materializationCountsRequired) ||
    countMismatch(
      obligation.successful_materialization_count,
      successfulAttempts.length,
      materializationCountsRequired
    ) ||
    countMismatch(obligation.receipt_count, receipts.length, receiptCountsRequired) ||
    countMismatch(obligation.accepted_receipt_count, acceptedReceipts.length, receiptCountsRequired)
  ) {
    reasons.push('ASSOCIATED_HISTORY_INCOMPLETE');
  }
  const candidateById = new Map(candidates.map(item => [item.reporting_revision_id, item]));
  const superseded = new Set<string>();
  let invalidTopology = false;
  for (const candidate of candidates) {
    const predecessorId = candidate.supersedes_reporting_revision_id;
    if (!predecessorId) continue;
    // Two successors are a fork, and an official revision is terminal.
    if (superseded.has(predecessorId) || candidateById.get(predecessorId)?.finality === 'official') {
      invalidTopology = true;
    }
    superseded.add(predecessorId);
  }
  // Check every component: a retained snapshot cycle must not disappear when
  // an unrelated official head takes precedence. Walk iteratively so long
  // histories do not exhaust the call stack.
  const checked = new Set<string>();
  for (const candidate of candidates) {
    const path = new Set<string>();
    let cursor: ManagedReportingRevision | undefined = candidate;
    while (cursor && !checked.has(cursor.reporting_revision_id)) {
      if (path.has(cursor.reporting_revision_id)) {
        invalidTopology = true;
        break;
      }
      path.add(cursor.reporting_revision_id);
      cursor = candidateById.get(cursor.supersedes_reporting_revision_id ?? '');
    }
    for (const id of path) checked.add(id);
  }
  // A predecessor at the sibling's finality — an official close that names
  // the snapshot it replaces, in a seller that fans one chain out to both
  // obligations — is in the ledger, so it is not missing. With no sibling the
  // slice is the candidate set.
  const sliceIds = candidates === slice ? candidateById : new Set(slice.map(item => item.reporting_revision_id));
  if (
    candidates.some(
      item => item.supersedes_reporting_revision_id && !sliceIds.has(item.supersedes_reporting_revision_id)
    )
  ) {
    reasons.push('REVISION_PREDECESSOR_MISSING');
  }
  if (
    candidates.some(
      item =>
        item.account_id !== obligation.account_id ||
        item.report_definition_id !== obligation.report_definition_id ||
        item.reporting_profile !== obligation.reporting_profile ||
        !Array.isArray(item.media_buy_ids) ||
        !Array.isArray(obligation.media_buy_ids) ||
        !same([...item.media_buy_ids].sort(), [...obligation.media_buy_ids].sort()) ||
        !sameReportingPeriod(item.period, obligation.period)
    )
  ) {
    reasons.push('REVISION_CHAIN_SCOPE_MISMATCH');
  }
  const current = candidates.filter(item => !superseded.has(item.reporting_revision_id));
  const officials = candidates.filter(item => item.finality === 'official');
  if (
    invalidTopology ||
    officials.length > 1 ||
    current.length > 2 ||
    (current.length === 2 && officials.length !== 1)
  ) {
    reasons.push('AMBIGUOUS_REVISION_CHAIN');
    return { reasons };
  }
  // An official close need not explicitly supersede the retained snapshot.
  // Its own artifact and finality evidence are still required below; never
  // fall back to a snapshot just because its delivery completed first.
  const revision = officials[0] ?? current[0];
  if (!revision) {
    reasons.push('MISSING_CURRENT_REVISION');
    return { reasons };
  }
  const revisionControlTotalsValid = isReportingControlTotals(revision.control_totals);
  if (!revisionControlTotalsValid) reasons.push('REVISION_CONTROL_TOTALS_INVALID');
  if (!revision.report_definition_uri || !revision.report_definition_sha256) {
    reasons.push('REPORT_DEFINITION_NOT_PINNED');
  }
  if (
    revision.account_id !== obligation.account_id ||
    revision.report_definition_id !== obligation.report_definition_id ||
    revision.reporting_profile !== obligation.reporting_profile ||
    !Array.isArray(revision.media_buy_ids) ||
    !Array.isArray(obligation.media_buy_ids) ||
    !same([...revision.media_buy_ids].sort(), [...obligation.media_buy_ids].sort()) ||
    !sameReportingPeriod(revision.period, obligation.period)
  ) {
    reasons.push('REVISION_SCOPE_MISMATCH');
  }
  // Membership and coverage cutoffs name instants; their text formatting does
  // not change which period boundary they represent.
  if (!sameInstant(obligation.scope_resolved_at, obligation.period?.end)) reasons.push('SCOPE_CUTOFF_MISMATCH');
  if (
    !isReportingCoverageEvidence(obligation.coverage) ||
    obligation.coverage.not_owed_media_buy_ids !== undefined ||
    obligation.coverage.not_owed_package_ids !== undefined ||
    !sameInstant(obligation.coverage.evaluated_at, obligation.scope_resolved_at) ||
    !sameStringSet(obligation.coverage.media_buy_ids, obligation.media_buy_ids ?? []) ||
    !isReportingCoverageEvidence(revision.coverage) ||
    !revisionCoverageMatchesObligation(revision.coverage, obligation.coverage)
  ) {
    reasons.push('COVERAGE_SCOPE_MISMATCH');
  }
  if (!expected) {
    reasons.push('EXPECTED_CONTRACT_MISSING');
  } else {
    const revisionDigest = revision.canonical_content_digest;
    if (
      revision.report_definition_uri !== expected.reportDefinitionUri ||
      !sameSha256(revision.report_definition_sha256, expected.reportDefinitionSha256) ||
      revision.schema_version !== expected.schemaVersion ||
      revision.schema_uri !== expected.schemaUri ||
      !sameSha256(revision.schema_sha256, expected.schemaSha256) ||
      revision.schema_dialect !== expected.schemaDialect ||
      revision.schema_ref_policy !== expected.schemaRefPolicy
    ) {
      reasons.push('EXPECTED_CONTRACT_MISMATCH');
    }
    // Under all_media_buys the seller chooses the set, so there is no pinned
    // coverage to compare; its own evidence is checked above.
    const pinned = pinnedMembership(expected);
    if (pinned && !coverageMatchesExpected(obligation.coverage, pinned.coverage, pinned.packageCoverage)) {
      reasons.push('EXPECTED_COVERAGE_MISMATCH');
    }
    if (expected.coverageRequirement === 'full' && obligation.coverage?.status !== 'full') {
      reasons.push('COVERAGE_REQUIREMENT_NOT_MET');
    }
    if (
      expected.verificationProfile === 'canonical_digest' &&
      (!revisionDigest ||
        revisionDigest.canonicalization_id !== expected.canonicalization.id ||
        revisionDigest.canonicalization_uri !== expected.canonicalization.uri ||
        !sameSha256(revisionDigest.canonicalization_sha256, expected.canonicalization.sha256))
    ) {
      reasons.push('EXPECTED_CANONICALIZATION_MISMATCH');
    }
  }
  const finalizedAt = revision.finalized_at ? Date.parse(revision.finalized_at) : Number.NaN;
  const periodEnd = Date.parse(revision.period.end);
  const createdAt = Date.parse(revision.created_at);
  if (
    (obligation.required_finality === 'official' && revision.finality !== 'official') ||
    (revision.finality === 'official' &&
      (!revision.finality_basis ||
        !revision.finality_policy_id ||
        !revision.finalized_at ||
        !Number.isFinite(finalizedAt) ||
        finalizedAt < periodEnd ||
        finalizedAt > createdAt))
  ) {
    reasons.push('FINALITY_NOT_MET');
  }
  if (
    revision.finality === 'official' &&
    (!expected?.officialFinality ||
      revision.finality_policy_id !== expected.officialFinality.policyId ||
      revision.finality_basis !== expected.officialFinality.basis)
  ) {
    reasons.push('EXPECTED_FINALITY_POLICY_MISMATCH');
  }

  const successful = successfulAttempts
    .filter(
      item =>
        item.reporting_revision_id === revision.reporting_revision_id &&
        (item.status === 'available' || item.status === 'delivered')
    )
    .sort((left, right) => right.attempt - left.attempt);
  const materialization = successful[0];
  if (!materialization?.verification || !materialization.resource) {
    reasons.push('MISSING_VERIFIED_MATERIALIZATION');
    return { revision, reasons };
  }
  const verificationEvidenceValid = isReportingVerificationEvidence(materialization.verification);
  if (!verificationEvidenceValid) {
    reasons.push('PRODUCER_VERIFICATION_EVIDENCE_INVALID');
  }
  const methodEvidenceValid =
    Boolean(materialization.ready_at) &&
    ((materialization.method === 'file_transfer' &&
      materialization.resource.kind === 'manifest' &&
      materialization.resource.manifest_version === '1.0' &&
      Boolean(materialization.resource.manifest_sha256) &&
      Boolean(materialization.verification.physical_checksums?.length)) ||
      (materialization.method === 'dataset_share' &&
        materialization.resource.kind === 'dataset' &&
        materialization.verification.verification_path === 'representative_consumer') ||
      (materialization.method === 'warehouse_materialization' &&
        materialization.resource.kind === 'warehouse_relation' &&
        materialization.verification.verification_path === 'destination'));
  if (!methodEvidenceValid) reasons.push('MATERIALIZATION_METHOD_EVIDENCE_MISMATCH');
  if (materialization.resource.immutability === 'native_version' && !materialization.resource.native_version_ref) {
    reasons.push('MATERIALIZATION_RESOURCE_EVIDENCE_MISMATCH');
  }
  if (expected && materialization.verification.verification_profile !== expected.verificationProfile) {
    reasons.push('EXPECTED_VERIFICATION_PROFILE_MISMATCH');
  }
  if (expected && materialization.method !== expected.deliveryMethod) {
    reasons.push('EXPECTED_DELIVERY_METHOD_MISMATCH');
  }
  if (materialization.method === 'file_transfer' && !materialization.verification.physical_checksums?.length) {
    reasons.push('PRODUCER_PHYSICAL_CHECKSUMS_MISSING');
  }
  if (
    materialization.delivery_config_id !== obligation.delivery_config_id ||
    materialization.delivery_config_version !== obligation.delivery_config_version ||
    materialization.destination_ref !== obligation.destination_ref ||
    materialization.feed_purpose !== obligation.feed_purpose
  ) {
    reasons.push('MATERIALIZATION_SCOPE_MISMATCH');
  }
  if (
    (verificationEvidenceValid &&
      revisionControlTotalsValid &&
      materialization.verification.row_count !== revision.row_count) ||
    (verificationEvidenceValid &&
      revisionControlTotalsValid &&
      !same(normalizedTotals(materialization.verification.control_totals), normalizedTotals(revision.control_totals)))
  ) {
    reasons.push('PRODUCER_CONTROL_TOTAL_MISMATCH');
  }
  if (
    materialization.verification.verification_profile === 'canonical_digest' &&
    (!revision.canonical_content_digest ||
      !sameCanonicalDigest(materialization.verification.canonical_content_digest, revision.canonical_content_digest))
  ) {
    reasons.push('PRODUCER_DIGEST_MISMATCH');
  }
  if (
    obligation.feed_purpose === 'billing' &&
    materialization.verification.verification_profile !== 'canonical_digest'
  ) {
    reasons.push('BILLING_VERIFICATION_PROFILE_MISMATCH');
  }
  if (materialization.verification.verification_profile === 'native_commit') {
    const evidence = materialization.verification.native_commit_evidence;
    if (
      !evidence ||
      !materialization.resource.native_version_ref ||
      evidence.native_version_ref !== materialization.resource.native_version_ref ||
      evidence.observed_through !== materialization.verification.verification_path
    ) {
      reasons.push('PRODUCER_NATIVE_EVIDENCE_MISMATCH');
    }
  }
  if (materialization.verification.verification_profile === 'manifest_checksums') {
    if (
      materialization.resource.kind !== 'manifest' ||
      materialization.resource.manifest_version !== '1.0' ||
      !materialization.resource.manifest_sha256 ||
      !materialization.verification.physical_checksums?.length
    ) {
      reasons.push('PRODUCER_MANIFEST_EVIDENCE_MISSING');
    }
  }
  return { revision, materialization, reasons };
}

function countMismatch(declared: number | undefined, observed: number, required: boolean): boolean {
  return declared === undefined ? required : declared !== observed;
}

/**
 * Decide the status the buyer owes for every expected period, whether the
 * posting deadline has passed, and whether the buyer has anything new to say.
 *
 * Ordering mirrors how much the buyer actually knows: an absent obligation is
 * `obligation_missing` (valid without any seller-issued id), an obligation with
 * no qualifying revision is `revision_missing`, and a revision is `received`
 * unless it contradicts a frozen contract fact, in which case it is
 * `content_mismatch` with the code naming that fact.
 *
 * Two arms are planned but deliberately **unfinished** here. `received` and
 * `content_mismatch` both require a digest the buyer recomputed from bytes it
 * read, and reading bytes is asynchronous, so they come back with
 * `requiresConsumption` set, no digest, and no `status_as_of`. Only
 * `attestConsumerStatusPlan` can complete them.
 *
 * `unreadable` is likewise absent: it is the outcome of a failed read, which
 * this function has not attempted.
 */
function planReportingConsumerStatuses(
  ledger: ReportingLedger,
  expectedPeriods: readonly ExpectedReportingPeriod[],
  matchingObligations: ReadonlyMap<ExpectedReportingPeriod, ManagedReportingObligation>,
  missingExpectedPeriods: readonly ExpectedReportingPeriod[],
  unansweredExpectedPeriods: readonly ExpectedReportingPeriod[],
  consumerStatusChains: ConsumerStatusChainIndex,
  now: Date,
  selectionIndex: ReportingSelectionIndex
): ReportingConsumerStatusPlanV1[] {
  const missing = new Set(missingExpectedPeriods);
  const unanswered = new Set(unansweredExpectedPeriods);
  return expectedPeriods.map(expected => {
    const obligationForPeriod = matchingObligations.get(expected);
    // `source_timezone` is part of the consumer-status chain's logical key, so
    // a wrong value forks the chain rather than failing loudly. The buyer's own
    // pin comes first: the value lands in the durable statement, the
    // `reporting_status_id` hash and `sameConsumerStatement`, so a seller that
    // varies its echo would otherwise make the buyer append a fresh statement
    // on every reconcile. Identity is checked, not length — `iana_timezone` is
    // a MUST and a numeric offset is exactly what it forbids substituting.
    const declaredSourceTimezone = (obligationForPeriod as { period?: { source_timezone?: unknown } } | undefined)
      ?.period?.source_timezone;
    const resolvedSourceTimezone = ianaTimeZone(expected.periodSourceTimezone) ?? ianaTimeZone(declaredSourceTimezone);
    // Substituting `'UTC'` for a zone the seller actually sent is what
    // `iana_timezone` forbids by name, and because the value is in the chain's
    // logical key the substituted statement is refused on every run, forever.
    // With nothing declared at all, `'UTC'` is the buyer's own documented
    // default rather than a substitution of someone else's value.
    const periodIdentityUnknown = resolvedSourceTimezone === undefined && declaredSourceTimezone !== undefined;
    const period = {
      start: expected.periodStart,
      end: expected.periodEnd,
      source_timezone: resolvedSourceTimezone ?? 'UTC',
    };
    const base = {
      deliveryConfigId: expected.deliveryConfigId,
      deliveryConfigVersion: expected.deliveryConfigVersion,
      reportDefinitionId: expected.reportDefinitionId,
      period,
    };
    // Clamped once, here, so the deadline and the statement's own instant come
    // from the same value: `expected_at` is "the resolved period end plus this
    // duration" and cannot precede the period end, and feeding the raw value to
    // `overdue` made a past-dated one force a statement the seller refuses on
    // every run.
    const derivedExpectedAt = reportingExpectedAt(obligationForPeriod, expected);
    const expectedAtOverflowed = derivedExpectedAt === OVERFLOWED_INSTANT;
    // Clamp only a value that was actually derived: turning "nothing derived"
    // into the period end would manufacture a deadline out of the absence of
    // one, and every present-but-unreadable diagnostic depends on that
    // distinction surviving.
    const expectedAt =
      expectedAtOverflowed || derivedExpectedAt === undefined
        ? undefined
        : latestInstant([derivedExpectedAt, expected.periodEnd]);
    // The seller sent something we could not read *and* could not recompute
    // from its own schedule — carried so the diagnostic can name the value.
    // Present in any form the buyer could not read — including a non-string —
    // is the seller's defect, not a pin the adopter forgot to record.
    const declaredExpectedAt = obligationForPeriod?.expected_at;
    const malformedExpectedAt =
      expectedAt === undefined && !expectedAtOverflowed && declaredExpectedAt !== undefined
        ? typeof declaredExpectedAt === 'string'
          ? declaredExpectedAt
          : `<${typeof declaredExpectedAt}>`
        : undefined;
    const schedule = consumerStatusSchedule(expectedAt, expected, now, malformedExpectedAt, expectedAtOverflowed);
    // A seller deadline far past the buyer's own pinned expectation is honoured
    // — the spec makes it authoritative — but recorded, because otherwise it is
    // a silent, permanent opt-out of the entire accountability loop.
    const pinnedExpectation = pinnedExpectedAt(expected);
    const deadlineBeyondPin =
      expectedAt !== undefined &&
      pinnedExpectation !== undefined &&
      Date.parse(expectedAt) > Date.parse(pinnedExpectation) + (expected.automatedRecoveryWindowSeconds ?? 0) * 1_000
        ? { declared: expectedAt, pinned: pinnedExpectation }
        : undefined;
    const leaf = currentConsumerLeaf(
      consumerStatusChains,
      base,
      (obligationForPeriod as { current_consumer_status_id?: unknown } | undefined)?.current_consumer_status_id
    );
    // `expected_period`: obligation_missing and revision_missing are valid only
    // at or after expected_at. Dating them from the period end instead makes a
    // conformant seller reject every one of them.
    // `expected_at` is "the resolved period end plus this duration", so it can
    // never precede the period end. Clamping up is deterministic and stops a
    // seller dating the buyer's own durable statement in, say, year 1; a
    // far-*future* `expected_at` is deliberately left alone, because that is
    // the seller declaring a long SLA, which the spec makes its prerogative.
    const establishedAt = latestInstant([expectedAt, expected.periodEnd]) ?? expected.periodEnd;

    // The seller was never asked about this period, so its absence from the
    // answer is no evidence that the obligation is missing.
    if (unanswered.has(expected)) {
      return finalizeConsumerStatusPlan(
        {
          ...base,
          ...schedule,
          consumerStatus: 'obligation_missing',
          outsideAnsweredScope: { start: ledger.scope.period_start, end: ledger.scope.period_end },
          establishedAt,
          reason: 'no obligation in the ledger matches this expected period',
        },
        leaf,
        now
      );
    }

    if (missing.has(expected) || !obligationForPeriod) {
      return finalizeConsumerStatusPlan(
        {
          ...base,
          ...schedule,
          ...(periodIdentityUnknown ? { periodIdentityUnknown: true } : {}),
          ...(deadlineBeyondPin ? { deadlineBeyondPin } : {}),
          ...(deadlineBeyondPin ? { deadlineBeyondPin } : {}),
          consumerStatus: 'obligation_missing',
          establishedAt,
          reason: missing.has(expected)
            ? 'the independently expected period is absent from the seller ledger'
            : 'no obligation in the ledger matches this expected period',
        },
        leaf,
        now
      );
    }

    const obligation = obligationForPeriod;
    const selected = selectCurrent(obligation, ledger, expected, selectionIndex);
    const revision = selected.revision;
    // A chain the buyer could not resolve is not the same claim as a period the
    // seller never published for, and it is not a claim about the head either:
    // if a revision names a predecessor the buyer never materialised, the buyer
    // has not established that the head it picked is the current one. Both
    // signals therefore suppress whether or not a head resolved.
    // `MISSING_CURRENT_REVISION` alone is the ordinary case — the seller
    // published nothing for this period — and is a true `revision_missing`.
    const forked = selected.reasons.includes('AMBIGUOUS_REVISION_CHAIN');
    const predecessorMissing = selected.reasons.includes('REVISION_PREDECESSOR_MISSING');
    const indeterminate = forked || predecessorMissing;

    if (!revision || indeterminate) {
      return finalizeConsumerStatusPlan(
        {
          ...base,
          ...schedule,
          ...(periodIdentityUnknown ? { periodIdentityUnknown: true } : {}),
          ...(deadlineBeyondPin ? { deadlineBeyondPin } : {}),
          ...(deadlineBeyondPin ? { deadlineBeyondPin } : {}),
          reportingObligationId: obligation.reporting_obligation_id,
          consumerStatus: 'revision_missing',
          ...(indeterminate ? { indeterminate: true } : {}),
          establishedAt,
          reason: forked
            ? 'the revision chain forks, so no single current revision could be resolved'
            : predecessorMissing
              ? `a revision names a predecessor the buyer never saw, so ${revision ? `the head ${boundedDiagnostic(revision.reporting_revision_id)} ` : 'no head '}could not be proven current`
              : 'the obligation exists but no required revision was available',
        },
        leaf,
        now
      );
    }

    // `consumer_status`: revision_missing means no **required** revision was
    // available. A revision the frozen generation disqualifies — wrong
    // finality, a contract or coverage the obligation did not accept — is
    // exactly that, and posting `received` for it would affirmatively clear
    // the condition this loop exists to surface.
    const disqualifying = selected.reasons.filter(reason => REVISION_DISQUALIFYING_REASONS.has(reason));
    if (disqualifying.length > 0) {
      return finalizeConsumerStatusPlan(
        {
          ...base,
          ...schedule,
          ...(periodIdentityUnknown ? { periodIdentityUnknown: true } : {}),
          ...(deadlineBeyondPin ? { deadlineBeyondPin } : {}),
          ...(deadlineBeyondPin ? { deadlineBeyondPin } : {}),
          reportingObligationId: obligation.reporting_obligation_id,
          consumerStatus: 'revision_missing',
          establishedAt,
          reason: `the published revision does not satisfy the accepted generation (${disqualifying.join(', ')})`,
        },
        leaf,
        now
      );
    }

    const mismatch = detectReportingContentMismatch(contractFactsFor(obligation, expected), revision);
    return finalizeConsumerStatusPlan(
      {
        ...base,
        ...schedule,
        ...(periodIdentityUnknown ? { periodIdentityUnknown: true } : {}),
        ...(deadlineBeyondPin ? { deadlineBeyondPin } : {}),
        reportingObligationId: obligation.reporting_obligation_id,
        reportingRevisionId: revision.reporting_revision_id,
        consumerStatus: mismatch ? ('content_mismatch' as const) : ('received' as const),
        ...(mismatch ? { mismatchCode: mismatch.mismatchCode } : {}),
        // Not the revision's own `observed_at`: `status_as_of` is when the
        // revision became consumable *to this consumer*, and the spec is
        // explicit that sellers must not silently substitute publication time.
        // The floor stands in until the buyer has actually read it.
        //
        // Floored at the period end, not at `expected_at`: `expected_period`
        // ties only `obligation_missing` and `revision_missing` to
        // `expected_at`, and a revision read before `expected_at` dated at it
        // would be a future instant the seller refuses.
        establishedAt: latestInstant([expected.periodEnd]) ?? expected.periodEnd,
        requiresConsumption: true,
        reason: mismatch?.detail ?? 'the named revision is ready to consume and honors every frozen contract fact',
      },
      leaf,
      now
    );
  });
}

/**
 * `selectCurrent` reasons that disqualify a published revision from being the
 * one the accepted generation requires.
 *
 * Deliberately narrow. Coverage shortfalls, missing metrics, unit
 * disagreements and period violations all have their own `mismatch_code` under
 * `content_mismatch`, and routing them here would replace a specific
 * contradiction the seller can act on with a flat "no revision". What is left
 * is the set `content_mismatch` has no vocabulary for: wrong finality, a
 * different pinned definition or schema, or a revision that belongs to another
 * slice entirely. The buyer's own inability to read the chain is separate
 * again — that is `chain_indeterminate`.
 */
const REVISION_DISQUALIFYING_REASONS = new Set([
  'FINALITY_NOT_MET',
  'EXPECTED_FINALITY_POLICY_MISMATCH',
  'EXPECTED_CONTRACT_MISMATCH',
  'EXPECTED_CONTRACT_MISSING',
  'REVISION_SCOPE_MISMATCH',
  // Deliberately *not* REVISION_CHAIN_SCOPE_MISMATCH: it fires when any
  // candidate in the chain is off-scope, including a long-superseded one, so a
  // perfectly valid current revision would be reported as missing. Nothing is
  // lost by dropping it — the head-only predicate REVISION_SCOPE_MISMATCH
  // tests the same fields against the revision actually being named.
  //
  // It is a live path, not defence in depth: for a direct-Core obligation the
  // graph assertion does refuse an off-scope revision, but a revision joined
  // through a materialization is checked only for `account_id`, so under
  // managed delivery an off-scope predecessor survives the load and becomes a
  // candidate. The test builds exactly that fixture.
]);

interface ConsumerStatusDraft {
  deliveryConfigId: string;
  deliveryConfigVersion: number;
  reportDefinitionId: string;
  period: { start: string; end: string; source_timezone: string };
  reportingObligationId?: string;
  reportingRevisionId?: string;
  consumerStatus: ReportingConsumerStatusPlanV1['consumerStatus'];
  mismatchCode?: ReportingMismatchCodeV1;
  deadline?: string;
  overdue: boolean;
  requiresConsumption?: boolean;
  /**
   * Why this period has no computable deadline. Either a pin the buyer never
   * recorded, or the seller's own `expected_at` being unreadable — different
   * parties, so they are told apart rather than sharing one sentence.
   */
  deadlineGap?:
    | { cause: 'missing_pin'; pin: string }
    | { cause: 'unreadable_expected_at'; value: string }
    | { cause: 'deadline_overflow'; field: string };
  /** The buyer could not resolve the chain, so it must not assert anything. */
  indeterminate?: boolean;
  /** The seller's `period.source_timezone` is not a zone the buyer can adopt. */
  periodIdentityUnknown?: boolean;
  /** The seller's deadline is far past the buyer's own pinned expectation. */
  deadlineBeyondPin?: { declared: string; pinned: string };
  /** The horizon the seller answered for, which does not contain this period. */
  outsideAnsweredScope?: { start: string; end: string };
  /** The instant this statement became true, before the monotonicity floor. */
  establishedAt: string;
  reason: string;
}

interface ConsumerStatusLeaf {
  statusId?: string;
  statement?: ReportingConsumerStatus;
  /** The seller named a current leaf it did not disclose on any page. */
  undisclosed: boolean;
}

interface ConsumerStatusChain {
  statementsById: ReadonlyMap<string, ReportingConsumerStatus>;
  inferredLeaf: ConsumerStatusLeaf;
}

type ConsumerStatusChainIndex = ReadonlyMap<string, ConsumerStatusChain>;

function consumerStatusChainKey(key: {
  deliveryConfigId: string;
  deliveryConfigVersion: number;
  reportDefinitionId: string;
  period: { start: string; end: string };
}): string {
  return canonical([
    key.deliveryConfigId,
    key.deliveryConfigVersion,
    key.reportDefinitionId,
    key.period.start,
    key.period.end,
  ]);
}

function indexConsumerStatusChains(statuses: readonly ReportingConsumerStatus[]): ConsumerStatusChainIndex {
  const statementsByChain = new Map<string, ReportingConsumerStatus[]>();
  for (const statement of statuses) {
    if (
      typeof statement.delivery_config_id !== 'string' ||
      !Number.isFinite(statement.delivery_config_version) ||
      typeof statement.report_definition_id !== 'string' ||
      !isReportingPeriodShape(statement.period)
    ) {
      continue;
    }
    const key = consumerStatusChainKey({
      deliveryConfigId: statement.delivery_config_id,
      deliveryConfigVersion: statement.delivery_config_version,
      reportDefinitionId: statement.report_definition_id,
      period: statement.period,
    });
    const chain = statementsByChain.get(key);
    if (chain) chain.push(statement);
    else statementsByChain.set(key, [statement]);
  }

  const chains = new Map<string, ConsumerStatusChain>();
  for (const [key, statements] of statementsByChain) {
    const statementsById = new Map<string, ReportingConsumerStatus>();
    const superseded = new Set<string>();
    for (const statement of statements) {
      if (!statementsById.has(statement.reporting_status_id)) {
        statementsById.set(statement.reporting_status_id, statement);
      }
      if (typeof statement.supersedes_reporting_status_id === 'string') {
        superseded.add(statement.supersedes_reporting_status_id);
      }
    }
    const leaves = statements.filter(statement => !superseded.has(statement.reporting_status_id));
    // More than one unsuperseded statement means the chain already forked, which
    // only the seller can resolve. Appending to either branch would deepen it.
    const inferredLeaf: ConsumerStatusLeaf =
      leaves.length === 1
        ? {
            statusId: leaves[0]!.reporting_status_id,
            statement: leaves[0]!,
            undisclosed: false,
          }
        : { undisclosed: leaves.length > 1 };
    chains.set(key, { statementsById, inferredLeaf });
  }
  return chains;
}

/**
 * Attach the chain discipline every statement needs: name the exact current
 * leaf, never date a statement before the one it supersedes, and say nothing
 * when the leaf already says it.
 */
function finalizeConsumerStatusPlan(
  draft: ConsumerStatusDraft,
  leaf: ConsumerStatusLeaf,
  now: Date
): ReportingConsumerStatusPlanV1 {
  const statusAsOfFloor =
    latestInstant([draft.establishedAt, usableLeafInstant(leaf.statement, now)]) ?? draft.establishedAt;
  const {
    establishedAt: _establishedAt,
    deadlineGap,
    indeterminate,
    periodIdentityUnknown,
    outsideAnsweredScope,
    ...carried
  } = draft;
  const plan: ReportingConsumerStatusPlanV1 = {
    ...carried,
    ...(leaf.statusId ? { supersedesReportingStatusId: leaf.statusId } : {}),
    statusAsOfFloor,
    // A statement the buyer can already date is dated now; one that still owes
    // a read is left open for `attestConsumerStatusPlan`.
    ...(draft.requiresConsumption ? {} : { statusAsOf: statusAsOfFloor }),
  };
  // First: nothing else about a period matters when the buyer does not know
  // whether the seller has an obligation for it at all.
  if (outsideAnsweredScope) {
    return {
      ...plan,
      suppressed: 'outside_answered_scope',
      reason: `not posted: the seller answered for ${boundedDiagnostic(outsideAnsweredScope.start)} to ${boundedDiagnostic(outsideAnsweredScope.end)}, which does not reach this period, so its absence is not yet known to be missing — request a period that spans it`,
    };
  }
  if (periodIdentityUnknown) {
    return {
      ...plan,
      suppressed: 'period_identity_unknown',
      reason: suppressionReason('period_identity_unknown', plan.reason),
    };
  }
  if (indeterminate) {
    return {
      ...plan,
      suppressed: 'chain_indeterminate',
      reason: suppressionReason('chain_indeterminate', plan.reason),
    };
  }
  // Applied to every status. `expected_period` puts the *validity* precondition
  // on obligation_missing and revision_missing alone, but this label is not a
  // validity claim — it is the only signal an adopter gets that a period will
  // never post. Narrowing it made the commonest misconfiguration (an
  // unrecorded `automatedRecoveryWindowSeconds`) render exactly like a period
  // that is simply not due yet, which is what this value exists to prevent.
  if (deadlineGap) {
    return {
      ...plan,
      suppressed: 'deadline_unknown',
      reason: deadlineGapReason(deadlineGap),
    };
  }
  const suppressed = consumerStatusSuppression(plan, leaf);
  // `reason` explains the status; once a plan is suppressed it also has to
  // explain the silence, or a log line built from it reads as a success.
  return suppressed ? { ...plan, suppressed, reason: suppressionReason(suppressed, plan.reason) } : plan;
}

/**
 * Say why no deadline could be derived, truthfully.
 *
 * Each cause has a different remedy and a different owner, and naming the wrong
 * one is worse than naming none: an adopter told to record a pin that cannot
 * help does it, re-runs, and gets the identical sentence forever.
 */
function deadlineGapReason(gap: NonNullable<ConsumerStatusDraft['deadlineGap']>): string {
  switch (gap.cause) {
    case 'missing_pin':
      return `no posting deadline: record ExpectedReportingPeriod.${gap.pin} to derive one`;
    case 'deadline_overflow':
      return `no posting deadline: ${gap.field} puts it outside the representable range`;
    default:
      // Deliberately offers no local remedy. A present `expected_at` is the
      // seller's real deadline, and a locally derived one would disagree with
      // it — the statement would be refused on every run. Only the seller can
      // fix the value, so saying "record a pin" would send the adopter down a
      // road that cannot work.
      return `no posting deadline: the seller's obligation.expected_at (${boundedDiagnostic(gap.value)}) is not a readable instant, and a present expected_at is never overridden locally — the seller has to correct it`;
  }
}

/** Say why nothing was posted, without losing why the status was planned. */
function suppressionReason(
  suppressed: NonNullable<ReportingConsumerStatusPlanV1['suppressed']>,
  reason: string
): string {
  switch (suppressed) {
    case 'unchanged':
      return `not posted: the current leaf already says this (${reason})`;
    case 'leaf_undisclosed':
      return "not posted: the buyer's status chain has more than one unsuperseded leaf, or the seller named a current leaf it did not disclose — either way the buyer cannot tell whether it has anything new to say";
    case 'consumption_unavailable':
      return 'not posted: no client.getMediaBuyDelivery is wired, so consumption cannot be attested';
    case 'posting_unavailable':
      return 'not posted: no client.syncReportingStatus is wired, so the buyer cannot append to the status chain';
    case 'period_identity_unknown':
      return "not posted: the seller's period.source_timezone is not a recognized IANA zone, and that value is part of the chain's logical key — record ExpectedReportingPeriod.periodSourceTimezone, or have the seller correct it";
    case 'local_budget_exhausted':
      return "not posted: the buyer's own ledgerLimits read budget ran out before the revision could be consumed";
    case 'deferred':
      return 'not posted: this revision was deferred while the runtime recovered a priority revision';
    case 'chain_indeterminate':
      // The draft already says which defect it was, and the two differ: a fork
      // leaves no head at all, a missing predecessor leaves one the buyer
      // cannot prove is current.
      return `not posted: ${reason}`;
    default:
      return reason;
  }
}

/** Why this statement must not be posted, or `undefined` when it may be. */
function consumerStatusSuppression(
  plan: ReportingConsumerStatusPlanV1,
  leaf: ConsumerStatusLeaf
): ReportingConsumerStatusPlanV1['suppressed'] {
  if (leaf.undisclosed) return 'leaf_undisclosed';
  // Before attestation a consumption plan has no digest yet, so the comparison
  // would test `undefined` against the leaf's recorded one and suppress a
  // statement whose content has not been established. `withSuppression` runs
  // the same test again once the digest exists.
  if (plan.requiresConsumption) return undefined;
  if (leaf.statement && sameConsumerStatement(plan, leaf.statement)) return 'unchanged';
  return undefined;
}

/**
 * Whether a planned statement says the same thing the current leaf already
 * says.
 *
 * `immutability` allows a new ID only for *changed* status, so the comparison
 * is over meaning, not over the whole record: the chain pointer, the timestamps
 * and the seller's obligation id all move without the buyer's claim changing.
 * `reporting_obligation_id` is excluded on purpose — the spec has the seller
 * attach an `obligation_missing` chain to a later repaired obligation without
 * resetting it, and a repair that actually changes the buyer's claim already
 * shows up as a different `consumer_status`.
 */
function sameConsumerStatement(plan: ReportingConsumerStatusPlanV1, statement: ReportingConsumerStatus): boolean {
  // The digest is in the comparison because it is the one fact in this whole
  // loop the buyer established itself. A seller that rewrites a revision's
  // bytes under a stable `reporting_revision_id` is committing the
  // immutability violation `observed_revision_content_sha256` exists to catch,
  // and leaving the digest out of the churn guard would suppress the very
  // supersession that reports it.
  return (
    statement.consumer_status === plan.consumerStatus &&
    (statement.reporting_revision_id ?? undefined) === plan.reportingRevisionId &&
    (statement.mismatch_code ?? undefined) === plan.mismatchCode &&
    (statement.failure_code ?? undefined) === plan.failureCode &&
    sameOptionalSha256(statement.observed_revision_content_sha256, plan.observedRevisionContentSha256)
  );
}

function sameOptionalSha256(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return sameSha256(left, right);
}

/**
 * The caller's one unsuperseded statement for this logical key.
 *
 * Keyed on the configuration generation, report definition and period rather
 * than on the obligation, because `obligation_missing` chains start before any
 * obligation exists and the seller attaches them afterwards.
 */
function currentConsumerLeaf(
  consumerStatusChains: ConsumerStatusChainIndex,
  key: {
    deliveryConfigId: string;
    deliveryConfigVersion: number;
    reportDefinitionId: string;
    period: { start: string; end: string };
  },
  declaredLeafId?: unknown
): ConsumerStatusLeaf {
  const declared = typeof declaredLeafId === 'string' ? declaredLeafId : undefined;
  const chain = consumerStatusChains.get(consumerStatusChainKey(key));
  if (declared) {
    const statement = chain?.statementsById.get(declared);
    return statement
      ? { statusId: declared, statement, undisclosed: false }
      : { statusId: declared, undisclosed: true };
  }
  return chain?.inferredLeaf ?? { undisclosed: false };
}

/**
 * `expected_at` for this period: the seller's own value when an obligation
 * exists, and otherwise `period.end + delivery_sla` derived from the accepted
 * generation — the definition `reporting-schedule.json` gives it.
 *
 * `undefined` when neither is available. The caller then treats nothing as
 * owed, because a statement dated before `expected_at` is invalid and a
 * statement dated from a guess is worse than silence.
 */
function reportingExpectedAt(
  obligation: ManagedReportingObligation | undefined,
  expected: ExpectedReportingPeriod
): string | undefined {
  // Normalised, never echoed: whatever comes back here is re-emitted as the
  // buyer's own `status_as_of`.
  const declared = normalizedInstant(obligation?.expected_at);
  if (declared !== undefined) return declared;
  // Present but unreadable is *not* the same as absent. The seller has a real
  // deadline the buyer cannot read, so any derived one disagrees with it and
  // the statement is refused — on every run, forever, because the body takes
  // no clock input. Silence (`deadline_unknown`, naming the seller's field) is
  // the honest outcome; a fallback here would only churn.
  if (obligation?.expected_at !== undefined) return undefined;
  // The buyer's own pin comes next, ahead of the seller's `schedule`.
  //
  // This order is a security property, not a preference. `schedule` is as
  // seller-controlled as `expected_at`, so consulting it first let a seller
  // that had published nothing omit `expected_at`, advertise
  // `delivery_sla: "P10Y"`, and push its own deadline a decade out — the
  // period never goes overdue, the `revision_missing` that would have recorded
  // the non-delivery is never posted, and the buyer's pinned clock, which
  // exists precisely to be independent of the seller, is overridden. The pin
  // is the buyer's answer to "when was this due"; the seller's schedule is
  // only a last resort for a buyer that has no answer of its own.
  // `reporting-schedule.json` defines exactly one protocol due-time offset —
  // `delivery_sla` — with no finality qualifier. A private source-finality
  // cutoff must not silently move the buyer's obligation clock.
  const slaSeconds = expected.deliverySlaSeconds;
  const periodEnd = Date.parse(expected.periodEnd);
  if (typeof slaSeconds === 'number' && Number.isFinite(slaSeconds) && slaSeconds >= 0 && Number.isFinite(periodEnd)) {
    const pinned = periodEnd + slaSeconds * 1_000;
    // `undefined` here would be classified as a missing pin, which is the one
    // thing it is not — the adopter recorded it and it overflowed.
    return isRepresentableInstant(pinned) ? new Date(pinned).toISOString() : OVERFLOWED_INSTANT;
  }
  // `reporting-schedule.json`: "expected_at equals the resolved period end plus
  // this duration". With no pin of its own the buyer has nothing better, and
  // this cannot override anything — before it existed the answer was simply
  // "no deadline".
  return reportingScheduledExpectedAt(obligation, expected.periodEnd);
}

/**
 * `expected_at` recomputed as "the resolved period end plus `delivery_sla`".
 *
 * Calendar-aware, because `reporting-schedule.json` permits `Y` and `M` on
 * `delivery_sla` and names `period_timezone` as the zone its "calendar
 * arithmetic" happens in. A parser that only understood `D`/`H`/`M`/`S` would
 * reject `P1M` — a value the schema allows and this SDK's own validator
 * accepts — and silence a conformant seller, which is the whole failure this
 * fallback exists to prevent.
 */
/** `period.end` plus the protocol delivery-SLA pin, or `undefined`. */
function pinnedExpectedAt(expected: ExpectedReportingPeriod): string | undefined {
  const slaSeconds = expected.deliverySlaSeconds;
  const periodEnd = Date.parse(expected.periodEnd);
  if (typeof slaSeconds !== 'number' || !Number.isFinite(slaSeconds) || slaSeconds < 0) return undefined;
  if (!Number.isFinite(periodEnd)) return undefined;
  const pinned = periodEnd + slaSeconds * 1_000;
  return isRepresentableInstant(pinned) ? new Date(pinned).toISOString() : undefined;
}

function localExpectedAtPin(): string {
  // rc.4 gives every finality the same public due-time rule. A private source
  // finalization pin cannot substitute for the protocol delivery SLA.
  return 'deliverySlaSeconds';
}

function reportingScheduledExpectedAt(
  obligation: ManagedReportingObligation | undefined,
  periodEnd: string
): string | undefined {
  const schedule = (
    obligation as { schedule?: { delivery_sla?: unknown; period_timezone?: unknown; alignment?: unknown } } | undefined
  )?.schedule;
  if (typeof schedule?.delivery_sla !== 'string') return undefined;
  const duration = parseIso8601Duration(schedule.delivery_sla);
  const anchor = Date.parse(periodEnd);
  if (!duration || !Number.isFinite(anchor)) return undefined;
  // A duration with no calendar component is exact elapsed time. Taking the
  // fast path matters: it is the only shape this repo's own seller emits
  // (`handler.ts` renders `delivery_sla` as `PT{n}S`), and routing it through
  // wall-clock conversion was lossy — `PT0S` across an ambiguous local hour
  // came back an hour early, and sub-second precision was dropped entirely.
  if (duration.years === 0 && duration.months === 0 && duration.days === 0) {
    const exact = anchor + duration.seconds * 1_000;
    // Sentinel, not `undefined`: an overflow here is not "no schedule to read".
    return isRepresentableInstant(exact) ? new Date(exact).toISOString() : OVERFLOWED_INSTANT;
  }
  const timeZone = calendarTimeZone(obligation, schedule);
  if (timeZone === undefined) return undefined;
  const shifted = addCalendarDuration(anchor, duration, timeZone);
  // Range-checked before it becomes a string. `delivery_sla` is seller-supplied
  // and the schema's pattern permits arbitrarily many digits, so `P999999999D`
  // is a legal value that lands outside the representable range — and
  // `toISOString` throws on that, from a call site with nothing to catch it.
  if (shifted === undefined) return undefined;
  return isRepresentableInstant(shifted) ? new Date(shifted).toISOString() : OVERFLOWED_INSTANT;
}

/**
 * The zone a calendar `delivery_sla` is resolved in, or `undefined` to derive
 * nothing.
 *
 * `period_timezone` is the explicit answer, but the schema forbids it for
 * `utc` and `account_timezone` alignment. `utc` needs no zone. For
 * `account_timezone` the calendar is *"the account's resolved IANA
 * timezone"*, which is not on this payload — the obligation's echoed
 * `period.source_timezone` is the closest thing and is required, so it is
 * preferred over guessing UTC; with neither, nothing is derived rather than a
 * guess, which is the same posture as an unresolvable zone.
 */
function calendarTimeZone(
  obligation: ManagedReportingObligation | undefined,
  schedule: { period_timezone?: unknown; alignment?: unknown }
): string | undefined {
  // Present but unrecognized is a non-conformant configuration, not an
  // invitation to pick a different zone: "Reject unknown identifiers ... do not
  // silently substitute the host timezone or a numeric offset."
  if (schedule.period_timezone !== undefined) return ianaTimeZone(schedule.period_timezone);
  if (schedule.alignment === 'utc') return 'UTC';
  return ianaTimeZone((obligation as { period?: { source_timezone?: unknown } } | undefined)?.period?.source_timezone);
}

/**
 * A recognized IANA zone name, or `undefined`.
 *
 * `iana_timezone` is a MUST: *"Reject unknown identifiers ... do not silently
 * substitute the host timezone or a numeric offset."* A length check is not
 * enough — Node's `Intl` accepts `"+05:30"` as a `timeZone`, which would
 * silently compute against a fixed offset with no DST transitions, precisely
 * the substitution the clause forbids.
 */
function ianaTimeZone(value: unknown): string | undefined {
  const name = boundedSourceTimezone(value);
  if (name === undefined) return undefined;
  // Numeric offsets only. `Intl` accepts `+05:30` and `+0530` as a `timeZone`,
  // and adopting one would compute against a fixed offset with no DST
  // transitions — the substitution `iana_timezone` forbids by name. A
  // slash-free *link* like `Japan`, `GB` or `Zulu` is explicitly permitted
  // ("zone name or link") and this repo's own producer accepts them, so
  // requiring a slash would refuse a configuration the seller already took.
  if (/^[+-]/.test(name)) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    // The caller's own spelling, never a canonicalized one: this value is part
    // of the chain's logical key and the seller compares it byte-for-byte
    // against the obligation it echoed.
    return name;
  } catch {
    return undefined;
  }
}

interface Iso8601Duration {
  years: number;
  months: number;
  days: number;
  seconds: number;
}

/** The non-negative subset `reporting-schedule.json` permits on `delivery_sla`. */
function parseIso8601Duration(value: string): Iso8601Duration | undefined {
  const match =
    /^P(?=\d|T)(?=.*\d)(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value);
  if (!match) return undefined;
  const [, years, months, days, hours, minutes, seconds] = match;
  return {
    years: Number(years ?? 0),
    months: Number(months ?? 0),
    days: Number(days ?? 0),
    seconds: Number(hours ?? 0) * 3_600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0),
  };
}

/**
 * Add a duration to an instant, following `period_generation` exactly:
 * *"Calendar durations use local civil-time arithmetic in the selected IANA
 * timezone, including DST transitions; they are not converted to fixed
 * seconds"*, applying *"years, months, days"* in that order, and *"clamping to
 * the target month's final valid day when necessary"*.
 *
 * Days are civil, not 86,400 seconds. Across a spring-forward boundary the two
 * differ by an hour, and the spec is explicit about which one it means.
 * Hours/minutes/seconds stay exact elapsed time — they are not calendar
 * components, and treating them as civil would make `PT24H` and `P1D`
 * synonyms, which is the distinction the rule exists to preserve.
 */
function addCalendarDuration(instant: number, duration: Iso8601Duration, timeZone: string): number | undefined {
  const parts = zonedParts(instant, timeZone);
  if (!parts) return undefined;
  const totalMonths = parts.month - 1 + duration.years * 12 + duration.months;
  const year = parts.year + Math.floor(totalMonths / 12);
  const month = (totalMonths % 12) + 1;
  // Clamp before adding days, so "a clamped February boundary does not shift a
  // March 31 anchor" holds and the day count starts from the clamped date.
  const clamped = Math.min(parts.day, daysInMonth(year, month));
  const wall = utcWallTime(year, month, clamped + duration.days, parts.hour, parts.minute, parts.second);
  if (wall === undefined) return undefined;
  const resolved = instantForWallTime(wall, timeZone);
  if (resolved === undefined) return undefined;
  // `zonedParts` has no millisecond field, so the anchor's sub-second remainder
  // is carried across rather than silently truncated.
  const subSecond = ((instant % 1_000) + 1_000) % 1_000;
  return resolved + subSecond + duration.seconds * 1_000;
}

/** Within the ±8.64e15 ms ECMAScript time range, so `toISOString` cannot throw. */
function isRepresentableInstant(value: number): boolean {
  // Deliberately tighter than the ±8.64e15 ECMAScript range: `toISOString`
  // renders a year outside 0000-9999 in expanded form (`+010026-09-02T…`),
  // which is not a valid RFC 3339 `date-time` and would be re-emitted onto a
  // plan an adopter may persist or forward.
  return Number.isFinite(value) && value >= MIN_RFC3339_INSTANT && value <= MAX_RFC3339_INSTANT;
}

/** 0000-01-01T00:00:00Z and 9999-12-31T23:59:59.999Z, the RFC 3339 year range. */
const MIN_RFC3339_INSTANT = -62_167_219_200_000;
const MAX_RFC3339_INSTANT = 253_402_300_799_999;

function daysInMonth(year: number, month: number): number {
  // Same two-digit-year hazard `utcWallTime` exists for: `Date.UTC(50, …)`
  // means 1950, and year 0 is a leap year where 1900 is not.
  const probe = new Date(0);
  probe.setUTCFullYear(year, month, 0);
  return probe.getUTCDate();
}

/**
 * `Date.UTC` for a possibly small year.
 *
 * `Date.UTC(50, …)` means 1950, which would silently relocate a year-0050
 * period by nineteen centuries. `setUTCFullYear` is the documented way to mean
 * the year you wrote.
 */
function utcWallTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number
): number | undefined {
  const value = new Date(0);
  value.setUTCFullYear(year, month - 1, day);
  value.setUTCHours(hour, minute, second, 0);
  const time = value.getTime();
  return isRepresentableInstant(time) ? time : undefined;
}

/** Calendar fields of an instant as read in `timeZone`. */
function zonedParts(
  instant: number,
  timeZone: string
): { year: number; month: number; day: number; hour: number; minute: number; second: number } | undefined {
  try {
    const formatted = new Intl.DateTimeFormat('en-US', {
      timeZone,
      // Read the era so a proleptic year can be refused rather than silently
      // relocated: without it `en-US` renders year 0 (1 BC) as year `1`.
      era: 'short',
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(instant));
    const field = (type: string): number => Number(formatted.find(part => part.type === type)?.value);
    // Anything before year 1 is refused outright. Deriving a deadline from a
    // relocated year would be a guess, and this arithmetic has no business
    // reaching back past the Common Era anyway.
    if (/^b/i.test(formatted.find(part => part.type === 'era')?.value ?? '')) return undefined;
    const parts = {
      year: field('year'),
      month: field('month'),
      day: field('day'),
      // Intl renders midnight as hour 24 in some locales' hourCycle.
      hour: field('hour') % 24,
      minute: field('minute'),
      second: field('second'),
    };
    return Object.values(parts).every(Number.isFinite) ? parts : undefined;
  } catch {
    // An unknown IANA zone: the seller named something this runtime cannot
    // resolve, so there is no instant to derive rather than a guessed one.
    return undefined;
  }
}

/**
 * The instant at which `timeZone` reads the given wall-clock time, resolving
 * DST edges the way `period_generation` requires: *"A nonexistent local
 * boundary advances by the timezone gap; an ambiguous local boundary uses the
 * earlier offset."*
 *
 * Both rules fall out of preferring the offset in effect *before* the
 * transition. On an ambiguous wall time that offset is the larger one, so it
 * yields the earlier instant — the spec's choice. On a nonexistent one neither
 * candidate reads back, and applying the pre-transition offset lands exactly
 * one gap later, which is the advance the spec asks for.
 */
function instantForWallTime(wall: number, timeZone: string): number | undefined {
  const dayMs = 86_400_000;
  const offsetBefore = zoneOffset(wall - dayMs, timeZone);
  const offsetAfter = zoneOffset(wall + dayMs, timeZone);
  if (offsetBefore === undefined || offsetAfter === undefined) return undefined;
  const fromBefore = wall - offsetBefore;
  const fromAfter = wall - offsetAfter;
  if (readsBackAs(fromBefore, wall, timeZone)) return fromBefore;
  if (readsBackAs(fromAfter, wall, timeZone)) return fromAfter;
  // Nonexistent: advance by the gap.
  return fromBefore;
}

/** Offset of `timeZone` at an instant, in milliseconds east of UTC. */
function zoneOffset(instant: number, timeZone: string): number | undefined {
  if (!isRepresentableInstant(instant)) return undefined;
  const parts = zonedParts(instant, timeZone);
  if (!parts) return undefined;
  const asUtc = utcWallTime(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc === undefined ? undefined : asUtc - instant;
}

/** Whether `timeZone` reads `instant` as exactly the given wall-clock time. */
function readsBackAs(instant: number, wall: number, timeZone: string): boolean {
  if (!isRepresentableInstant(instant)) return false;
  const parts = zonedParts(instant, timeZone);
  if (!parts) return false;
  return utcWallTime(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second) === wall;
}

/**
 * The rc.3 posting deadline: `expected_at` + `automated_recovery_window_seconds`.
 *
 * The window is advertised on `reporting-delivery-capabilities.json`, not on
 * the obligation, so it comes from the buyer's own pin. `undefined` when either
 * half is missing — the caller then treats the status as *not* owed, because
 * inventing a deadline would post on a clock the seller never advertised.
 */
function consumerStatusSchedule(
  expectedAt: string | undefined,
  expected: ExpectedReportingPeriod,
  now: Date,
  malformedExpectedAt?: string,
  expectedAtOverflowed = false,
  overflowField = 'the derived expected_at'
): { deadline?: string; overdue: boolean; deadlineGap?: ConsumerStatusDraft['deadlineGap'] } {
  const windowSeconds = expected.automatedRecoveryWindowSeconds;
  if (expectedAtOverflowed) {
    return {
      overdue: false,
      deadlineGap: { cause: 'deadline_overflow', field: overflowField },
    };
  }
  if (expectedAt === undefined) {
    // Distinguish the two causes: a pin the buyer never recorded, versus an
    // obligation whose own `expected_at` the buyer could not read.
    return {
      overdue: false,
      deadlineGap:
        malformedExpectedAt !== undefined
          ? { cause: 'unreadable_expected_at', value: malformedExpectedAt }
          : { cause: 'missing_pin', pin: localExpectedAtPin() },
    };
  }
  if (typeof windowSeconds !== 'number' || !Number.isFinite(windowSeconds) || windowSeconds < 0) {
    return { overdue: false, deadlineGap: { cause: 'missing_pin', pin: 'automatedRecoveryWindowSeconds' } };
  }
  const deadlineAt = Date.parse(expectedAt) + windowSeconds * 1_000;
  // Guarded here too: `expected_at` is range-checked where it is derived, but
  // the window is added afterwards, so a value just inside the range plus a
  // seller-advertised window lands outside it — and `toISOString` throws from
  // a call site that nothing wraps, aborting the whole reconcile.
  if (!isRepresentableInstant(deadlineAt)) {
    return {
      overdue: false,
      deadlineGap: { cause: 'deadline_overflow', field: 'ExpectedReportingPeriod.automatedRecoveryWindowSeconds' },
    };
  }
  const deadline = new Date(deadlineAt).toISOString();
  return { deadline, overdue: now.getTime() >= Date.parse(deadline) };
}

/**
 * Deliberately as permissive as the `date-time` format this SDK validates
 * seller payloads with (`ajv-formats`), which accepts a lowercase `t`/`z`, a
 * space separator, and `+hhmm` or `+hh` offsets. A stricter reader here would
 * silence a seller the SDK itself just told was conformant.
 */
const RFC3339_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})[Tt\s](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-]\d{2}(?::?(\d{2}))?)$/;

/**
 * One canonical spelling of a seller-supplied instant, or `undefined`.
 *
 * Normalising rather than echoing matters twice over: `Date.parse` silently
 * rolls an out-of-range date forward, so `2026-02-30T00:00:00Z` passes every
 * syntactic check and then means March 2 — and re-emitting the seller's bytes
 * would put that contradiction on a statement the buyer signs, where a
 * validator doing real calendar checking rejects it forever.
 */
function normalizedInstant(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = RFC3339_INSTANT.exec(value);
  if (!match) return undefined;
  const [, isoYear, isoMonth, isoDay, isoHour, isoMinute, isoSecond, offsetMinute] = match;
  const year = Number(isoYear);
  const month = Number(isoMonth);
  const day = Number(isoDay);
  // Calendar-validated on the literal fields, before any parsing and
  // regardless of offset. `Date.parse` rolls an out-of-range day forward, so
  // `2026-02-30` silently means March 2 — and checking the parsed result
  // instead cannot distinguish that roll from a legitimate offset moving the
  // UTC date, which is why an earlier version of this only caught the `Z` case.
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return undefined;
  if (Number(isoHour) > 23 || Number(isoMinute) > 59) return undefined;
  if (offsetMinute !== undefined && Number(offsetMinute) > 59) return undefined;
  // A leap second is inserted at 23:59:60 **UTC**, which is what `ajv-formats`
  // checks — it converts the local time through the offset first. Testing the
  // local fields instead rejected a genuine `18:59:60-05:00` and accepted a
  // bogus `23:59:60+01:00`, i.e. wrong in both directions at once.
  const leapSecond = isoSecond === '60';
  if (leapSecond && utcMinuteOfDay(value, Number(isoHour), Number(isoMinute)) !== 23 * 60 + 59) return undefined;
  // `Date.parse` is narrower than the format the SDK validates seller payloads
  // with: it returns NaN for a bare `+hh` offset and for a leap second, both of
  // which `ajv-formats` accepts. Widening the pattern without handling these
  // would have left the conformant seller silenced anyway.
  let candidate = value.replace(/([+-]\d{2})$/, '$1:00');
  if (leapSecond) candidate = candidate.replace(/:60/, ':59');
  const parsed = Date.parse(candidate);
  if (!Number.isFinite(parsed)) return undefined;
  // A leap second is the instant immediately before the next one.
  const instant = parsed + (leapSecond ? 1_000 : 0);
  // Range-checked like every sibling derivation. `RFC3339_INSTANT` allows
  // offsets to ±23:59, so `9999-12-31T23:59:59-23:59` is a value this SDK's own
  // validator calls conformant and which parses past the RFC 3339 year range,
  // and `toISOString` would render it expanded (`+010000-…`).
  //
  // Defence in depth, deliberately untested: `latestInstant` already refuses a
  // string that does not match `RFC3339_INSTANT`, and `establishedAt` is
  // clamped to the period end, so today there is no reachable path by which an
  // expanded-year instant lands on a plan. Rather than write a test that would
  // pass with this line removed, the reason it cannot be observed is recorded
  // here — if either of those two guards is ever relaxed, this is what keeps
  // the invariant.
  return isRepresentableInstant(instant) ? new Date(instant).toISOString() : undefined;
}

/** A usable, bounded source timezone, or `undefined` to fall through. */
function boundedSourceTimezone(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 ? value : undefined;
}

/**
 * Minute-of-day in UTC for a local wall time plus the value's own offset, the
 * way `ajv-formats` resolves a leap second.
 */
function utcMinuteOfDay(value: string, hour: number, minute: number): number {
  const offset = /([+-])(\d{2}):?(\d{2})?$/.exec(value);
  const offsetMinutes = offset ? (offset[1] === '-' ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3] ?? 0)) : 0;
  return (((hour * 60 + minute - offsetMinutes) % 1_440) + 1_440) % 1_440;
}

/** Strip control characters and bound any string headed for an adopter's log. */
function boundedDiagnostic(value: unknown): string {
  if (typeof value !== 'string') return '';
  // Sliced before the replace: the input can be seller-supplied and arbitrarily
  // long, and bounding after the copy pays for the whole thing first.
  return value.slice(0, 256).replace(/[\u0000-\u001f\u007f]+/g, ' ');
}

/** Latest of a set of possibly-absent RFC 3339 instants. */
function latestInstant(values: ReadonlyArray<string | undefined>): string | undefined {
  let latest: string | undefined;
  for (const value of values) {
    // Normalized, not echoed. `RFC3339_INSTANT` was widened to accept a space
    // separator, a lowercase `t`/`z` and a bare `+hh`; echoing one of those
    // would put it on a statement the buyer signs, which is the thing
    // `normalizedInstant` exists to prevent.
    const normalized = normalizedInstant(value);
    if (normalized === undefined) continue;
    const parsed = Date.parse(normalized);
    if (latest === undefined || parsed > Date.parse(latest)) latest = normalized;
  }
  return latest;
}

/**
 * The superseded leaf's `status_as_of`, only when the buyer could plausibly
 * have issued it.
 *
 * `time` floors a new statement at the leaf's instant, and the leaf is a record
 * the *seller* hands back. Adopting it unchecked lets a seller — or one with a
 * skewed clock — date the buyer's own durable statement arbitrarily far into
 * the future and, because the floor applies to every later statement, poison
 * the chain permanently. A leaf the buyer could not have issued is the same
 * class of problem as one the seller never disclosed.
 */
function usableLeafInstant(statement: ReportingConsumerStatus | undefined, now: Date): string | undefined {
  const value = normalizedInstant(statement?.status_as_of);
  if (value === undefined || Date.parse(value) > now.getTime()) return undefined;
  return value;
}

/** Facts the accepted generation froze, drawn from the obligation plus the buyer's own pins. */
function contractFactsFor(
  obligation: ManagedReportingObligation,
  expected: ExpectedReportingPeriod
): ReportingContractFactsV1 {
  return {
    ...(Array.isArray(obligation.media_buy_ids) ? { mediaBuyIds: obligation.media_buy_ids } : {}),
    ...(obligation.coverage?.covered_package_ids ? { coveredPackageIds: obligation.coverage.covered_package_ids } : {}),
    period: { start: expected.periodStart, end: expected.periodEnd },
    ...(expected.committedMetrics ? { committedMetrics: expected.committedMetrics } : {}),
    ...(expected.metricUnits ? { metricUnits: expected.metricUnits } : {}),
  };
}

/**
 * Flatten seller-reported issues into a page-a-human shape, carrying the rc.3
 * lifecycle fields and the advertised escalation destination.
 */
function collectReportingEscalations(
  ledger: ReportingLedger,
  options?: { operationsContact?: { url?: string; email?: string } }
): ReportingEscalationV1[] {
  // Not read from the ledger: `operations_contact` lives on
  // reporting-delivery-capabilities.json, and get_reporting_status's `scope` is
  // additionalProperties:false with no such key. Reading it there was dead code
  // that could never populate, so the buyer supplies its own recorded copy.
  const operationsContact = options?.operationsContact;
  const escalations: ReportingEscalationV1[] = [];
  for (const obligation of ledger.obligations) {
    const declaredIssues = (obligation as { issues?: unknown }).issues;
    // Guarded: this runs *after* receipts have been synced, so a non-array or a
    // null entry from an adopter client that does not schema-validate would
    // abort the whole reconcile and lose the record of durable work — the exact
    // hazard the canonicalizer guard exists for, two functions upstream.
    for (const candidate of Array.isArray(declaredIssues) ? declaredIssues : []) {
      if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue;
      const issue = candidate as Record<string, unknown>;
      const recommendedAction = boundedDiagnostic(String(issue.recommended_action ?? ''));
      escalations.push({
        reportingObligationId: obligation.reporting_obligation_id,
        issueId: boundedDiagnostic(String(issue.issue_id ?? '')),
        code: boundedDiagnostic(String(issue.code ?? '')),
        severity: boundedDiagnostic(String(issue.severity ?? '')),
        responsibleParty: boundedDiagnostic(String(issue.responsible_party ?? '')),
        recommendedAction,
        ...(typeof issue.opened_at === 'string' ? { openedAt: issue.opened_at } : {}),
        ...(typeof issue.issue_state === 'string' ? { issueState: issue.issue_state } : {}),
        ...(typeof issue.external_ref === 'string' ? { externalRef: boundedDiagnostic(issue.external_ref) } : {}),
        ...(typeof issue.reporting_status_id === 'string' ? { reportingStatusId: issue.reporting_status_id } : {}),
        ...(operationsContact ? { operationsContact } : {}),
        requiresHumanContact: recommendedAction.startsWith('contact_'),
      });
    }
  }
  return escalations;
}

/** A `period` the buyer can compare — both half-open bounds present as strings. */
function isReportingPeriodShape(value: unknown): value is { start: string; end: string } {
  if (typeof value !== 'object' || value === null) return false;
  const period = value as { start?: unknown; end?: unknown };
  return typeof period.start === 'string' && typeof period.end === 'string';
}

function expectedPeriodMatches(
  expected: ExpectedReportingPeriod,
  obligation: ManagedReportingObligation,
  attempts: readonly ReportingMaterialization[]
): boolean {
  // A period-less obligation cannot match any expected period, and reaching
  // this after receipts have synced used to throw out of `reconcileReporting`
  // and lose the record of durable work. Classified like the other malformed
  // ledger payloads instead.
  if (!isReportingPeriodShape(obligation.period)) return false;
  // Under all_media_buys the seller's frozen set is not something the buyer
  // can expect, so it is not part of the match: an existing obligation is
  // never reported missing over it. Its cutoff, coverage partition and
  // coverage requirement surface as non-definitive reasons from
  // `selectCurrent` instead.
  const pinned = pinnedMembership(expected);
  if (
    obligation.delivery_config_id !== expected.deliveryConfigId ||
    obligation.delivery_config_version !== expected.deliveryConfigVersion ||
    obligation.report_definition_id !== expected.reportDefinitionId ||
    obligation.feed_purpose !== expected.feedPurpose ||
    obligation.reporting_profile !== expected.reportingProfile ||
    (pinned &&
      (!Array.isArray(obligation.media_buy_ids) ||
        !same([...obligation.media_buy_ids].sort(), [...pinned.mediaBuyIds].sort()))) ||
    obligation.destination_ref !== expected.destinationRef ||
    obligation.required_finality !== expected.requiredFinality ||
    obligation.reconciliation_mode !== expected.reconciliationMode ||
    (pinned && expected.coverageRequirement === 'full' && obligation.coverage?.status !== 'full') ||
    !sameInstant(obligation.period.start, expected.periodStart) ||
    !sameInstant(obligation.period.end, expected.periodEnd) ||
    (pinned && !coverageMatchesExpected(obligation.coverage, pinned.coverage, pinned.packageCoverage))
  ) {
    return false;
  }
  return (
    attempts.length === 0 ||
    (attempts.every(materialization => materialization.method === expected.deliveryMethod) &&
      attempts
        .filter(materialization => materialization.status === 'available' || materialization.status === 'delivered')
        .every(materialization => materialization.verification?.verification_profile === expected.verificationProfile))
  );
}

function expectedIdentityKey(value: ExpectedReportingPeriod | ManagedReportingObligation): string {
  if ('deliveryConfigId' in value) {
    return canonical([
      value.deliveryConfigId,
      value.deliveryConfigVersion,
      value.reportDefinitionId,
      value.feedPurpose,
      value.reportingProfile,
      value.destinationRef,
      instantIdentityKey(value.periodStart) ?? value.periodStart,
      instantIdentityKey(value.periodEnd) ?? value.periodEnd,
    ]);
  }
  return canonical([
    value.delivery_config_id,
    value.delivery_config_version,
    value.report_definition_id,
    value.feed_purpose,
    value.reporting_profile,
    value.destination_ref,
    instantIdentityKey(value.period?.start) ?? value.period?.start,
    instantIdentityKey(value.period?.end) ?? value.period?.end,
  ]);
}

function buildExpectedIdentityIndex(
  obligations: readonly ManagedReportingObligation[],
  expectedPeriods: readonly ExpectedReportingPeriod[]
): {
  expectedByIdentity: Map<string, ExpectedReportingPeriod[]>;
  obligationCounts: Map<string, number>;
  obligationsByIdentity: Map<string, ManagedReportingObligation[]>;
  identityByExpected: Map<ExpectedReportingPeriod, string>;
  identityByObligation: Map<ManagedReportingObligation, string>;
} {
  const expectedByIdentity = new Map<string, ExpectedReportingPeriod[]>();
  const obligationCounts = new Map<string, number>();
  const obligationsByIdentity = new Map<string, ManagedReportingObligation[]>();
  const identityByExpected = new Map<ExpectedReportingPeriod, string>();
  const identityByObligation = new Map<ManagedReportingObligation, string>();
  for (const expected of expectedPeriods) {
    const key = expectedIdentityKey(expected);
    identityByExpected.set(expected, key);
    const matchingExpected = expectedByIdentity.get(key);
    if (matchingExpected) matchingExpected.push(expected);
    else expectedByIdentity.set(key, [expected]);
  }
  for (const obligation of obligations) {
    const key = expectedIdentityKey(obligation);
    identityByObligation.set(obligation, key);
    obligationCounts.set(key, (obligationCounts.get(key) ?? 0) + 1);
    const matchingObligations = obligationsByIdentity.get(key);
    if (matchingObligations) matchingObligations.push(obligation);
    else obligationsByIdentity.set(key, [obligation]);
  }
  return {
    expectedByIdentity,
    obligationCounts,
    obligationsByIdentity,
    identityByExpected,
    identityByObligation,
  };
}

function indexMaterializationsByObligation(
  materializations: readonly ReportingMaterialization[]
): Map<string, ReportingMaterialization[]> {
  const byObligation = new Map<string, ReportingMaterialization[]>();
  for (const materialization of materializations) {
    const obligationId = materialization.reporting_obligation_id;
    const attempts = byObligation.get(obligationId);
    if (attempts) attempts.push(materialization);
    else byObligation.set(obligationId, [materialization]);
  }
  return byObligation;
}

function matchExpectedPeriods(
  expectedPeriods: readonly ExpectedReportingPeriod[],
  identityByExpected: ReadonlyMap<ExpectedReportingPeriod, string>,
  obligationsByIdentity: ReadonlyMap<string, readonly ManagedReportingObligation[]>,
  materializationsByObligation: ReadonlyMap<string, readonly ReportingMaterialization[]>
): Map<ExpectedReportingPeriod, ManagedReportingObligation> {
  const matchingObligations = new Map<ExpectedReportingPeriod, ManagedReportingObligation>();
  for (const expected of expectedPeriods) {
    const identity = identityByExpected.get(expected);
    if (identity === undefined) continue;
    const obligation = obligationsByIdentity
      .get(identity)
      ?.find(candidate =>
        expectedPeriodMatches(
          expected,
          candidate,
          materializationsByObligation.get(candidate.reporting_obligation_id) ?? []
        )
      );
    if (obligation) matchingObligations.set(expected, obligation);
  }
  return matchingObligations;
}

export function evaluateReportingLedger(
  ledger: ReportingLedger,
  expectedPeriods: ExpectedReportingPeriod[] | undefined,
  now = new Date(),
  /**
   * The seller's advertised `operations_contact`, as the buyer recorded it from
   * the capability document. It is not carried on any `get_reporting_status`
   * response, so it cannot be derived here.
   */
  operationsContact?: { url?: string; email?: string }
): Omit<ReportingReconciliationResult, 'submittedReceipts' | 'submittedAdjustmentReceipts'> {
  return evaluateReportingLedgerWithConsumerStatusIndex(
    ledger,
    expectedPeriods,
    now,
    operationsContact,
    indexConsumerStatusChains(ledger.consumerStatuses ?? [])
  );
}

function evaluateReportingLedgerWithConsumerStatusIndex(
  ledger: ReportingLedger,
  expectedPeriods: ExpectedReportingPeriod[] | undefined,
  now: Date,
  operationsContact: { url?: string; email?: string } | undefined,
  consumerStatusChains: ConsumerStatusChainIndex,
  selectionIndex = indexReportingSelection(ledger)
): Omit<ReportingReconciliationResult, 'submittedReceipts' | 'submittedAdjustmentReceipts'> {
  assertExpectedMemberships(expectedPeriods);
  assertDirectReportingLedgerGraph(ledger);
  const obligationResults: ObligationReconciliation[] = [];
  const uniqueRevisions = new Map<string, ManagedReportingRevision>();
  const revisionsById = new Map(ledger.revisions.map(item => [item.reporting_revision_id, item]));
  const expected = expectedPeriods ?? [];
  const { expectedByIdentity, obligationCounts, obligationsByIdentity, identityByExpected, identityByObligation } =
    buildExpectedIdentityIndex(ledger.obligations, expected);
  const materializationsByObligation = selectionIndex.materializationsByObligation;
  const matchingObligations = matchExpectedPeriods(
    expected,
    identityByExpected,
    obligationsByIdentity,
    materializationsByObligation
  );
  const adjustmentsByRevision = new Map<string, ReportingAdjustment[]>();
  for (const adjustment of ledger.adjustments ?? []) {
    const adjustments = adjustmentsByRevision.get(adjustment.adjusts_reporting_revision_id);
    if (adjustments) adjustments.push(adjustment);
    else adjustmentsByRevision.set(adjustment.adjusts_reporting_revision_id, [adjustment]);
  }
  const adjustmentReceiptHistories = indexAdjustmentReceipts(ledger.adjustmentReceipts ?? []);
  const adjustmentSummaries = new Map<
    string,
    {
      adjustments: ReportingAdjustment[];
      receiptCount: number;
      acceptedReceiptCount: number;
      hasMissingMatchingReceipt: boolean;
    }
  >();
  for (const [revisionId, adjustments] of adjustmentsByRevision) {
    let receiptCount = 0;
    let acceptedReceiptCount = 0;
    let hasMissingMatchingReceipt = false;
    for (const adjustment of adjustments) {
      const receipts = adjustmentReceiptHistories.get(adjustment.reporting_adjustment_id) ?? [];
      receiptCount += receipts.length;
      acceptedReceiptCount += receipts.filter(receipt => receipt.status === 'accepted').length;
      if (!receipts.some(receipt => adjustmentReceiptMatches(receipt, adjustment, revisionsById.get(revisionId)))) {
        hasMissingMatchingReceipt = true;
      }
    }
    adjustmentSummaries.set(revisionId, {
      adjustments,
      receiptCount,
      acceptedReceiptCount,
      hasMissingMatchingReceipt,
    });
  }

  for (const obligation of ledger.obligations) {
    const identity = identityByObligation.get(obligation)!;
    const matchingExpected = expectedByIdentity.get(identity) ?? [];
    const bijective = matchingExpected.length === 1 && obligationCounts.get(identity) === 1;
    const expected = bijective ? matchingExpected[0] : undefined;
    const selected = selectCurrent(obligation, ledger, expected, selectionIndex);
    const reasons = [...selected.reasons];
    if (matchingExpected.length > 0 && !bijective) reasons.push('EXPECTED_PERIOD_NOT_BIJECTIVE');
    // Guarded and bounded: `health` is seller-supplied, so a non-string threw
    // here after receipts had synced, and an arbitrary string was interpolated
    // straight into a reason code.
    if (obligation.health !== 'complete') {
      const health = typeof obligation.health === 'string' ? boundedDiagnostic(obligation.health) : 'UNKNOWN';
      reasons.push(`OBLIGATION_${health.toUpperCase()}`);
    }
    if (selected.materialization?.resource && new Date(selected.materialization.resource.expires_at) <= now)
      reasons.push('RESOURCE_EXPIRED');
    if (
      !obligation.resource_retained_until ||
      (selected.materialization?.resource &&
        Date.parse(selected.materialization.resource.expires_at) < Date.parse(obligation.resource_retained_until))
    ) {
      reasons.push('RESOURCE_RETENTION_MISMATCH');
    }
    if (selected.revision) uniqueRevisions.set(selected.revision.reporting_revision_id, selected.revision);
    if (obligation.reconciliation_mode === 'consumer_receipt' && selected.revision && selected.materialization) {
      const accepted = (selectionIndex.receiptsByObligation.get(obligation.reporting_obligation_id) ?? []).some(
        receipt => receiptMatches(receipt, selected.revision!, selected.materialization!)
      );
      if (!accepted) reasons.push('MISSING_MATCHING_CONSUMER_RECEIPT');

      const adjustmentSummary = adjustmentSummaries.get(selected.revision.reporting_revision_id);
      const adjustments = adjustmentSummary?.adjustments ?? [];
      if ((obligation.pending_adjustment_count ?? 0) > 0) {
        reasons.push('ASSOCIATED_HISTORY_INCOMPLETE');
      }
      const adjustmentCountsAdvertised =
        obligation.adjustment_count !== undefined ||
        obligation.adjustment_receipt_count !== undefined ||
        obligation.accepted_adjustment_receipt_count !== undefined ||
        adjustments.length > 0;
      if (
        countMismatch(
          obligation.adjustment_count,
          adjustments.length,
          obligation.health === 'complete' && adjustmentCountsAdvertised
        ) ||
        countMismatch(
          obligation.adjustment_receipt_count,
          adjustmentSummary?.receiptCount ?? 0,
          obligation.health === 'complete' && adjustmentCountsAdvertised
        ) ||
        countMismatch(
          obligation.accepted_adjustment_receipt_count,
          adjustmentSummary?.acceptedReceiptCount ?? 0,
          obligation.health === 'complete' && adjustmentCountsAdvertised
        )
      ) {
        if (!reasons.includes('ASSOCIATED_HISTORY_INCOMPLETE')) reasons.push('ASSOCIATED_HISTORY_INCOMPLETE');
      }
      if (adjustmentSummary?.hasMissingMatchingReceipt) {
        reasons.push('MISSING_MATCHING_ADJUSTMENT_RECEIPT');
      }
    }
    const issues = membershipIssues(obligation, expected);
    obligationResults.push({
      reportingObligationId: obligation.reporting_obligation_id,
      definitive: reasons.length === 0,
      reportingRevisionId: selected.revision?.reporting_revision_id,
      reportingMaterializationId: selected.materialization?.reporting_materialization_id,
      reasons,
      ...(issues.length > 0 ? { issues } : {}),
    });
  }

  const absentExpectedPeriods = expected.filter(period => !matchingObligations.has(period));
  // An absent period the seller's answer does not cover is not yet known, so it
  // is neither reported missing nor allowed to make the result definitive.
  const unansweredExpectedPeriods = absentExpectedPeriods.filter(
    expected => !scopeAnswersExpectedPeriod(ledger.scope, expected)
  );
  const missingExpectedPeriods = absentExpectedPeriods.filter(
    expected => !unansweredExpectedPeriods.includes(expected)
  );
  const consumerStatuses = planReportingConsumerStatuses(
    ledger,
    expected,
    matchingObligations,
    missingExpectedPeriods,
    unansweredExpectedPeriods,
    consumerStatusChains,
    now,
    selectionIndex
  );
  const escalations = collectReportingEscalations(ledger, { ...(operationsContact ? { operationsContact } : {}) });
  const scopeDefinitive = ledger.scope.scope_closed && ledger.scope.coverage_complete;
  return {
    definitive:
      expectedPeriods !== undefined &&
      scopeDefinitive &&
      absentExpectedPeriods.length === 0 &&
      obligationResults.every(item => item.definitive && !item.issues?.length),
    ledger,
    obligations: obligationResults,
    missingExpectedPeriods,
    consumerStatuses,
    postedConsumerStatuses: [],
    failedConsumerStatuses: [],
    escalations,
    totalsByRevision: [...uniqueRevisions.values()].map(item => ({
      reportingRevisionId: item.reporting_revision_id,
      rowCount: item.row_count,
      controlTotals: item.control_totals,
      coverageStatus: item.coverage?.status ?? 'unknown',
      coveredPackageIds: item.coverage?.covered_package_ids ?? [],
      packageIds: item.coverage?.package_ids ?? [],
    })),
  };
}

export function buildReportingReceipt(
  context: ReportingInspectionContext,
  observation: ReportingObservation,
  reportingReceiptId = `reporting-receipt:${generateIdempotencyKey()}`,
  observedAt = new Date().toISOString()
): ReportingReceipt {
  const { obligation, revision, materialization } = context;
  if (!materialization.verification || !materialization.resource) {
    throw new ReportingReconciliationError('MATERIALIZATION_NOT_READY', 'cannot receipt an unverified materialization');
  }
  const rejectionCodes: string[] = [];
  if (observation.rowCount !== revision.row_count) rejectionCodes.push('ROW_COUNT_MISMATCH');
  if (!same(normalizedTotals(observation.controlTotals), normalizedTotals(revision.control_totals)))
    rejectionCodes.push('CONTROL_TOTAL_MISMATCH');
  const profile = materialization.verification.verification_profile;
  if (
    profile === 'canonical_digest' &&
    (!revision.canonical_content_digest ||
      !sameCanonicalDigest(observation.canonicalContentDigest, revision.canonical_content_digest))
  ) {
    rejectionCodes.push('CANONICAL_DIGEST_MISMATCH');
  }
  if (
    profile === 'manifest_checksums' &&
    !sameSha256(observation.manifestSha256, materialization.resource.manifest_sha256)
  ) {
    rejectionCodes.push('MANIFEST_DIGEST_MISMATCH');
  }
  if (profile === 'native_commit' && observation.nativeVersionRef !== materialization.resource.native_version_ref) {
    rejectionCodes.push('NATIVE_VERSION_MISMATCH');
  }
  const [firstRejectionCode, ...remainingRejectionCodes] = rejectionCodes;

  return {
    reporting_receipt_id: reportingReceiptId,
    reporting_obligation_id: obligation.reporting_obligation_id,
    reporting_revision_id: revision.reporting_revision_id,
    reporting_materialization_id: materialization.reporting_materialization_id,
    status: rejectionCodes.length === 0 ? 'accepted' : 'rejected',
    verification_profile: profile,
    observed_row_count: observation.rowCount,
    observed_control_totals: observation.controlTotals,
    ...(observation.canonicalContentDigest
      ? { observed_canonical_content_digest: observation.canonicalContentDigest }
      : {}),
    ...(observation.manifestSha256 ? { observed_manifest_sha256: observation.manifestSha256 } : {}),
    ...(observation.nativeVersionRef ? { observed_native_version_ref: observation.nativeVersionRef } : {}),
    ...(observation.consumerCommitRef ? { consumer_commit_ref: observation.consumerCommitRef } : {}),
    ...(firstRejectionCode !== undefined ? { rejection_codes: [firstRejectionCode, ...remainingRejectionCodes] } : {}),
    observed_at: observedAt,
  };
}

/** Independently verify and acknowledge one immutable post-official correction. */
export function buildReportingAdjustmentReceipt(
  adjustment: ReportingAdjustment,
  revision: ReportingRevision,
  options: {
    reportingReceiptId?: string;
    observedAt?: string;
    supersedesReportingReceiptId?: string;
  } = {}
): ReportingAdjustmentReceipt {
  if (adjustment.adjusts_reporting_revision_id !== revision.reporting_revision_id || revision.finality !== 'official') {
    throw new ReportingReconciliationError(
      'ADJUSTMENT_REVISION_MISMATCH',
      'reporting adjustment does not target the supplied official revision'
    );
  }

  const observedDigest = adjustmentDigest(adjustment);
  const rejectionCodes = adjustmentValidationCodes(adjustment, revision);
  const [firstRejectionCode, ...remainingRejectionCodes] = rejectionCodes;

  return {
    reporting_receipt_id: options.reportingReceiptId ?? `reporting-adjustment-receipt:${generateIdempotencyKey()}`,
    reporting_adjustment_id: adjustment.reporting_adjustment_id,
    adjusts_reporting_revision_id: adjustment.adjusts_reporting_revision_id,
    ...(options.supersedesReportingReceiptId
      ? { supersedes_reporting_receipt_id: options.supersedesReportingReceiptId }
      : {}),
    status: rejectionCodes.length === 0 ? 'accepted' : 'rejected',
    observed_adjustment_sha256: observedDigest,
    ...(firstRejectionCode ? { rejection_codes: [firstRejectionCode, ...remainingRejectionCodes] } : {}),
    observed_at: options.observedAt ?? new Date().toISOString(),
  };
}

async function inspectWithRetry(
  inspect: NonNullable<ReconcileReportingOptions['inspect']>,
  context: ReportingInspectionContext,
  maxAttempts: number,
  retryBaseDelayMs: number
): Promise<ReportingObservation> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await inspect(context);
    } catch (error) {
      lastError = error;
      if (error instanceof ReportingInspectionError && !error.retryable) throw error;
      if (attempt < maxAttempts && retryBaseDelayMs > 0) {
        const delayMs = Math.min(retryBaseDelayMs * 2 ** (attempt - 1), 5_000);
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  }
  if (lastError instanceof ReportingInspectionError) throw lastError;
  throw new ReportingReconciliationError(
    'INSPECTION_FAILED',
    `materialization inspection failed after ${maxAttempts} attempts`
  );
}

function buildCheckpointKey(
  consumerScope: string,
  accountId: string,
  context: ReportingInspectionContext
): ReportingCheckpointKey {
  const contextFingerprint = checkpointContextFingerprint(context);
  return {
    consumerScope,
    accountId,
    reportingObligationId: context.obligation.reporting_obligation_id,
    reportingRevisionId: context.revision.reporting_revision_id,
    reportingMaterializationId: context.materialization.reporting_materialization_id,
    destinationRef: context.materialization.destination_ref,
    contextFingerprint: `v2:${contextFingerprint}`,
  };
}

function checkpointMatchesContext(checkpoint: ReportingCheckpoint, context: ReportingInspectionContext): boolean {
  const { receipt } = checkpoint;
  return Boolean(
    checkpoint.receiptSyncIdempotencyKey &&
    checkpoint.contextFingerprint === checkpointContextFingerprint(context) &&
    context.materialization.verification &&
    receipt.reporting_obligation_id === context.obligation.reporting_obligation_id &&
    receipt.reporting_revision_id === context.revision.reporting_revision_id &&
    receipt.reporting_materialization_id === context.materialization.reporting_materialization_id &&
    receipt.verification_profile === context.materialization.verification.verification_profile
  );
}

function checkpointContextFingerprint(context: ReportingInspectionContext): string {
  // The obligation envelope contains mutable operational projections (health,
  // issue and receipt counters). They can advance after a lost receipt-sync
  // response and must not poison the immutable first-writer checkpoint. The
  // selected revision/materialization and consumer expectation are the inputs
  // that determine what resource is inspected and what evidence is accepted.
  return createHash('sha256')
    .update(
      canonical({
        reportingObligationId: context.obligation.reporting_obligation_id,
        revision: context.revision,
        materialization: context.materialization,
        expected: context.expected,
      })
    )
    .digest('hex');
}

function buildAdjustmentCheckpointKey(
  consumerScope: string,
  accountId: string,
  adjustment: ReportingAdjustment,
  supersedesReportingReceiptId?: string
): ReportingAdjustmentCheckpointKey {
  const contextFingerprint = adjustmentCheckpointFingerprint(adjustment, supersedesReportingReceiptId);
  return {
    consumerScope,
    accountId,
    reportingAdjustmentId: adjustment.reporting_adjustment_id,
    adjustsReportingRevisionId: adjustment.adjusts_reporting_revision_id,
    ...(supersedesReportingReceiptId ? { supersedesReportingReceiptId } : {}),
    contextFingerprint: `v1:${contextFingerprint}`,
  };
}

function adjustmentCheckpointFingerprint(
  adjustment: ReportingAdjustment,
  supersedesReportingReceiptId?: string
): string {
  return createHash('sha256')
    .update(canonicalize({ adjustment, supersedesReportingReceiptId: supersedesReportingReceiptId ?? null }))
    .digest('hex');
}

function adjustmentCheckpointMatches(
  checkpoint: ReportingAdjustmentCheckpoint,
  adjustment: ReportingAdjustment,
  supersedesReportingReceiptId?: string
): boolean {
  return (
    Boolean(checkpoint.receiptSyncIdempotencyKey) &&
    checkpoint.contextFingerprint === adjustmentCheckpointFingerprint(adjustment, supersedesReportingReceiptId) &&
    checkpoint.adjustmentReceipt.reporting_adjustment_id === adjustment.reporting_adjustment_id &&
    checkpoint.adjustmentReceipt.adjusts_reporting_revision_id === adjustment.adjusts_reporting_revision_id
  );
}

async function yieldReportingBatch(position: number): Promise<void> {
  if (position > 0 && position % RECONCILIATION_BATCH_SIZE === 0) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

async function dailyReadSlots(
  daily: number[],
  plans: ReportingConsumerStatusPlanV1[],
  now: Date,
  hasPendingRead: (plan: ReportingConsumerStatusPlanV1) => Promise<boolean>
): Promise<number[]> {
  const rotating = daily.slice(0, DAILY_OPENING_READS);
  if (daily.length < 2) return rotating;

  // Only the newest closed pair and two other revisions in cursor order need hints.
  // Equal end times retain cursor order, including sibling daily feeds.
  const end = (index: number) => Date.parse(plans[index]!.period.end);
  const newest: number[] = [];
  for (const index of daily) {
    const closed = end(index);
    if (closed > now.getTime()) continue;
    const before = newest.findIndex(other => closed > end(other));
    if (before >= 0) newest.splice(before, 0, index);
    else newest.push(index);
    if (newest.length > DAILY_OPENING_READS) newest.pop();
  }
  const candidates = [...newest];
  for (const index of daily) {
    if (candidates.length === 2 * DAILY_OPENING_READS) break;
    if (!candidates.includes(index)) candidates.push(index);
  }
  const pending = await Promise.all(candidates.map(index => hasPendingRead(plans[index]!)));
  // Keep the cursor moving through a single outstanding feed when there is
  // neither a closed pair to protect nor a pending retry to move aside.
  const closedPair = newest.length === 2 && end(newest[0]!) === end(newest[1]!);
  if (!closedPair && !pending.includes(true)) return rotating;

  // A pending statement changes scheduling only. Every retry still needs an
  // exact read and seller confirmation, in cursor order when all are pending.
  const fresh = candidates.filter((_, position) => !pending[position]);
  return [...new Set([...fresh, ...rotating])].slice(0, DAILY_OPENING_READS);
}

function shareReadTurns(leading: readonly number[], trailing: readonly number[]): number[] {
  const ordered: number[] = [];
  for (let i = 0; i < Math.max(leading.length, trailing.length); i++) {
    if (i < leading.length) ordered.push(leading[i]!);
    if (i < trailing.length) ordered.push(trailing[i]!);
  }
  return ordered;
}

function interleaveFirstReads(
  remaining: readonly number[],
  subdayPacing: ReadonlySet<number>,
  overdueNeverPostedPacing: ReadonlySet<number>
): number[] {
  if (remaining.length < 2 || !subdayPacing.size) return [...remaining];
  const pacing = remaining.filter(index => subdayPacing.has(index));
  const other = remaining.filter(index => !subdayPacing.has(index));
  const overdueNeverPosted = pacing.filter(index => overdueNeverPostedPacing.has(index));
  const pacingBacklog = pacing.filter(index => !overdueNeverPostedPacing.has(index));
  const orderedPacing = shareReadTurns(overdueNeverPosted, pacingBacklog);
  return subdayPacing.has(remaining[0]!) ? shareReadTurns(orderedPacing, other) : shareReadTurns(other, orderedPacing);
}

type ReportingReadSlot = 'backlog' | 'overdue' | 'unreadable' | 'integrity' | 'newest';

const REVISION_READ_CYCLE: readonly ReportingReadSlot[] = [
  'backlog',
  'newest',
  'backlog',
  'newest',
  'unreadable',
  'newest',
  'backlog',
  'newest',
  'overdue',
  'newest',
  'integrity',
  'newest',
];

interface ReportingReadTurn {
  phase: number;
  keepsOldestPosition: boolean;
}

function newestReadOrder(
  firstReads: readonly number[],
  plans: readonly ReportingConsumerStatusPlanV1[],
  lastNewestRead: string | undefined
): number[] {
  const end = (index: number) => Date.parse(plans[index]!.period.end);
  const order = [...firstReads].sort(
    (left, right) =>
      end(right) - end(left) ||
      plans[left]!.deliveryConfigId.localeCompare(plans[right]!.deliveryConfigId) ||
      plans[left]!.deliveryConfigVersion - plans[right]!.deliveryConfigVersion ||
      plans[left]!.reportDefinitionId.localeCompare(plans[right]!.reportDefinitionId) ||
      left - right
  );
  const last = order.findIndex(index => plans[index]!.reportingRevisionId === lastNewestRead);
  if (last < 0 || end(order[0]!) > end(order[last]!)) return order;
  return [...order.slice(last + 1), ...order.slice(0, last + 1)];
}

function compareReadPositions(left: ReportingRevisionReadPositionV1, right: ReportingRevisionReadPositionV1): number {
  const byPeriod = Date.parse(right.periodEnd) - Date.parse(left.periodEnd);
  if (byPeriod) return byPeriod;
  if (left.reportingRevisionId === right.reportingRevisionId) return 0;
  return left.reportingRevisionId > right.reportingRevisionId ? -1 : 1;
}

function readPositionOf(plan: ReportingConsumerStatusPlanV1): ReportingRevisionReadPositionV1 {
  return { periodEnd: plan.period.end, reportingRevisionId: plan.reportingRevisionId! };
}

function rotatedReadOrder(
  queue: readonly number[],
  plans: readonly ReportingConsumerStatusPlanV1[],
  after: ReportingRevisionReadPositionV1 | undefined
): number[] {
  const order = [...queue].sort((left, right) =>
    compareReadPositions(readPositionOf(plans[left]!), readPositionOf(plans[right]!))
  );
  if (!after) return order;
  const next = order.findIndex(index => compareReadPositions(after, readPositionOf(plans[index]!)) < 0);
  return next <= 0 ? order : [...order.slice(next), ...order.slice(0, next)];
}

function assignReadTurns(
  queues: Record<ReportingReadSlot, readonly number[]>,
  turns: Map<number, ReportingReadTurn>,
  firstPhase: number
): void {
  const waiting = {
    backlog: [...queues.backlog].reverse(),
    overdue: [...queues.overdue].reverse(),
    unreadable: [...queues.unreadable].reverse(),
    integrity: [...queues.integrity].reverse(),
    newest: [...queues.newest].reverse(),
  };
  const next = (slot: ReportingReadSlot): number | undefined => {
    const queue = waiting[slot];
    while (queue.length && turns.has(queue[queue.length - 1]!)) queue.pop();
    return queue[queue.length - 1];
  };
  const oldestWaiting = () =>
    next('overdue') !== undefined ||
    next('backlog') !== undefined ||
    next('unreadable') !== undefined ||
    next('integrity') !== undefined;
  let phase = firstPhase % REVISION_READ_CYCLE.length;
  for (;;) {
    const slot = REVISION_READ_CYCLE[phase]!;
    const index = next(slot);
    let step = 1;
    if (index !== undefined) {
      const keepsOldestPosition = slot === 'backlog' && index !== next('overdue');
      turns.set(index, { phase, keepsOldestPosition });
    } else if (oldestWaiting()) {
      if (slot !== 'newest') step = 2;
    } else if (next('newest') === undefined) {
      return;
    }
    phase = (phase + step) % REVISION_READ_CYCLE.length;
  }
}

export async function reconcileReporting<TCredential = unknown>(
  options: ReconcileReportingOptions<TCredential>
): Promise<ReportingReconciliationResult> {
  const coordinated = reportingCommitExecution(options.client);
  if (
    !options.inspect &&
    (!options.resourceReader || !options.manifestInspectorOptions?.referenceAllowedOrigins?.length)
  ) {
    throw new ReportingReconciliationError(
      'INSPECTOR_CONFIGURATION_REQUIRED',
      'Built-in inspection requires resourceReader and consumer-approved reference origins'
    );
  }
  if (options.checkpointStore && !options.checkpointScope) {
    throw new ReportingReconciliationError(
      'CHECKPOINT_SCOPE_REQUIRED',
      'checkpointStore requires a stable seller and authenticated-principal scope'
    );
  }
  if (
    options.pendingConsumerStatusStore &&
    (typeof options.pendingConsumerStatusScope !== 'string' ||
      options.pendingConsumerStatusScope.length === 0 ||
      Buffer.byteLength(options.pendingConsumerStatusScope, 'utf8') > 4_096)
  ) {
    throw new ReportingReconciliationError(
      'PENDING_CONSUMER_STATUS_SCOPE_REQUIRED',
      'pendingConsumerStatusStore requires a stable seller and authenticated-principal scope'
    );
  }
  const pendingConsumerStatusScope = options.pendingConsumerStatusScope ?? 'unscoped';
  const revisionReadTiming = options.revisionReadTiming ?? 'when_advertised';
  if (revisionReadTiming !== 'when_advertised' && revisionReadTiming !== 'at_deadline') {
    throw new ReportingReconciliationError(
      'INVALID_REVISION_READ_TIMING',
      "revisionReadTiming must be 'when_advertised' or 'at_deadline'"
    );
  }
  const readEarly = revisionReadTiming === 'when_advertised';
  const maxInspectionAttempts = options.maxInspectionAttempts ?? 3;
  const inspectionRetryBaseDelayMs = options.inspectionRetryBaseDelayMs ?? 100;
  const adjustmentPolicyTimeoutMs = options.adjustmentPolicyTimeoutMs ?? 5_000;
  if (
    !Number.isSafeInteger(adjustmentPolicyTimeoutMs) ||
    adjustmentPolicyTimeoutMs < 1 ||
    adjustmentPolicyTimeoutMs > 60_000
  ) {
    throw new ReportingReconciliationError(
      'INVALID_ADJUSTMENT_POLICY_TIMEOUT',
      'adjustmentPolicyTimeoutMs must be an integer from 1 through 60000'
    );
  }
  if (!Number.isSafeInteger(maxInspectionAttempts) || maxInspectionAttempts < 1 || maxInspectionAttempts > 10) {
    throw new ReportingReconciliationError(
      'INVALID_INSPECTION_RETRY_POLICY',
      'maxInspectionAttempts must be an integer from 1 through 10'
    );
  }
  if (
    !Number.isSafeInteger(inspectionRetryBaseDelayMs) ||
    inspectionRetryBaseDelayMs < 0 ||
    inspectionRetryBaseDelayMs > 60_000
  ) {
    throw new ReportingReconciliationError(
      'INVALID_INSPECTION_RETRY_POLICY',
      'inspectionRetryBaseDelayMs must be an integer from 0 through 60000'
    );
  }
  assertExpectedMemberships(options.expectedPeriods);
  const configuredLedgerWalk = options.ledgerWalk;
  let ledgerWalk: ReportingLedgerWalkPersistenceV1 | undefined;
  if (configuredLedgerWalk) {
    const activeWalk: ReportingLedgerWalkPersistenceV1 = {
      ...(configuredLedgerWalk.checkpoint ? { checkpoint: configuredLedgerWalk.checkpoint } : {}),
      async validated(checkpoint) {
        delete activeWalk.checkpoint;
        if (configuredLedgerWalk.validated) await configuredLedgerWalk.validated(checkpoint);
        else await configuredLedgerWalk.save(undefined);
      },
      save: async checkpoint => {
        if (checkpoint) activeWalk.checkpoint = checkpoint;
        else delete activeWalk.checkpoint;
        await configuredLedgerWalk.save(checkpoint);
      },
    };
    ledgerWalk = activeWalk;
  }
  let ledger = await loadReportingLedger(
    options.client,
    options.request,
    options.maxSnapshotRestarts,
    options.ledgerLimits,
    ledgerWalk
  );
  let selectionIndex = indexReportingSelection(ledger);
  const newReceipts: ReportingReceipt[] = [];
  const newAdjustmentReceipts: ReportingAdjustmentReceipt[] = [];
  const pendingSubmissions: Array<{ receipt: ReportingReceipt; idempotencyKey: string }> = [];
  const pendingAdjustmentSubmissions: Array<{
    receipt: ReportingAdjustmentReceipt;
    idempotencyKey: string;
  }> = [];
  const inspect =
    options.inspect ??
    (options.resourceReader
      ? createReportingManifestInspector({
          ...options.manifestInspectorOptions,
          reader: options.resourceReader,
          credentialProvider: options.credentialProvider,
        })
      : undefined);
  const { expectedByIdentity, obligationCounts } = buildExpectedIdentityIndex(
    ledger.obligations,
    options.expectedPeriods
  );

  for (const [position, obligation] of ledger.obligations.entries()) {
    await yieldReportingBatch(position);
    if (obligation.reconciliation_mode !== 'consumer_receipt') continue;
    const identity = expectedIdentityKey(obligation);
    const matches = expectedByIdentity.get(identity) ?? [];
    if (matches.length !== 1 || obligationCounts.get(identity) !== 1) continue;
    const expected = matches[0]!;
    const selected = selectCurrent(obligation, ledger, expected, selectionIndex);
    if (!selected.revision || !selected.materialization || selected.reasons.length) continue;
    if (
      (selectionIndex.receiptsByObligation.get(obligation.reporting_obligation_id) ?? []).some(receipt =>
        receiptMatches(receipt, selected.revision!, selected.materialization!)
      )
    ) {
      continue;
    }
    if (!inspect) {
      throw new ReportingReconciliationError(
        'INSPECTOR_REQUIRED',
        'Provide inspect or resourceReader for consumer-receipt reconciliation'
      );
    }

    const context = {
      obligation,
      revision: selected.revision,
      materialization: selected.materialization,
      expected: expected!,
    };
    const checkpointKey = buildCheckpointKey(options.checkpointScope ?? 'ephemeral', ledger.accountId, context);
    let checkpoint = await options.checkpointStore?.get(checkpointKey);
    if (!checkpoint || !checkpointMatchesContext(checkpoint, context)) {
      let receipt: ReportingReceipt;
      try {
        const observation = await inspectWithRetry(inspect, context, maxInspectionAttempts, inspectionRetryBaseDelayMs);
        receipt = buildReportingReceipt(context, observation);
      } catch (error) {
        if (!(error instanceof ReportingInspectionError) || error.retryable || !error.observation) throw error;
        receipt = buildReportingReceipt(context, error.observation);
        if (receipt.status !== 'rejected') throw error;
      }
      checkpoint = {
        receipt,
        receiptSyncIdempotencyKey: generateIdempotencyKey(),
        contextFingerprint: checkpointContextFingerprint(context),
      };
      await options.checkpointStore?.put(checkpointKey, checkpoint);
    }
    newReceipts.push(checkpoint.receipt);
    pendingSubmissions.push({ receipt: checkpoint.receipt, idempotencyKey: checkpoint.receiptSyncIdempotencyKey });
  }

  const eligibleRevisions = new Map<string, ReportingRevision>();
  for (const [position, obligation] of ledger.obligations.entries()) {
    await yieldReportingBatch(position);
    if (obligation.reconciliation_mode !== 'consumer_receipt') continue;
    const identity = expectedIdentityKey(obligation);
    const matches = expectedByIdentity.get(identity) ?? [];
    if (matches.length !== 1 || obligationCounts.get(identity) !== 1) continue;
    const selected = selectCurrent(obligation, ledger, matches[0], selectionIndex);
    if (selected.revision?.finality === 'official' && selected.reasons.length === 0) {
      eligibleRevisions.set(selected.revision.reporting_revision_id, selected.revision);
    }
  }
  const adjustmentReceiptHistories = indexAdjustmentReceipts(ledger.adjustmentReceipts ?? []);
  for (const [position, adjustment] of (ledger.adjustments ?? []).entries()) {
    await yieldReportingBatch(position);
    const revision = eligibleRevisions.get(adjustment.adjusts_reporting_revision_id);
    if (!revision) continue;
    const current = currentAdjustmentReceipt(adjustment, adjustmentReceiptHistories);
    if (current && adjustmentReceiptMatches(current, adjustment, revision)) continue;
    // Accepted is a terminal leaf. If the seller's accepted evidence does not
    // match the independently recomputed adjustment, report the ledger as
    // non-definitive but never fork the receipt chain with a second root.
    if (current?.status === 'accepted') continue;

    let candidate = buildReportingAdjustmentReceipt(adjustment, revision, {
      ...(current?.status === 'rejected' ? { supersedesReportingReceiptId: current.reporting_receipt_id } : {}),
    });
    if (candidate.status === 'accepted') {
      const decision = options.evaluateAdjustment
        ? await callBeforeDeadline(
            signal => Promise.resolve(options.evaluateAdjustment!({ adjustment, revision, signal })),
            Math.min(Date.now() + adjustmentPolicyTimeoutMs, coordinated?.origin.readDeadline ?? Infinity),
            'ADJUSTMENT_POLICY_TIMEOUT',
            'reporting adjustment policy decision timed out'
          )
        : 'defer';
      if (decision === 'defer') continue;
      if (decision === 'reject') {
        candidate = { ...candidate, status: 'rejected', rejection_codes: ['ADJUSTMENT_POLICY_REJECTED'] };
      } else if (decision !== 'accept') {
        throw new ReportingReconciliationError(
          'ADJUSTMENT_POLICY_INVALID',
          'reporting adjustment policy decision is invalid'
        );
      }
    }
    if (
      current?.status === 'rejected' &&
      candidate.status === 'rejected' &&
      sameSha256(current.observed_adjustment_sha256, candidate.observed_adjustment_sha256) &&
      same(current.rejection_codes, candidate.rejection_codes)
    ) {
      continue;
    }

    const supersedes = current?.status === 'rejected' ? current.reporting_receipt_id : undefined;
    const checkpointKey = buildAdjustmentCheckpointKey(
      options.checkpointScope ?? 'ephemeral',
      ledger.accountId,
      adjustment,
      supersedes
    );
    let checkpoint = await options.checkpointStore?.getAdjustment?.(checkpointKey);
    if (!checkpoint || !adjustmentCheckpointMatches(checkpoint, adjustment, supersedes)) {
      checkpoint = {
        adjustmentReceipt: candidate,
        receiptSyncIdempotencyKey: generateIdempotencyKey(),
        contextFingerprint: adjustmentCheckpointFingerprint(adjustment, supersedes),
      };
      await options.checkpointStore?.putAdjustment?.(checkpointKey, checkpoint);
    }
    newAdjustmentReceipts.push(checkpoint.adjustmentReceipt);
    pendingAdjustmentSubmissions.push({
      receipt: checkpoint.adjustmentReceipt,
      idempotencyKey: checkpoint.receiptSyncIdempotencyKey,
    });
  }

  for (const submission of pendingSubmissions) {
    const receiptDeadline =
      coordinated?.origin.settlementDeadline ?? Date.now() + (options.ledgerLimits?.maxLoadMs ?? 60_000);
    await callReportingFinalization(
      options.client,
      signal =>
        options.client.syncReportingReceipts(
          {
            account: options.request.account,
            idempotency_key: submission.idempotencyKey,
            receipts: [submission.receipt],
          },
          { signal }
        ),
      receiptDeadline,
      'RECEIPT_WRITE_FAILED',
      'sync_reporting_receipts exceeded the reporting request deadline',
      response => {
        const results = response.status === 'completed' && Array.isArray(response.results) ? response.results : [];
        const result = results[0] as { result?: string; receipt?: ReportingReceipt } | undefined;
        const acknowledgedReceipt = result?.receipt;
        const withoutReceivedAt = (receipt: ReportingReceipt): Omit<ReportingReceipt, 'received_at'> => {
          const { received_at: _receivedAt, ...immutable } = receipt;
          return immutable;
        };
        if (
          results.length !== 1 ||
          !result ||
          !['recorded', 'unchanged'].includes(result.result ?? '') ||
          !acknowledgedReceipt ||
          !same(withoutReceivedAt(acknowledgedReceipt), withoutReceivedAt(submission.receipt))
        )
          throw new ReportingReconciliationError(
            'RECEIPT_WRITE_FAILED',
            'seller did not return one matching successful receipt acknowledgement'
          );
      }
    );
  }
  for (const submission of pendingAdjustmentSubmissions) {
    const receiptDeadline =
      coordinated?.origin.settlementDeadline ?? Date.now() + (options.ledgerLimits?.maxLoadMs ?? 60_000);
    await callReportingFinalization(
      options.client,
      signal =>
        options.client.syncReportingReceipts(
          {
            account: options.request.account,
            idempotency_key: submission.idempotencyKey,
            adjustment_receipts: [submission.receipt],
          },
          { signal }
        ),
      receiptDeadline,
      'RECEIPT_WRITE_FAILED',
      'sync_reporting_receipts exceeded the reporting adjustment receipt deadline',
      response => {
        const results = response.status === 'completed' && Array.isArray(response.results) ? response.results : [];
        const result = results[0] as { result?: string; adjustment_receipt?: ReportingAdjustmentReceipt } | undefined;
        const acknowledgedReceipt = result?.adjustment_receipt;
        const withoutReceivedAt = (
          receipt: ReportingAdjustmentReceipt
        ): Omit<ReportingAdjustmentReceipt, 'received_at'> => {
          const { received_at: _receivedAt, ...immutable } = receipt;
          return immutable;
        };
        if (
          results.length !== 1 ||
          !result ||
          !['recorded', 'unchanged'].includes(result.result ?? '') ||
          !acknowledgedReceipt ||
          !same(withoutReceivedAt(acknowledgedReceipt), withoutReceivedAt(submission.receipt))
        ) {
          throw new ReportingReconciliationError(
            'RECEIPT_WRITE_FAILED',
            'seller did not return one matching successful adjustment receipt acknowledgement'
          );
        }
      }
    );
  }
  if (pendingSubmissions.length || pendingAdjustmentSubmissions.length) {
    ledger = await loadReportingLedger(
      options.client,
      options.request,
      options.maxSnapshotRestarts,
      options.ledgerLimits,
      ledgerWalk
    );
    selectionIndex = indexReportingSelection(ledger);
  }

  // One clock for the whole run: planning, attestation and every timestamp the
  // buyer puts its name to come from here.
  const now = options.now ?? new Date();
  const consumerStatusChains = indexConsumerStatusChains(ledger.consumerStatuses ?? []);
  const evaluated = evaluateReportingLedgerWithConsumerStatusIndex(
    ledger,
    options.expectedPeriods,
    now,
    options.operationsContact,
    consumerStatusChains,
    selectionIndex
  );

  // rc.3 buyer duty: a current status is owed by `expected_at` plus the
  // seller's advertised recovery window — not merely before the scope closes.
  // That instant is a deadline, not a start time. A revision the seller lists
  // is read as soon as it is listed (`revisionReadTiming`), and what the read
  // established — `received` or `content_mismatch` — is posted then. A status
  // that asserts an absence, or a failed read, waits for the deadline: before
  // it the seller may still publish, and the buyer is still inside the
  // recovery window AdCP gives it to retry.
  // One budget across every revision this run. When it runs out the remaining
  // revisions are left unread rather than accused: `unreadable` says the seller
  // advertised bytes the buyer could not consume, and a buyer that stopped
  // reading to stay inside its own limit has not established that.
  const revisionBudgetMs = options.ledgerLimits?.maxLoadMs ?? 60_000;
  const revisionDeadline = coordinated?.origin.settlementDeadline ?? Date.now() + revisionBudgetMs;
  const readDeadline =
    coordinated?.origin.readDeadline ??
    (options.client.commitEmptyRevisions
      ? revisionDeadline -
        Math.min(EMPTY_REVISION_COMMIT_RESERVE_MS, revisionBudgetMs * EMPTY_REVISION_COMMIT_RESERVE_SHARE)
      : revisionDeadline);
  const plans = evaluated.consumerStatuses;
  const schedulingDeadline = () =>
    Math.min(revisionDeadline, Date.now() + Math.min(5_000, Math.max(1, Math.floor(revisionBudgetMs / 12))));
  let pendingStatusBatch: Awaited<ReturnType<typeof findPendingConsumerStatuses>> | undefined;
  if (options.pendingConsumerStatusStore && ledger.consumerStatuses?.length) {
    const keys = new Map<string, ReportingPendingConsumerStatusKey>();
    for (const plan of plans) {
      const key = pendingConsumerStatusKey(pendingConsumerStatusScope, ledger.accountId, plan);
      keys.set(canonical(key), key);
    }
    const confirmationDeadline = schedulingDeadline();
    try {
      pendingStatusBatch = await callBeforeDeadline(
        () =>
          findPendingConsumerStatuses(
            options.pendingConsumerStatusStore!,
            [...keys.values()],
            options.pendingStatusCursor
          ),
        confirmationDeadline,
        'LEDGER_LIMIT_EXCEEDED',
        'pending consumer status confirmation exceeded the reporting read deadline'
      );
    } catch (error) {
      if (!(error instanceof ReportingReconciliationError && error.code === 'LEDGER_LIMIT_EXCEEDED')) throw error;
    }
  }
  const attested: ReportingConsumerStatusPlanV1[] = [...plans];
  // Rotate the full backlog before reserving reads so each group follows
  // the cursor. The remaining work keeps overdue periods and unfinished
  // chains first within the rotation. Results keep the planned order.
  let readOrder = [...plans.keys()].sort((left, right) => {
    const leftPlan = plans[left]!;
    const rightPlan = plans[right]!;
    return (
      Number(rightPlan.overdue) - Number(leftPlan.overdue) ||
      Number(leftPlan.supersedesReportingStatusId !== undefined) -
        Number(rightPlan.supersedesReportingStatusId !== undefined) ||
      (leftPlan.deadline ?? leftPlan.period.end).localeCompare(rightPlan.deadline ?? rightPlan.period.end) ||
      leftPlan.period.start.localeCompare(rightPlan.period.start) ||
      leftPlan.deliveryConfigId.localeCompare(rightPlan.deliveryConfigId) ||
      leftPlan.deliveryConfigVersion - rightPlan.deliveryConfigVersion ||
      leftPlan.reportDefinitionId.localeCompare(rightPlan.reportDefinitionId)
    );
  });
  if (options.revisionReadAfter !== undefined) {
    const cursorIndex = readOrder.findIndex(index => plans[index]?.reportingRevisionId === options.revisionReadAfter);
    if (cursorIndex >= 0) {
      readOrder = [...readOrder.slice(cursorIndex + 1), ...readOrder.slice(0, cursorIndex + 1)];
    }
  }
  const priority = new Set<number>();
  if (options.revisionReadPriority !== undefined) {
    const retry = readOrder.find(index => plans[index]!.reportingRevisionId === options.revisionReadPriority);
    if (retry !== undefined) priority.add(retry);
  }
  const readable = readOrder.filter(index => {
    const plan = plans[index]!;
    return plan.requiresConsumption && plan.suppressed === undefined && (plan.overdue || readEarly);
  });
  const subdayPacing = new Set<number>();
  const overdueNeverPostedPacing = new Set<number>();
  for (const index of readable) {
    const expected = options.expectedPeriods?.[index];
    if (expected?.feedPurpose !== 'pacing') continue;
    const duration = Date.parse(expected.periodEnd) - Date.parse(expected.periodStart);
    if (!(duration > 0 && duration < DAY_MILLISECONDS)) continue;
    subdayPacing.add(index);
    const plan = plans[index]!;
    const { statement } = currentConsumerLeaf(consumerStatusChains, plan, plan.supersedesReportingStatusId);
    if (plan.overdue && plan.supersedesReportingStatusId === undefined && statement === undefined) {
      overdueNeverPostedPacing.add(index);
    }
  }

  // A failed read of this revision still needs a retry. A replacement revision
  // gets a first read of its own.
  // A local calendar day can be shorter or longer than 24 hours.
  const dailyObligations = new Set(
    ledger.obligations
      .filter(obligation => obligation.schedule?.period_duration === 'P1D')
      .map(obligation => obligation.reporting_obligation_id)
  );
  const daily: number[] = [];
  const firstReads: number[] = [];
  const unreadable: number[] = [];
  const integrity: number[] = [];
  for (const index of readable) {
    if (priority.has(index)) continue;
    const plan = plans[index]!;
    const { statement } = currentConsumerLeaf(consumerStatusChains, plan, plan.supersedesReportingStatusId);
    if (statement && statement.reporting_revision_id === plan.reportingRevisionId) {
      if (statement.consumer_status === 'unreadable') {
        unreadable.push(index);
        continue;
      }
      if (
        (statement.consumer_status === 'received' || statement.consumer_status === 'content_mismatch') &&
        statement.observed_revision_content_sha256
      ) {
        integrity.push(index);
        continue;
      }
    }
    firstReads.push(index);
    const duration = Date.parse(plan.period.end) - Date.parse(plan.period.start);
    if (
      duration === DAY_MILLISECONDS ||
      (plan.reportingObligationId && dailyObligations.has(plan.reportingObligationId))
    ) {
      daily.push(index);
    }
  }
  const turns = new Map<number, ReportingReadTurn>();
  const newest = newestReadOrder(firstReads, plans, options.revisionReadNewest);
  const savedPhase = (options.revisionReadRotation?.phase ?? 0) % REVISION_READ_CYCLE.length;
  if (REVISION_READ_CYCLE[savedPhase] === 'newest' && newest.length) {
    priority.add(newest[0]!);
    turns.set(newest[0]!, { phase: savedPhase, keepsOldestPosition: false });
  }
  const store = options.pendingConsumerStatusStore;
  const hasPendingDailyRead = async (plan: ReportingConsumerStatusPlanV1) => {
    const id = plan.reportingRevisionId;
    if (!id || !store) return false;
    const key = pendingConsumerStatusKey(pendingConsumerStatusScope, ledger.accountId, plan);
    // A failed hint cannot establish consumption. The mandatory pre-post
    // lookup and replay checks still run independently after attestation.
    const hint = await callBeforeDeadline(
      () => store.get(key),
      Math.min(readDeadline, schedulingDeadline()),
      'LEDGER_LIMIT_EXCEEDED',
      'daily scheduling lookup exceeded the read deadline'
    ).catch(() => undefined);
    const statement = hint?.statement;
    return (
      statement?.reporting_revision_id === id &&
      (statement.consumer_status === 'received' || statement.consumer_status === 'content_mismatch') &&
      typeof statement.observed_revision_content_sha256 === 'string' &&
      sameSha256(
        statement.observed_revision_content_sha256,
        selectionIndex.revisionsById.get(id)?.revision_content_sha256
      )
    );
  };
  let budgetExhausted = false;
  const orderRemainingReads = async () => {
    const unscheduledDaily = daily.filter(index => !priority.has(index));
    const opening =
      !store || options.revisionReadPriorityOnly || budgetExhausted || Date.now() >= readDeadline
        ? unscheduledDaily.slice(0, DAILY_OPENING_READS)
        : await dailyReadSlots(unscheduledDaily, plans, now, hasPendingDailyRead);
    // Give daily reports the opening pair, then keep the cursor order within
    // each queue. Either queue can use the remaining turns once the other drains.
    const overdueFirst = (indexes: readonly number[]) =>
      [...indexes].sort((left, right) => Number(plans[right]!.overdue) - Number(plans[left]!.overdue));
    const oldestFirst = (indexes: readonly number[]) =>
      overdueFirst(interleaveFirstReads(indexes, subdayPacing, overdueNeverPostedPacing));
    const unscheduled = firstReads.filter(index => !priority.has(index));
    assignReadTurns(
      {
        backlog: [...opening, ...oldestFirst(unscheduled.filter(index => !opening.includes(index)))],
        overdue: overdueFirst(unscheduled),
        unreadable: rotatedReadOrder(unreadable, plans, options.revisionReadRotation?.unreadableAfter),
        integrity: rotatedReadOrder(integrity, plans, options.revisionReadRotation?.integrityAfter),
        newest,
      },
      turns,
      turns.size ? savedPhase + 1 : savedPhase
    );
    for (const index of turns.keys()) priority.add(index);
    return [...priority, ...readOrder.filter(index => !priority.has(index))];
  };
  let oldestRead = options.revisionReadAfter;
  let newestRead = options.revisionReadNewest;
  let rotation = options.revisionReadRotation;
  const takeTurn = (index: number) => {
    const turn = turns.get(index);
    if (!turn) return;
    const plan = plans[index]!;
    const slot = REVISION_READ_CYCLE[turn.phase];
    rotation = {
      ...rotation,
      phase: (turn.phase + 1) % REVISION_READ_CYCLE.length,
      ...(slot === 'unreadable' ? { unreadableAfter: readPositionOf(plan) } : {}),
      ...(slot === 'integrity' ? { integrityAfter: readPositionOf(plan) } : {}),
    };
    if (slot === 'newest') newestRead = plan.reportingRevisionId;
    else if ((slot === 'backlog' || slot === 'overdue') && !turn.keepsOldestPosition) {
      oldestRead = plan.reportingRevisionId;
    }
  };
  let scheduled = [...priority];
  let priorityRead = false;
  const emptyCommits = options.client.commitEmptyRevisions
    ? emptyRevisionCommitQueue(
        options.client.commitEmptyRevisions.bind(options.client),
        ledger,
        selectionIndex,
        plans,
        attested,
        revisionDeadline
      )
    : undefined;
  const flushAtReadCutoff = async () => {
    if (emptyCommits?.pending() && (budgetExhausted || Date.now() >= readDeadline)) await emptyCommits.flush();
  };
  for (let position = 0; position < plans.length; position++) {
    await flushAtReadCutoff();
    if (position === scheduled.length) scheduled = await orderRemainingReads();
    const index = scheduled[position]!;
    await yieldReportingBatch(position);
    await flushAtReadCutoff();
    const plan = plans[index]!;
    if (!plan.overdue && !(readEarly && plan.requiresConsumption)) continue;
    // A plan suppressed before attestation is not going to be posted whatever
    // the read says, so reading would only spend the shared budget that later
    // revisions need. `unchanged` is deliberately *not* decided before
    // attestation — that comparison includes the recomputed digest, which is
    // how a revision rewritten under a stable id gets caught.
    if (plan.suppressed !== undefined) continue;
    if (priorityRead && plan.requiresConsumption) {
      attested[index] = {
        ...plan,
        suppressed: 'deferred',
        reason: suppressionReason('deferred', plan.reason),
      };
      continue;
    }
    if (budgetExhausted || (plan.requiresConsumption && Date.now() >= readDeadline)) {
      attested[index] = plan.requiresConsumption
        ? {
            ...plan,
            suppressed: 'local_budget_exhausted' as const,
            reason: suppressionReason('local_budget_exhausted', plan.reason),
          }
        : plan;
      continue;
    }
    const candidate = emptyCommits?.candidate(plan);
    if (!candidate && emptyCommits?.pending()) await emptyCommits.flush();
    const next = await attestConsumerStatusPlan(
      plan,
      ledger,
      consumerStatusChains,
      options,
      readDeadline,
      now,
      !!candidate,
      () => takeTurn(index)
    );
    if (
      options.revisionReadPriorityOnly === true &&
      plan.reportingRevisionId === options.revisionReadPriority &&
      plan.requiresConsumption
    ) {
      priorityRead = true;
    }
    // A per-revision page or record limit is that revision's problem alone;
    // only the shared wall-clock budget carries across unrelated revisions.
    if (next.suppressed === 'local_budget_exhausted' && next.budgetScope === 'run') budgetExhausted = true;
    const { budgetScope: _scope, ...carried } = next;
    attested[index] = carried.overdue || carried.suppressed !== undefined ? carried : withheldUntilDeadline(carried);
    if (candidate && emptyCommits && carried.consumerStatus === 'received' && isConsumedRevisionStatement(carried)) {
      coordinated?.reserveEmpty(
        `${candidate.obligation.reporting_obligation_id}:${candidate.revision.reporting_revision_id}`
      );
      if (emptyCommits.enqueue(index, candidate)) await emptyCommits.flush();
    }
    await flushAtReadCutoff();
  }
  if (emptyCommits?.pending()) await emptyCommits.flush();
  let consumerStatusPending = coordinated ? await readReportingConsumerStatusPending(options) : undefined;
  await coordinated?.drain();
  coordinated?.assertSettled();
  const consumerStatuses = attested;
  // Whether a plan is posted this run: every overdue plan, and before the
  // deadline only a completed read of a revision the seller listed.
  const postsNow = (plan: ReportingConsumerStatusPlanV1): boolean =>
    plan.overdue || (readEarly && isConsumedRevisionStatement(plan));
  const postedConsumerStatuses: ReportingConsumerStatusPlanV1[] = [];
  const failedConsumerStatuses: ReportingReconciliationResult['failedConsumerStatuses'] = [];
  const confirmed: Array<{
    key: ReportingPendingConsumerStatusKey;
    pending: ReportingPendingConsumerStatus;
  }> = [];
  const conflictingChains = new Set<string>();
  if (pendingStatusBatch?.entries.length) {
    const recordedById = new Map((ledger.consumerStatuses ?? []).map(status => [status.reporting_status_id, status]));
    const plansByChain = new Map(
      consumerStatuses.map(plan => [
        canonical(pendingConsumerStatusKey(pendingConsumerStatusScope, ledger.accountId, plan)),
        plan,
      ])
    );
    for (const { key, pending } of pendingStatusBatch.entries) {
      const chain = canonical(key);
      const plan = plansByChain.get(chain);
      if (!plan) continue;
      const statusId = pending.statement.reporting_status_id;
      if (typeof statusId !== 'string') continue;
      const recorded = recordedById.get(statusId);
      if (!recorded) continue;
      if (sameRecordedConsumerStatus(pending.statement, recorded)) {
        confirmed.push({ key, pending });
      } else {
        conflictingChains.add(chain);
        failedConsumerStatuses.push({
          plan,
          reportingStatusId: statusId,
          errors: [
            {
              code: 'CONSUMER_STATUS_CONTENT_CONFLICT',
              message: 'seller recorded different content for the pending reporting status ID',
            },
          ],
        });
      }
    }
  }
  // `batch_identity`: "A batch MUST contain at most one statement for each
  // logical chain ... sellers reject every duplicate-chain entry in that batch
  // without evaluating their supersession order." Two expected periods can
  // differ on fields the chain key does not carry (destination, feed purpose,
  // coverage) and still collapse onto one chain, so posting both guarantees
  // that neither lands — every run, forever.
  // A missing poster is a reason for silence exactly as a missing reader is.
  // Without this the plan comes back live, due and unsuppressed while going
  // nowhere — the one no-op an adopter has no way to see.
  if (!options.client.syncReportingStatus) {
    for (const [index, plan] of consumerStatuses.entries()) {
      if (!postsNow(plan) || plan.suppressed !== undefined) continue;
      consumerStatuses[index] = {
        ...plan,
        suppressed: 'posting_unavailable',
        reason: suppressionReason('posting_unavailable', plan.reason),
      };
    }
  }
  const owed: ReportingConsumerStatusPlanV1[] = [];
  const claimedChains = new Set<string>();
  for (const plan of consumerStatuses) {
    if (conflictingChains.has(canonical(pendingConsumerStatusKey(pendingConsumerStatusScope, ledger.accountId, plan))))
      continue;
    if (!postsNow(plan) || plan.suppressed !== undefined) continue;
    const chain = canonical(pendingConsumerStatusKey(pendingConsumerStatusScope, ledger.accountId, plan));
    if (claimedChains.has(chain)) {
      failedConsumerStatuses.push({
        plan,
        errors: [
          {
            code: 'DUPLICATE_STATUS_CHAIN',
            message:
              'two expected periods resolve to one consumer-status chain; a batch may carry at most one statement per chain',
          },
        ],
      });
      continue;
    }
    claimedChains.add(chain);
    owed.push(plan);
  }
  if (owed.length > 0 && options.client.syncReportingStatus) {
    for (let offset = 0; offset < owed.length; offset += CONSUMER_STATUS_BATCH_MAX) {
      const batch = owed.slice(offset, offset + CONSUMER_STATUS_BATCH_MAX);
      const deadline =
        coordinated?.origin.settlementDeadline ?? Date.now() + (options.ledgerLimits?.maxLoadMs ?? 60_000);
      // A statement already built for this exact claim is replayed verbatim.
      // Rebuilding it would re-derive `status_as_of` from the buyer's clock,
      // and a body that changed under a stable claim is what turns a retry into
      // an idempotency conflict.
      const wireStatuses: Record<string, unknown>[] = [];
      const postedPending: ReportingPendingConsumerStatus[] = [];
      // Parallel to `wireStatuses`: the plan each one actually carries, which
      // is not always the freshly re-planned object.
      const posted: ReportingConsumerStatusPlanV1[] = [];
      for (const plan of batch) {
        const key = pendingConsumerStatusKey(pendingConsumerStatusScope, ledger.accountId, plan);
        const fingerprint = consumerStatusClaimFingerprint(plan);
        const pending = await options.pendingConsumerStatusStore?.get(key);
        // A stored blob is durable state from an earlier process. Replaying it
        // unchecked would bypass every guard in `wireConsumerStatus` and post
        // whatever the store happens to hold, so it is re-verified against the
        // plan it stands in for. The posted record also takes the replayed
        // body's `status_as_of`, so the result reports what went on the wire
        // rather than the instant this run happened to re-derive.
        if (pending && pending.claimFingerprint === fingerprint && replayMatchesPlan(pending.statement, plan, now)) {
          wireStatuses.push(pending.statement);
          postedPending.push(pending);
          // The replayed values, not the freshly re-planned ones: reporting the
          // recomputed digest while the wire carried the stored one made the
          // result lie about what it posted.
          posted.push({
            ...plan,
            statusAsOf: String(pending.statement.status_as_of),
            ...(typeof pending.statement.observed_revision_content_sha256 === 'string'
              ? { observedRevisionContentSha256: pending.statement.observed_revision_content_sha256 }
              : {}),
          });
          continue;
        }
        const statement = wireConsumerStatus(plan);
        const pendingValue = { statement, claimFingerprint: fingerprint };
        await options.pendingConsumerStatusStore?.put(key, pendingValue);
        wireStatuses.push(statement);
        postedPending.push(pendingValue);
        posted.push(plan);
      }
      // A batch that fails is recorded and ends the loop rather than thrown.
      // Throwing from the second batch discarded the record of everything the
      // first one had already appended — statements that are durably the
      // caller's current leaves whether or not this function returns.
      const failuresBeforeBatch = failedConsumerStatuses.length;
      try {
        await callReportingFinalization(
          options.client,
          signal =>
            options.client.syncReportingStatus!(
              {
                ...(options.request.account ? { account: options.request.account } : {}),
                idempotency_key: consumerStatusBatchKey(wireStatuses),
                statuses: wireStatuses,
              },
              { signal }
            ),
          deadline,
          'CONSUMER_STATUS_WRITE_FAILED',
          'sync_reporting_status exceeded the reporting request deadline',
          response => {
            const results = Array.isArray(response.results) ? response.results : [];
            if (response.status !== 'completed' || results.length !== batch.length) {
              throw new ReportingReconciliationError(
                'CONSUMER_STATUS_WRITE_FAILED',
                'seller did not return one result per submitted consumer status'
              );
            }
            // Partial success: each status is independent, so a failed sibling must
            // not be reported as posted and must not discard its successful peers.
            // A rejection is carried out with its errors rather than dropped — a
            // buyer that silently loses one believes it discharged a duty it did not.
            posted.forEach((plan, index) => {
              const result = results[index] as
                | {
                    result?: string;
                    reporting_status_id?: unknown;
                    consumer_status?: ReportingConsumerStatus;
                    errors?: unknown;
                  }
                | undefined;
              if (
                result &&
                ['recorded', 'unchanged'].includes(result.result ?? '') &&
                result.consumer_status &&
                sameRecordedConsumerStatus(wireStatuses[index]!, result.consumer_status) &&
                (!Array.isArray(result.errors) || result.errors.length === 0) &&
                normalizedInstant(result.consumer_status.recorded_at) !== undefined
              ) {
                postedConsumerStatuses.push(plan);
                // Confirmed durable at the seller, so it is no longer pending. A
                // failure deliberately leaves it, because the next run must retry
                // that exact statement rather than mint a competing one.
                confirmed.push({
                  key: pendingConsumerStatusKey(pendingConsumerStatusScope, ledger.accountId, plan),
                  pending: postedPending[index]!,
                });
                return;
              }
              failedConsumerStatuses.push({
                plan,
                ...(typeof result?.reporting_status_id === 'string'
                  ? { reportingStatusId: result.reporting_status_id }
                  : typeof result?.consumer_status?.reporting_status_id === 'string'
                    ? { reportingStatusId: result.consumer_status.reporting_status_id }
                    : {}),
                // Bounded: seller objects of arbitrary size and shape that land
                // wherever the adopter logs its reconciliation result.
                errors:
                  Array.isArray(result?.errors) && result.errors.length > 0
                    ? result.errors.slice(0, 16)
                    : [
                        {
                          code: 'CONSUMER_STATUS_CONTENT_CONFLICT',
                          message: 'seller did not acknowledge the exact submitted reporting status',
                        },
                      ],
              });
            });
            if (coordinated && failedConsumerStatuses.length > failuresBeforeBatch)
              throw new ReportingReconciliationError(
                'CONSUMER_STATUS_CONTENT_CONFLICT',
                'seller did not acknowledge every submitted reporting status'
              );
          }
        );
      } catch (error) {
        if (failedConsumerStatuses.length === failuresBeforeBatch)
          recordConsumerStatusBatchFailure(
            failedConsumerStatuses,
            posted.length === batch.length ? posted : batch,
            boundedDiagnostic(error instanceof Error ? error.message : 'sync_reporting_status failed')
          );
        break;
      }
    }
  }

  for (const { key, pending } of confirmed) await options.pendingConsumerStatusStore?.clear(key, pending);

  if (!coordinated) consumerStatusPending = await readReportingConsumerStatusPending(options);

  return {
    ...evaluated,
    consumerStatuses,
    ...(pendingStatusBatch?.cursor ? { pendingStatusCursor: pendingStatusBatch.cursor } : {}),
    ...(oldestRead !== undefined ? { revisionReadAfter: oldestRead } : {}),
    ...(newestRead !== undefined ? { revisionReadNewest: newestRead } : {}),
    ...(rotation ? { revisionReadRotation: rotation } : {}),
    submittedReceipts: newReceipts,
    submittedAdjustmentReceipts: newAdjustmentReceipts,
    postedConsumerStatuses,
    failedConsumerStatuses,
    ...(consumerStatusPending !== undefined ? { consumerStatusPending } : {}),
  };
}

function emptyRevisionCommitQueue(
  commit: NonNullable<ReportingReconciliationClient['commitEmptyRevisions']>,
  ledger: ReportingLedger,
  selection: ReportingSelectionIndex,
  plans: ReportingConsumerStatusPlanV1[],
  attested: ReportingConsumerStatusPlanV1[],
  deadline: number
) {
  const obligations = new Map(ledger.obligations.map(item => [item.reporting_obligation_id, item]));
  const excluded = new Set<string>();
  for (const revision of ledger.revisions) {
    if (revision.supersedes_reporting_revision_id) excluded.add(revision.supersedes_reporting_revision_id);
  }
  const seen = new Set<string>();
  for (const { reportingRevisionId: id } of plans) {
    if (!id) continue;
    if (seen.has(id)) excluded.add(id);
    seen.add(id);
  }
  type Entry = Parameters<typeof commit>[0][number];
  const batch = new Map<number, Entry>();
  return {
    candidate(plan: ReportingConsumerStatusPlanV1): Entry | undefined {
      const id = plan.reportingRevisionId;
      if (!plan.requiresConsumption || plan.consumerStatus !== 'received' || !id || excluded.has(id)) return;
      const revision = selection.revisionsById.get(id);
      const obligation = plan.reportingObligationId && obligations.get(plan.reportingObligationId);
      if (!obligation || revision?.row_count !== 0 || revision.supersedes_reporting_revision_id) return;
      if (!revision.revision_content_sha256) return;
      return { revision, obligation };
    },
    pending: () => batch.size > 0,
    enqueue(index: number, entry: Entry) {
      batch.set(index, entry);
      return batch.size === EMPTY_REVISION_COMMIT_BATCH_MAX;
    },
    async flush() {
      let results: Awaited<ReturnType<typeof commit>> | undefined;
      let expired = false;
      try {
        results = await callBeforeDeadline(
          signal => commit([...batch.values()], { signal }),
          deadline,
          'EMPTY_REVISION_COMMIT_DEADLINE',
          'empty revision commit exceeded the reporting read deadline'
        );
        expired = Date.now() >= deadline;
      } catch (error) {
        expired = error instanceof ReportingReconciliationError && error.code === 'EMPTY_REVISION_COMMIT_DEADLINE';
      }
      for (const index of batch.keys()) {
        const result = results?.get?.(plans[index]!.reportingRevisionId!);
        if (!expired && (result === 'committed' || result === 'already_committed')) {
          attested[index] = { ...attested[index]!, emptyRevisionCommit: result };
          continue;
        }
        attested[index] = {
          ...plans[index]!,
          emptyRevisionCommit: expired || result === 'deferred' ? 'deferred' : 'failed',
          suppressed: expired ? 'local_budget_exhausted' : 'deferred',
          reason: expired
            ? suppressionReason('local_budget_exhausted', plans[index]!.reason)
            : result === 'deferred'
              ? 'not posted: the buyer deferred the empty revision commit'
              : 'not posted: the empty revision commit failed or returned no valid result',
        };
      }
      batch.clear();
    },
  };
}

/** Evidence that the buyer itself read the exact revision the seller requires. */
interface ConsumedReportingRevisionV1 {
  /** SHA-256 of RFC 8785 JCS over the binding object, recomputed locally. */
  digest: string;
  /** When this consumer finished consuming it — buyer-attributed arrival evidence. */
  consumedAt: string;
  rowCount: number;
  /** The complete ordered row sequence, concatenated across every cursor page. */
  rows: readonly unknown[];
}

interface UnconsumableReportingRevisionV1 {
  failureCode: NonNullable<ReportingConsumerStatusPlanV1['failureCode']>;
  detail: string;
}

/**
 * The buyer ran out of its own budget. Not a seller failure and therefore not
 * a `failure_code` — the caller stays silent for this revision this run.
 *
 * The scope matters. `run` is the wall-clock budget, which is genuinely shared,
 * so nothing after it can succeed either and the loop stops. `revision` is a
 * per-revision page or record limit, or a deferred local read, that resets on
 * the next call: latching on it would let one pathologically paginating or
 * repeatedly deferred revision starve every revision ordered after it, run
 * after run, without a single read being attempted.
 */
interface ExhaustedReportingReadBudgetV1 {
  budgetExhausted: 'run' | 'revision';
}

/**
 * Complete a planned `received` / `content_mismatch` by actually consuming the
 * revision, or downgrade it to the `unreadable` it turned out to be.
 *
 * Nothing here trusts the ledger's own `revision_content_sha256`: the whole
 * evidentiary value of `observed_revision_content_sha256` is that the consumer
 * recomputed it. A revision the buyer cannot read is `unreadable`, and one
 * whose bytes do not hash to what the seller published is
 * `unreadable`/`integrity_mismatch` — not a `content_mismatch`, because a
 * `content_mismatch` has to name the exact bytes it disagrees with.
 */
async function attestConsumerStatusPlan(
  plan: ReportingConsumerStatusPlanV1,
  ledger: ReportingLedger,
  consumerStatusChains: ConsumerStatusChainIndex,
  options: ReconcileReportingOptions,
  deadline: number,
  now: Date,
  deferEmptyCommit: boolean,
  onReadStart: () => void
): Promise<AttestedConsumerStatusPlan> {
  if (!plan.requiresConsumption || !plan.reportingRevisionId) return plan;
  if (!options.client.getMediaBuyDelivery) {
    return {
      ...plan,
      suppressed: 'consumption_unavailable',
      reason: suppressionReason('consumption_unavailable', plan.reason),
    };
  }

  const outcome = await consumeReportingRevision(
    options,
    plan.reportingRevisionId,
    plan.reportingObligationId
      ? {
          reportingObligationId: plan.reportingObligationId,
          deliveryConfigId: plan.deliveryConfigId,
          deliveryConfigVersion: plan.deliveryConfigVersion,
        }
      : undefined,
    deadline,
    now,
    deferEmptyCommit,
    onReadStart
  );
  const leaf = currentConsumerLeaf(consumerStatusChains, plan, plan.supersedesReportingStatusId);

  if ('budgetExhausted' in outcome) {
    return {
      ...plan,
      suppressed: 'local_budget_exhausted',
      reason: suppressionReason('local_budget_exhausted', plan.reason),
      budgetScope: outcome.budgetExhausted,
    };
  }

  if ('failureCode' in outcome) {
    return withSuppression(
      {
        ...plan,
        consumerStatus: 'unreadable',
        failureCode: outcome.failureCode,
        mismatchCode: undefined,
        observedRevisionContentSha256: undefined,
        requiresConsumption: false,
        statusAsOf: latestInstant([now.toISOString(), plan.statusAsOfFloor]) ?? plan.statusAsOfFloor,
        reason: outcome.detail,
      },
      leaf
    );
  }

  // The ledger's declared digest and the recomputed one must agree. When they
  // do not, the buyer cannot say which bytes the seller currently requires, so
  // it reports the integrity failure rather than picking one.
  const declared = ledger.revisions.find(
    revision => revision.reporting_revision_id === plan.reportingRevisionId
  )?.revision_content_sha256;
  if (
    (deferEmptyCommit && outcome.rowCount !== 0) ||
    (declared !== undefined && !sameSha256(outcome.digest, declared))
  ) {
    return withSuppression(
      {
        ...plan,
        consumerStatus: 'unreadable',
        failureCode: 'integrity_mismatch',
        mismatchCode: undefined,
        observedRevisionContentSha256: undefined,
        requiresConsumption: false,
        statusAsOf: latestInstant([outcome.consumedAt, plan.statusAsOfFloor]) ?? plan.statusAsOfFloor,
        reason: 'the consumed rows do not hash to the revision_content_sha256 the ledger declares',
      },
      leaf
    );
  }

  // Now that rows are in hand, re-run detection with the row evidence the
  // planner could not have. Four of the six codes are row-level predicates, so
  // without this pass they are unreachable through the reconciler no matter
  // what the seller published.
  const expected = options.expectedPeriods.find(
    candidate =>
      candidate.deliveryConfigId === plan.deliveryConfigId &&
      candidate.deliveryConfigVersion === plan.deliveryConfigVersion &&
      candidate.reportDefinitionId === plan.reportDefinitionId &&
      sameInstant(candidate.periodStart, plan.period.start) &&
      sameInstant(candidate.periodEnd, plan.period.end)
  );
  const obligation = ledger.obligations.find(
    candidate => candidate.reporting_obligation_id === plan.reportingObligationId
  );
  const revision = ledger.revisions.find(candidate => candidate.reporting_revision_id === plan.reportingRevisionId);
  const mismatch =
    expected && obligation && revision
      ? detectReportingContentMismatch(
          contractFactsFor(obligation, expected),
          revision,
          rowEvidenceFor(contractFactsFor(obligation, expected), revision, outcome.rows)
        )
      : undefined;

  return withSuppression(
    {
      ...plan,
      consumerStatus: mismatch ? 'content_mismatch' : 'received',
      mismatchCode: mismatch?.mismatchCode,
      observedRevisionContentSha256: outcome.digest,
      requiresConsumption: false,
      // `status_as_of` is when the revision became consumable to *this*
      // consumer, floored by the superseded leaf so the chain never moves
      // backwards.
      statusAsOf: latestInstant([outcome.consumedAt, plan.statusAsOfFloor]) ?? plan.statusAsOfFloor,
      reason: mismatch?.detail ?? 'the exact revision content was consumed and honors every frozen contract fact',
    },
    leaf
  );
}

/**
 * A plan plus the internal note of *which* budget ran out, so the caller can
 * tell a shared wall-clock budget from a per-revision page limit. Stripped
 * before the plan reaches the result: it is loop bookkeeping, not a claim.
 */
type AttestedConsumerStatusPlan = ReportingConsumerStatusPlanV1 & { budgetScope?: 'run' | 'revision' };

/** Re-apply the unchanged/undisclosed test after a plan's meaning has changed. */
function withSuppression(plan: ReportingConsumerStatusPlanV1, leaf: ConsumerStatusLeaf): ReportingConsumerStatusPlanV1 {
  const suppressed = consumerStatusSuppression(plan, leaf);
  if (suppressed) return { ...plan, suppressed, reason: suppressionReason(suppressed, plan.reason) };
  const { suppressed: _cleared, ...unsuppressed } = plan;
  return unsuppressed;
}

/**
 * Whether a plan records a completed read of a listed revision: `received` or
 * `content_mismatch`, with the digest the buyer recomputed from the rows.
 */
function isConsumedRevisionStatement(plan: ReportingConsumerStatusPlanV1): boolean {
  return (
    (plan.consumerStatus === 'received' || plan.consumerStatus === 'content_mismatch') &&
    !plan.requiresConsumption &&
    typeof plan.observedRevisionContentSha256 === 'string'
  );
}

/**
 * Carry, without posting, a read made before the period's deadline that did
 * not complete.
 *
 * `buyer_duty` asks for a failed consumption to be reported "promptly after its
 * bounded retry/give-up window expires", and has a still-retrying buyer post
 * `unreadable` "by the deadline". The window AdCP gives the buyer to recover is
 * `automated_recovery_window_seconds`, so before the deadline the failure stays
 * on the plan: the next reconcile reads again, and `unreadable` is posted only
 * once the deadline has passed. A revision read right after it was listed is
 * the read most likely to fail transiently, and posting that failure would
 * accuse the seller of a fault the buyer's own retry is about to clear.
 */
function withheldUntilDeadline(plan: ReportingConsumerStatusPlanV1): ReportingConsumerStatusPlanV1 {
  if (isConsumedRevisionStatement(plan)) return plan;
  return {
    ...plan,
    reason: `not posted before the consumer-status deadline${plan.deadline ? ` ${plan.deadline}` : ''}: ${plan.reason}; the read is retried on every reconcile, and unreadable is posted once the deadline passes`,
  };
}

/**
 * Page every row of one exact revision and recompute its Core binding digest.
 *
 * `reporting_revision_binding` repeats on every page and binds "the complete
 * ordered reporting_rows sequence obtained by concatenating every cursor page",
 * so the digest is only meaningful once the last page is in hand.
 */
async function consumeReportingRevision(
  options: ReconcileReportingOptions,
  reportingRevisionId: string,
  reportingObligation: ReportingRevisionReadObligation | undefined,
  deadline: number,
  now: Date,
  deferEmptyCommit: boolean,
  onReadStart: () => void
): Promise<ConsumedReportingRevisionV1 | UnconsumableReportingRevisionV1 | ExhaustedReportingReadBudgetV1> {
  const read = options.client.getMediaBuyDelivery!;
  const maxPages = options.ledgerLimits?.maxPages ?? 1_000;
  const maxRows = options.ledgerLimits?.maxRevisionRows ?? 100_000;
  const maxBytes = options.ledgerLimits?.maxRevisionBytes ?? MAX_CONSUMED_REVISION_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1_048_576 || maxBytes > 256 * 1024 * 1024) {
    throw new TypeError('maxRevisionBytes must be an integer from 1048576 through 268435456');
  }
  const rows: unknown[] = [];
  let bytes = 0;
  let totalCount: number | undefined;
  const seenCursors = new Set<string>();
  let binding:
    | {
        reporting_revision_id?: string;
        row_count?: number;
        control_totals?: ReportingControlTotal[];
        content_sha256?: string;
      }
    | undefined;
  let cursor: string | undefined;
  let pages = 0;

  try {
    do {
      pages += 1;
      if (pages > maxPages) return { budgetExhausted: 'revision' };
      const response = await callBeforeDeadline(
        signal => {
          onReadStart();
          return read(
            {
              ...(options.request.account ? { account: options.request.account } : {}),
              reporting_revision_id: reportingRevisionId,
              pagination: { max_results: reportingMaxPageSize(), ...(cursor ? { cursor } : {}) },
            },
            {
              signal,
              ...(reportingObligation ? { reportingObligation: { ...reportingObligation } } : {}),
              ...(deferEmptyCommit ? { deferEmptyCommit: true } : {}),
            }
          );
        },
        deadline,
        'CONSUMER_STATUS_READ_FAILED',
        'get_media_buy_delivery exceeded the reporting request deadline'
      );
      if (response.status !== undefined && response.status !== 'completed') {
        return { failureCode: 'reader_incompatible', detail: 'the exact-revision read did not complete' };
      }
      const page = response.reporting_revision_binding;
      if (
        !page ||
        page.reporting_revision_id !== reportingRevisionId ||
        typeof page.content_sha256 !== 'string' ||
        typeof page.row_count !== 'number' ||
        !Array.isArray(page.control_totals)
      ) {
        return {
          failureCode: 'reader_incompatible',
          detail: 'the seller did not return a reporting_revision_binding for the exact revision requested',
        };
      }
      if (binding && !same(binding, page)) {
        return { failureCode: 'integrity_mismatch', detail: 'the revision binding changed between cursor pages' };
      }
      binding = page;
      if (typeof response.pagination?.total_count === 'number') totalCount = response.pagination.total_count;
      // Bounded by size as well as by count: 100,000 rows is a count budget a
      // ten-kilobyte row walks straight through, and everything here is
      // accumulated in memory and then serialized again by `canonicalize`.
      for (const row of response.reporting_rows ?? []) {
        rows.push(row);
        const sized = approximateRowBytes(row);
        if (sized === TOO_DEEP_TO_SIZE) {
          // A 147-byte row nested seventy deep used to suppress the whole
          // period, which let an under-delivering seller escape a
          // `content_mismatch` permanently for the price of one strange row.
          return {
            failureCode: 'reader_incompatible',
            detail: 'a revision row nests deeper than this reader will walk',
          };
        }
        if (sized === undefined) {
          // Breadth, by contrast, is the buyer's own walk bound: a retail-media
          // row carrying a per-SKU breakdown is entirely conformant.
          return { budgetExhausted: 'revision' };
        }
        bytes += sized;
        if (rows.length > maxRows || bytes > maxBytes) {
          return { budgetExhausted: 'revision' };
        }
      }
      if (response.pagination?.has_more) {
        const next = response.pagination.cursor;
        if (
          typeof next !== 'string' ||
          next.length === 0 ||
          Buffer.byteLength(next, 'utf8') > 16 * 1024 ||
          seenCursors.has(next)
        ) {
          return { failureCode: 'transport_failed', detail: 'revision row pagination did not advance' };
        }
        seenCursors.add(next);
        cursor = next;
      } else {
        cursor = undefined;
      }
    } while (cursor);
  } catch (error) {
    // The reconciler's own deadline is not the seller's fault; anything else is
    // a read that genuinely failed. Either way the provider's error body stays
    // out of the diagnostic: it is untrusted text, and the wire carries a
    // closed `failure_code` precisely so agents dispatch on the code.
    if (error instanceof ReportingReconciliationError && error.code === 'CONSUMER_STATUS_READ_FAILED') {
      return { budgetExhausted: 'run' };
    }
    if (isReportingRevisionReadDeferredError(error)) {
      return { budgetExhausted: 'revision' };
    }
    // Opt-in: the consumer read the content and rejected it. Only the closed
    // code goes on the wire; the consumer's own `reason` stays in the local
    // diagnostic, bounded, and its `message` and `cause` are never read.
    if (isReportingRevisionContentRejectedError(error) && REVISION_CONTENT_REJECTION_CODES.has(error.failureCode)) {
      const reason = boundedDiagnostic(error.reason);
      return {
        failureCode: error.failureCode,
        detail: reason
          ? `the consumer rejected the exact revision content: ${reason}`
          : 'the consumer rejected the exact revision content',
      };
    }
    return { failureCode: 'transport_failed', detail: 'the exact-revision read failed before the rows were complete' };
  }

  // The run's own clock, not a second one: `options.now` is where every other
  // instant in this reconcile comes from, and a statement dated off a different
  // clock cannot be reasoned about against the leaf it supersedes.
  const consumedAt = now.toISOString();
  if (!binding) {
    return { failureCode: 'reader_incompatible', detail: 'the exact-revision read returned no binding' };
  }
  if (totalCount !== undefined && totalCount !== binding.row_count) {
    return {
      failureCode: 'integrity_mismatch',
      detail: `the read declares ${totalCount} total rows and the binding declares ${binding.row_count}`,
    };
  }
  if (rows.length !== binding.row_count) {
    return {
      failureCode: 'integrity_mismatch',
      detail: `the revision declares ${binding.row_count} rows and the read returned ${rows.length}`,
    };
  }
  let digest: string;
  try {
    // Inside the guard: `canonicalize` builds the whole binding object as one
    // string, and a `RangeError` escaping here would abort `reconcileReporting`
    // outright, discarding receipts and statuses this run already appended.
    digest = createHash('sha256')
      .update(
        canonicalize({
          reporting_revision_id: reportingRevisionId,
          row_count: binding.row_count,
          control_totals: binding.control_totals,
          reporting_rows: rows,
        }),
        'utf8'
      )
      .digest('hex');
  } catch (error) {
    // Never rethrow. The only caller does not catch, so an escape here aborts
    // `reconcileReporting` after it has already synced receipts — losing the
    // caller's record of durable work, which is the hazard this guard exists
    // for. And the trigger is wire-reachable: `JSON.parse('1e999')` is
    // `Infinity`, which `canonicalize` rejects, so one seller-supplied number
    // is enough.
    //
    // A `RangeError` is a size failure — the canonical string exceeding the
    // engine's limit, or a nesting depth exceeding the stack — so it is the
    // buyer's own ceiling and stays silent. Anything else is content this
    // reader cannot digest, which is what `reader_incompatible` names.
    if (error instanceof RangeError) return { budgetExhausted: 'revision' };
    // The message is this SDK's own canonicalizer talking, not a provider
    // response body, so carrying it is safe and it is the only clue a genuine
    // defect leaves. `detail` stays local — the wire carries the closed code.
    const detail = error instanceof Error ? boundedDiagnostic(error.message) : '';
    return {
      failureCode: 'reader_incompatible',
      detail: detail
        ? `the revision rows could not be canonicalized: ${detail}`
        : 'the revision rows could not be canonicalized',
    };
  }
  if (!sameSha256(digest, binding.content_sha256)) {
    return {
      failureCode: 'integrity_mismatch',
      detail: 'the recomputed revision binding digest does not match the content_sha256 the seller published',
    };
  }
  return { digest, consumedAt, rowCount: rows.length, rows };
}

/**
 * Cheap upper bound on a row's in-memory cost.
 *
 * Deliberately approximate and deliberately cheap: the point is to stop an
 * unbounded accumulation, not to measure it, and a serializing measurement
 * would itself be the cost being guarded against.
 */
const TOO_DEEP_TO_SIZE = -1;

function approximateRowBytes(row: unknown): number | undefined {
  // Strings and primitives are sized in O(1) and never consume budget: they
  // carry the bytes, and charging them a flat constant is what created both
  // failure directions. Only *containers* are budgeted, because they are what
  // makes the walk expensive.
  //
  // Exceeding either bound returns `undefined`; the caller decides what that
  // means, and states the trade-off where the decision is made.
  let containers = MAX_ROW_ESTIMATE_CONTAINERS;
  const visit = (value: unknown, depth: number): number | undefined => {
    // Per-value floors, sized against *retained heap* rather than wire bytes —
    // the ceiling exists to bound memory, and a two-byte `0,` on the wire is
    // eight bytes in an array slot. The previous shape charged an empty string
    // zero, so hundreds of megabytes of them slipped past the ceiling
    // entirely; that was the real hole. These figures land within about 2x of
    // measured retained heap in both directions.
    if (typeof value === 'string') return 16 + value.length * 2;
    if (value === null || typeof value !== 'object') return 8;
    // Depth and breadth are different claims. No conformant tabular reporting
    // row nests 64 deep, so that is the seller's shape and stays accountable;
    // a per-SKU-by-day retail row genuinely can exceed the container budget,
    // and that is the buyer's own walk limit.
    if (depth >= MAX_ROW_ESTIMATE_DEPTH) return TOO_DEEP_TO_SIZE;
    containers -= 1;
    if (containers < 0) return undefined;
    if (Array.isArray(value)) {
      let total = 40 + 8 * value.length;
      for (const item of value) {
        const child = visit(item, depth + 1);
        if (child === undefined || child === TOO_DEEP_TO_SIZE) return child;
        total += child;
      }
      return total;
    }
    const entries = Object.entries(value as Record<string, unknown>);
    let total = 40 + 8 * entries.length;
    for (const [key, child] of entries) {
      const sized = visit(child, depth + 1);
      if (sized === undefined || sized === TOO_DEEP_TO_SIZE) return sized;
      total += key.length * 2 + sized;
    }
    return total;
  };
  return visit(row, 0);
}

/**
 * What the buyer's reader observed in the rows it just consumed.
 *
 * Only `observedMetricNames` is derived, and only when the buyer pinned
 * `committedMetrics`. The other three row-level predicates would need the
 * profile's own row shape — which media buy a row belongs to, which time
 * dimension the pinned grain declares, whether the rows validate against the
 * pinned schema — and guessing at any of them risks a false `content_mismatch`,
 * which pins the caller's view at `action_required` until the buyer backs down.
 *
 * Even the metric derivation is deliberately timid: a metric counts as present
 * if any row carries it at top level or under `totals` (the shape the reporting
 * profile's own control totals are computed from), **or** if the revision
 * declares a control total for it. A metric absent from every one of those is
 * absent in any reading.
 */
function rowEvidenceFor(
  facts: ReportingContractFactsV1,
  revision: ManagedReportingRevision,
  rows: readonly unknown[]
): ReportingRowEvidenceV1 {
  if (!facts.committedMetrics) return {};
  const observed = new Set((revision.control_totals ?? []).map(total => total.name));
  const record = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  for (const row of rows) {
    const fields = record(row);
    if (!fields) continue;
    for (const key of Object.keys(fields)) observed.add(key);
    const totals = record(fields.totals);
    if (totals) for (const key of Object.keys(totals)) observed.add(key);
  }
  return { observedMetricNames: [...observed] };
}

/**
 * Whether a remembered statement still describes the plan it is replayed for.
 *
 * The claim fingerprint already covers the semantic fields; this re-checks them
 * on the serialized statement itself, so a store entry that was corrupted,
 * crossed between tenants, or written by a different version cannot be posted
 * as this buyer's durable claim.
 */
const REPLAYABLE_STATEMENT_KEYS = new Set([
  'reporting_status_id',
  'supersedes_reporting_status_id',
  'delivery_config_id',
  'delivery_config_version',
  'report_definition_id',
  'period',
  'consumer_status',
  'status_as_of',
  'reporting_obligation_id',
  'reporting_revision_id',
  'observed_revision_content_sha256',
  'mismatch_code',
  'failure_code',
]);

function sameRecordedConsumerStatus(pending: Record<string, unknown>, recorded: ReportingConsumerStatus): boolean {
  if (pending.reporting_status_id !== recorded.reporting_status_id) return false;
  if (Object.keys(pending).some(key => !REPLAYABLE_STATEMENT_KEYS.has(key))) return false;
  const recordedStatement = recorded as unknown as Record<string, unknown>;
  const keys = [...REPLAYABLE_STATEMENT_KEYS].filter(
    key => Object.hasOwn(pending, key) || Object.hasOwn(recordedStatement, key)
  );
  return keys.every(key =>
    key === 'status_as_of'
      ? sameRecordedInstant(pending[key], recordedStatement[key])
      : key === 'period'
        ? sameRecordedPeriod(pending[key], recordedStatement[key])
        : same(pending[key], recordedStatement[key])
  );
}

function sameRecordedInstant(left: unknown, right: unknown): boolean {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  try {
    return compareReportingInstants(left, right) === 0;
  } catch {
    return false;
  }
}

function sameRecordedPeriod(left: unknown, right: unknown): boolean {
  if (!isReportingPeriodShape(left) || !isReportingPeriodShape(right)) return false;
  if (!sameRecordedInstant(left.start, right.start) || !sameRecordedInstant(left.end, right.end)) return false;
  const leftDimensions: Record<string, unknown> = { ...left };
  const rightDimensions: Record<string, unknown> = { ...right };
  delete leftDimensions.start;
  delete leftDimensions.end;
  delete rightDimensions.start;
  delete rightDimensions.end;
  return same(leftDimensions, rightDimensions);
}

function replayMatchesPlan(
  statement: Record<string, unknown>,
  plan: ReportingConsumerStatusPlanV1,
  now: Date
): boolean {
  const period = statement.period as { start?: unknown; end?: unknown; source_timezone?: unknown } | undefined;
  // The digest is the one fact the buyer establishes itself, so a replay that
  // does not carry the same one is not this statement — omitting it let a
  // poisoned store post a consumption the buyer never performed. The id is
  // recomputed rather than trusted, `status_as_of` may not be in the future,
  // and an unknown key means the blob is not a statement this SDK wrote.
  if (typeof statement.status_as_of !== 'string') return false;
  if (usableLeafInstant({ status_as_of: statement.status_as_of } as ReportingConsumerStatus, now) === undefined) {
    return false;
  }
  if (Object.keys(statement).some(key => !REPLAYABLE_STATEMENT_KEYS.has(key))) return false;
  if (
    !sameOptionalSha256(
      statement.observed_revision_content_sha256 as string | undefined,
      plan.observedRevisionContentSha256
    )
  ) {
    return false;
  }
  if (statement.reporting_status_id !== consumerStatusId({ ...plan, statusAsOf: statement.status_as_of })) {
    return false;
  }
  return (
    statement.delivery_config_id === plan.deliveryConfigId &&
    statement.delivery_config_version === plan.deliveryConfigVersion &&
    statement.report_definition_id === plan.reportDefinitionId &&
    period?.start === plan.period.start &&
    period?.end === plan.period.end &&
    period?.source_timezone === plan.period.source_timezone &&
    statement.consumer_status === plan.consumerStatus &&
    (statement.reporting_revision_id ?? undefined) === plan.reportingRevisionId &&
    (statement.mismatch_code ?? undefined) === plan.mismatchCode &&
    (statement.failure_code ?? undefined) === plan.failureCode &&
    (statement.supersedes_reporting_status_id ?? undefined) === plan.supersedesReportingStatusId &&
    typeof statement.reporting_status_id === 'string' &&
    typeof statement.status_as_of === 'string'
  );
}

/** Record a whole-batch failure per statement, so none of it is lost. */
function recordConsumerStatusBatchFailure(
  failed: ReportingReconciliationResult['failedConsumerStatuses'],
  batch: readonly ReportingConsumerStatusPlanV1[],
  message: string
): void {
  for (const plan of batch) {
    failed.push({ plan, errors: [{ code: 'CONSUMER_STATUS_WRITE_FAILED', message }] });
  }
}

/**
 * Immutable identity for one statement.
 *
 * `immutability` makes ID reuse with different content an idempotency conflict,
 * so the derivation covers **everything on the wire**, including `status_as_of`.
 * Leaving it out looks like it buys retry stability, but `status_as_of` for
 * `received` and `unreadable` is the buyer's own clock and genuinely moves
 * between re-plans — an ID that ignored it would come back identical with a
 * different body, which is the conflict rather than the replay.
 *
 * Retry stability is bought by not re-deriving that timestamp at all:
 * `pendingConsumerStatusStore` replays the exact statement until the seller
 * confirms it. Without that store a re-plan is simply a *new* statement, which
 * the seller accepts — a post that did not land leaves the leaf where it was,
 * so the supersession still resolves and the chain still ends with exactly one
 * statement.
 *
 * `supersedes_reporting_status_id` is included for a second reason: it keeps a
 * claim that genuinely recurs later in the chain — `received` on a revision,
 * then `unreadable` on it after a flaky read, then `received` again — from
 * colliding with the earlier identical one.
 */
function consumerStatusId(plan: ReportingConsumerStatusPlanV1): string {
  return `adcp-sdk.${createHash('sha256')
    .update(canonicalize([...consumerStatusClaim(plan), plan.statusAsOf ?? null]))
    .digest('hex')
    .slice(0, 32)}`;
}

/** Everything the statement asserts, excluding when the buyer established it. */
function consumerStatusClaim(plan: ReportingConsumerStatusPlanV1): unknown[] {
  return [
    plan.deliveryConfigId,
    plan.deliveryConfigVersion,
    plan.reportDefinitionId,
    plan.period,
    plan.consumerStatus,
    plan.mismatchCode ?? null,
    plan.failureCode ?? null,
    plan.reportingRevisionId ?? null,
    plan.observedRevisionContentSha256 ?? null,
    plan.supersedesReportingStatusId ?? null,
  ];
}

/** Identity of the *claim*, deciding whether a pending statement still applies. */
function consumerStatusClaimFingerprint(plan: ReportingConsumerStatusPlanV1): string {
  return createHash('sha256')
    .update(canonicalize(consumerStatusClaim(plan)))
    .digest('hex');
}

function pendingConsumerStatusKey(
  consumerScope: string,
  accountId: string,
  plan: ReportingConsumerStatusPlanV1
): ReportingPendingConsumerStatusKey {
  return {
    consumerScope,
    accountId,
    deliveryConfigId: plan.deliveryConfigId,
    deliveryConfigVersion: plan.deliveryConfigVersion,
    reportDefinitionId: plan.reportDefinitionId,
    periodStart: plan.period.start,
    periodEnd: plan.period.end,
  };
}

async function findPendingConsumerStatuses(
  store: ReportingPendingConsumerStatusStore,
  keys: ReportingPendingConsumerStatusKey[],
  after: string | undefined
): Promise<{
  entries: Array<{ key: ReportingPendingConsumerStatusKey; pending: ReportingPendingConsumerStatus }>;
  cursor?: string;
}> {
  if (store.findPending) return store.findPending(keys, after, PENDING_STATUS_CONFIRMATION_MAX);
  const ordered = keys
    .map(key => ({ key, hash: createHash('sha256').update(canonical(key)).digest('hex') }))
    .sort(
      (left, right) =>
        Number(left.hash <= (after ?? '')) - Number(right.hash <= (after ?? '')) || left.hash.localeCompare(right.hash)
    )
    .slice(0, PENDING_STATUS_CONFIRMATION_MAX);
  const pending = await Promise.all(ordered.map(({ key }) => store.get(key)));
  return {
    entries: ordered.flatMap(({ key }, index) => (pending[index] ? [{ key, pending: pending[index]! }] : [])),
    ...(pending.some(Boolean) || keys.length > PENDING_STATUS_CONFIRMATION_MAX
      ? { cursor: ordered[ordered.length - 1]!.hash }
      : after
        ? { cursor: after }
        : {}),
  };
}

/**
 * Batch key derived from the batch body.
 *
 * `idempotency_key` is documented as "Exact retries reuse the key and body", so
 * a key minted fresh per attempt makes the seller's batch replay unreachable by
 * construction: a transport-level retry of the identical request would be
 * ingested as a new batch instead of replaying the original ordered result.
 * Deriving it from the body makes "same body" and "same key" the same
 * condition.
 */
function consumerStatusBatchKey(statuses: ReadonlyArray<Record<string, unknown>>): string {
  // RFC 8785, not the local `canonical()` helper: that one orders keys with
  // `localeCompare`, which is ICU- and locale-dependent, and these hashes have
  // to come out byte-identical in a different process for a retry to replay.
  return `adcp-sdk-batch.${createHash('sha256').update(canonicalize(statuses)).digest('hex').slice(0, 32)}`;
}

/** Project a planned status onto the `sync_reporting_status` wire shape. */
function wireConsumerStatus(plan: ReportingConsumerStatusPlanV1): Record<string, unknown> {
  // Both guards are unreachable through `reconcileReporting`, which only posts
  // attested plans. They are here because the alternative failure is silent:
  // an unattested `received` would go out claiming a consumption that never
  // happened, which is the one thing this loop must never do.
  if (!plan.statusAsOf) {
    throw new ReportingReconciliationError(
      'CONSUMER_STATUS_UNATTESTED',
      'cannot post a consumer status before its status_as_of is established'
    );
  }
  if (
    (plan.consumerStatus === 'received' || plan.consumerStatus === 'content_mismatch') &&
    !plan.observedRevisionContentSha256
  ) {
    throw new ReportingReconciliationError(
      'CONSUMER_STATUS_UNATTESTED',
      'received and content_mismatch require a locally recomputed revision binding digest'
    );
  }
  return {
    reporting_status_id: consumerStatusId(plan),
    ...(plan.supersedesReportingStatusId ? { supersedes_reporting_status_id: plan.supersedesReportingStatusId } : {}),
    delivery_config_id: plan.deliveryConfigId,
    delivery_config_version: plan.deliveryConfigVersion,
    report_definition_id: plan.reportDefinitionId,
    period: plan.period,
    consumer_status: plan.consumerStatus,
    // The buyer's own instant, and part of the ID derivation above so the two
    // can never disagree. For `received` the spec wants when the revision
    // became consumable to this consumer, which genuinely moves between
    // re-plans; `pendingConsumerStatusStore` is what makes a retry reuse it.
    status_as_of: plan.statusAsOf,
    ...(plan.reportingObligationId ? { reporting_obligation_id: plan.reportingObligationId } : {}),
    ...(plan.reportingRevisionId ? { reporting_revision_id: plan.reportingRevisionId } : {}),
    ...(plan.observedRevisionContentSha256
      ? { observed_revision_content_sha256: plan.observedRevisionContentSha256 }
      : {}),
    ...(plan.mismatchCode ? { mismatch_code: plan.mismatchCode } : {}),
    ...(plan.failureCode ? { failure_code: plan.failureCode } : {}),
  };
}

/**
 * Read the seller's own `obligation_counts.consumer_status_pending`.
 *
 * It lives on the summary view while reconciliation reads periods, so this is
 * a separate call. A seller that does not advertise `consumer_status_task`
 * omits the field, and a failed read must not fail reconciliation — the count
 * is visibility, not evidence.
 */
async function readReportingConsumerStatusPending<TCredential>(
  options: ReconcileReportingOptions<TCredential>
): Promise<number | undefined> {
  // Only a seller advertising `consumer_status_task` populates the field, and
  // the client only carries `syncReportingStatus` for such a seller. Skipping
  // otherwise avoids an unconditional extra round trip for every adopter.
  if (!options.client.syncReportingStatus) return undefined;
  const coordinated = reportingCommitExecution(options.client);
  const deadline = coordinated?.origin.readDeadline ?? Date.now() + (options.ledgerLimits?.maxLoadMs ?? 60_000);
  if (Date.now() >= deadline) return undefined;
  // The summary view forbids `health` and `changes_after`, and `pagination` /
  // `reporting_revision_id` are periods/revision concerns. Spreading the
  // periods request wholesale made the call fail exactly on the incremental
  // path, where the bare catch then hid it.
  const {
    health: _health,
    changes_after: _changesAfter,
    pagination: _pagination,
    reporting_revision_id: _revisionId,
    ...summaryRequest
  } = options.request as Record<string, unknown>;
  try {
    const summary = await callBeforeDeadline(
      signal =>
        options.client.getReportingStatus(
          { ...(summaryRequest as unknown as GetReportingStatusRequest), view: 'summary' },
          { signal: coordinated?.optionalReadSignal(signal) ?? signal }
        ),
      deadline,
      'CONSUMER_STATUS_PENDING_READ_FAILED',
      'summary get_reporting_status exceeded the reporting request deadline'
    );
    const counts = (summary as { obligation_counts?: { consumer_status_pending?: unknown } }).obligation_counts;
    const pending = counts?.consumer_status_pending;
    return typeof pending === 'number' && Number.isInteger(pending) && pending >= 0 ? pending : undefined;
  } catch {
    // Visibility, not evidence: a seller that omits the field and a read that
    // failed are both "unknown", and neither should fail reconciliation.
    return undefined;
  }
}
