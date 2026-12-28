import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';

import { canonicalize, DEFAULT_UNKNOWN_ERROR_RECOVERY, getErrorRecovery, type ErrorRecovery } from '@adcp/sdk';
import type { ReportingAdjustmentReceipt, ReportingMaterialization, ReportingReceipt } from '@adcp/sdk/types';
import { canonicalJsonV1, ReportingInstantV1Schema } from '@adcp/sdk/reporting/source';
import type { ReliableReportingCallerConfigurationV1 } from '@adcp/sdk/reporting/service';
import {
  isWellFormedUnicodeString,
  normalizeReportingUnreadableMarkWriteV1,
  evaluateReportingLedgerCoverageV1,
  assertReportingLedgerHistoryDoesNotOverlap,
  reportingLedgerConfigurationPlanningEnd,
  reportingLedgerEffectivePeriod,
  reportingLedgerScopeClosed,
  reportingLedgerCoverageClosedV1,
  reportingLedgerSubscriptionKeyV1,
  mergeReportingLedgerOwedSetV1,
  isReportingLedgerOwedSetV1,
  assertReportingConsumerMismatchEscalation,
  projectReportingConsumerStatusMismatchV1,
  projectReportingObligationHealthV1,
  projectReportingUnreadableRevisionHealthV1,
  ReportingLedgerIssueIntegrityError,
  compareReportingInstants,
  REPORTING_CONSUMER_STATUS_BATCH_RESULT_MAX_BYTES,
  REPORTING_CONSUMER_STATUS_ERROR_FIELD_MAX_BYTES,
  REPORTING_CONSUMER_STATUS_ERROR_MESSAGE_MAX_BYTES,
  REPORTING_CONSUMER_STATUS_MAX_BYTES,
  REPORTING_LEDGER_AUTHORITY,
  ReportingLedgerSnapshotUnavailableError,
  ReportingLedgerCapacityError,
  isReportingLedgerCapacityError,
  ReportingConsumerStatusConflictError,
  ReportingConfigurationGenerationChangedError,
  ReportingConfigurationPlanningEndConflictError,
  ReportingConfigurationPlanningProjectionConflictError,
  ReportingLedgerContinuityError,
  ReportingLedgerLeaseLostError,
  ReportingLedgerPeriodRetiredError,
  ReportingLedgerPlanningEndedError,
  ReportingRowStoreError,
  isReportingRowStoreError,
  moreSevereReportingHealthV1,
  projectManagedDelivery,
  reportingCanonicalAdjustmentSha256V1,
  isFrozenCalendarRulesMismatch,
  reportingPeriodSchedule,
  normalizeReportingConsumerStatusIdsV1,
  reportingConsumerStatusChainKeyFromIdentityV1,
  reportingConsumerStatusChainKeyV1,
  reportingConsumerStatusFingerprintV1,
} from '@adcp/sdk/reporting/ledger';
import type {
  ReportingLedgerConfigurationV1,
  ReportingLedgerAdjustmentMetadataV1,
  ReportingLedgerAdjustmentV1,
  ReportingLedgerConsumerStatusV1,
  ReportingLedgerConsumerStatementV1,
  ReportingLedgerIssueV1,
  ReportingLedgerLeaseV1,
  ReportingLedgerObligationV1,
  ReportingLedgerOwedSetProgressV1,
  ReportingLedgerPageV1,
  ReportingLedgerRevisionV1,
  ReportingLedgerRevisionSnapshotV1,
  ReportingLedgerAdjustmentSnapshotV1,
  ReportingLedgerSnapshotQueryV1,
  ReportingLedgerSnapshotV1,
  ReportingLedgerStatusTransitionV1,
  ReportingLedgerNotificationActivityPortV1,
  ReportingLedgerTransactionV1,
  ReportingObservedFinalityV1,
  ReportingHealthV1,
  ReportingLedgerStore,
  ReportingConsumerStatusBatchInputV1,
  ReportingConsumerStatusBatchResultV1,
  ReportingConsumerStatusReplayInputV1,
  ReportingLedgerRevisionMetadataV1,
  ReportingRevisionRowsPageV1,
  ReportingRevisionRowsReadV1,
  ReportingManagedDeliveryBindingV1,
  ReportingManagedLifecycleProjectionV1,
  ReportingLedgerAuthorityV1,
  ReportingConsumerMismatchEscalationV1,
  ReportingConfigurationPlanningEndResultV1,
  ReportingIssueEventLeaseV1,
  ReportingIssueEventStoreV1,
} from '@adcp/sdk/reporting/ledger';
import {
  ReportingChangeCursorExpiredError,
  decodeReportingChangeCursorV1,
  encodeReportingChangeCursorV1,
  isLegacyAccountChangeCursor,
  type ReportingChangeKindV1,
  type ReportingChangesPageV1,
  type ReportingSnapshotStallV1,
} from './change-feed';
import {
  claimOn,
  completeOn,
  databaseInstantOn,
  escalateObligationOn,
  escalationCandidatesOn,
  issueEventStorageOn,
  pruneOn,
  releaseOn,
  settleIssueChainOn,
  settleIssueObligationOn,
} from './issue-events';
import type { ReportingRowObjectListEntryV1 } from './row-storage-object';
import { hasEarlierRevisionInSlice } from './revision-slice';
import {
  ReportingRowStorageV1,
  reportingRowWriteIntentIdV1,
  type ReportingPreparedRowSetV1,
  type ReportingRowChunkLocatorV1,
  type ReportingRowStorageOptionsV1,
} from './row-storage';
import {
  decideOrphanFence,
  type OrphanFenceEntry,
  type OrphanFenceRecord,
  type OrphanFenceRow,
  type ReportingOrphanFenceRefusalV1,
} from './orphan-fence';
import { countJsonValueMarkers, decodeStoredDocument, encodeGzipDocument } from './snapshot-codec';
import { snapshotPageKey, snapshotPages, type HeldSnapshot } from './snapshot-page-cache';
import { snapshotWork } from './snapshot-work-budget';
import { mutableView, SharedJsonValues } from './snapshot-values';

export type QueryResultRow = Record<string, unknown>;
export interface ReportingPgResult<Row extends QueryResultRow> {
  rows: Row[];
  rowCount: number | null;
}
export interface ReportingPgTransaction {
  query<Row extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<ReportingPgResult<Row>>;
}
interface ReportingPgClient extends ReportingPgTransaction {
  query<Row extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<ReportingPgResult<Row>>;
  release(error?: Error): void;
}
/**
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export interface ReportingPgPool {
  query<Row extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<ReportingPgResult<Row>>;
  connect(): Promise<ReportingPgClient>;
}

export type ConfigurationInsertV1 = ReliableReportingCallerConfigurationV1;

export interface ConfigurationScopeRequestV1 {
  accountId: string;
  deliveryConfigIds: readonly string[];
  deadline: Date;
  signal?: AbortSignal;
}

export interface ConfigurationRecordV1 {
  configuration_id: string;
  account_id: string;
  delivery_config_id: string;
  delivery_config_version: number;
  subscription_key: string;
  semantic_fingerprint: string;
  history_start: string | null;
  planning_end: string | null;
  created_at: string;
  data: ReportingLedgerConfigurationV1;
}

export interface ConfigurationReaderV1 {
  listConfigurations(): Promise<readonly ConfigurationRecordV1[]>;
}

export interface ConfigurationWorkV1 extends ConfigurationReaderV1 {
  putConfiguration(input: ConfigurationInsertV1): Promise<{ inserted: boolean; record: ConfigurationRecordV1 }>;
}

export interface ConfigurationEffectsV1 {
  accountId: string;
  deliveryConfigIds: readonly string[];
  records: readonly ConfigurationRecordV1[];
}

export interface ConfigurationCommitV1<Value> {
  outcome: 'committed';
  value: Value;
  effects: ConfigurationEffectsV1;
  cleanup: { outcome: 'released' } | { outcome: 'failed'; cause: unknown; connectionDiscardRequested: true };
}

export interface ConfigurationScopeStoreV1 {
  withConfigurationScope<Value>(
    request: ConfigurationScopeRequestV1,
    work: (scope: ConfigurationWorkV1) => Promise<Value>,
    validate: (reader: ConfigurationReaderV1, effects: ConfigurationEffectsV1) => Promise<void>
  ): Promise<ConfigurationCommitV1<Value>>;
  withCallerConfigurationTransaction<Value>(
    transaction: ReportingPgTransaction,
    request: CallerConfigurationTransactionRequestV1,
    work: (scope: CallerConfigurationWorkV1) => Promise<Value>
  ): Promise<Value>;
}

export interface CallerConfigurationTransactionRequestV1 {
  accounts: readonly {
    accountId: string;
    deliveryConfigIds: readonly string[];
  }[];
}

export interface ConfigurationPlanningProjectionFamilyV1 {
  deliveryConfigId: string;
  expectedConfigurationId?: string;
  expectedPlanningEnd?: string | null;
}

export interface ConfigurationPlanningProjectionInputV1 {
  accountId: string;
  projectionId: string;
  families: readonly ConfigurationPlanningProjectionFamilyV1[];
}

export interface ConfigurationPlanningProjectionAuthorizationV1 {
  accountId: string;
  projectionId: string;
  fenceRevision: string;
}

export interface ConfigurationPlanningEndInputV1 extends ConfigurationPlanningProjectionAuthorizationV1 {
  configurationId: string;
  planningEnd: string;
}

export interface ConfigurationPlanningEndAmendmentInputV1 extends ConfigurationPlanningEndInputV1 {
  expectedFamilyConfigurationId: string;
  expectedPlanningEnd: string | null;
}

export interface CallerConfigurationWorkV1 {
  listConfigurations(accountId: string): Promise<readonly ConfigurationRecordV1[]>;
  putConfiguration(
    input: ConfigurationInsertV1,
    authorization: ConfigurationPlanningProjectionAuthorizationV1
  ): Promise<{ inserted: boolean; record: ConfigurationRecordV1 }>;
  recordPlanningProjection(
    input: ConfigurationPlanningProjectionInputV1
  ): Promise<{ inserted: boolean; fenceRevision: string }>;
  completePlanningProjection(input: ConfigurationPlanningProjectionAuthorizationV1): Promise<{ removed: true }>;
  endConfigurationPlanning(input: ConfigurationPlanningEndInputV1): Promise<ReportingConfigurationPlanningEndResultV1>;
  tightenConfigurationPlanning(
    input: ConfigurationPlanningEndAmendmentInputV1
  ): Promise<ReportingConfigurationPlanningEndResultV1>;
}

export class ReportingConfigurationCommitUnknownError extends Error {
  readonly name = 'ReportingConfigurationCommitUnknownError';
  readonly outcome = 'unknown';
  readonly effects: ConfigurationEffectsV1;

  constructor(effects: ConfigurationEffectsV1, options: { cause: unknown }) {
    super('Reporting configuration commit outcome is unknown', options);
    this.effects = freezeConfigurationEvidence(effects);
  }
}

export const REPORTING_CONFIGURATION_PROJECTION_FENCE_MIGRATION = `
CREATE TABLE IF NOT EXISTS adcp_reporting_configuration_projection_fences (
  account_id TEXT NOT NULL,
  delivery_config_id TEXT NOT NULL,
  projection_id TEXT NOT NULL,
  fence_revision TEXT NOT NULL,
  expected_configuration_id TEXT,
  planning_end_expected BOOLEAN NOT NULL,
  expected_planning_end TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (account_id, delivery_config_id, projection_id),
  CHECK (length(account_id) BETWEEN 1 AND 255),
  CHECK (length(delivery_config_id) BETWEEN 1 AND 255),
  CHECK (length(projection_id) BETWEEN 1 AND 255),
  CHECK (length(fence_revision) BETWEEN 1 AND 255),
  CHECK (expected_configuration_id IS NULL OR length(expected_configuration_id) BETWEEN 1 AND 255),
  CHECK (planning_end_expected OR expected_planning_end IS NULL),
  CHECK (NOT planning_end_expected OR expected_configuration_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS adcp_reporting_configuration_projection_fences_projection
  ON adcp_reporting_configuration_projection_fences (account_id, projection_id, delivery_config_id);
`;

/**
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 * @deprecated Applied by the versioned migrations: run `npx adcp-reporting-storage migrate` (or `migrate(pool)`), which records each version and lets `postgresStorage().checkSchema()` refuse a schema that is behind. Kept for one beta.
 */
export const REPORTING_LEDGER_MIGRATION = `
CREATE TABLE IF NOT EXISTS adcp_reporting_configurations (
  configuration_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  delivery_config_id TEXT NOT NULL,
  delivery_config_version INTEGER NOT NULL,
  semantic_fingerprint TEXT NOT NULL,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  planning_end TIMESTAMPTZ,
  subscription_key TEXT NOT NULL DEFAULT '',
  CONSTRAINT adcp_reporting_configurations_planning_end_consistent CHECK (
    CASE
      WHEN planning_end IS NULL THEN NOT (data ? 'planningEnd')
      ELSE (
        jsonb_typeof(data->'planningEnd') = 'string'
        AND planning_end = (data->>'planningEnd')::timestamptz
      ) IS TRUE
    END
  )
);

-- History ownership is independent of the immutable generation and real install time.
ALTER TABLE adcp_reporting_configurations ADD COLUMN IF NOT EXISTS history_start TIMESTAMPTZ;

-- Principal-level reporting subscriptions (AdCP 3.3) install one generation per owning principal
-- and resolved offering under the same (account, delivery_config_id, delivery_config_version):
-- subscription_key digests the owner and offering, and stays empty for every account generation,
-- so existing rows keep exactly their uniqueness. The column is added under a catalog guard
-- because ADD COLUMN IF NOT EXISTS takes ACCESS EXCLUSIVE even when the column exists. The
-- widened unique index is built before the published three-column constraint is dropped, and that
-- constraint is found by its columns rather than by a guessed name.
DO $subscription_key$
DECLARE
  configurations regclass := to_regclass('adcp_reporting_configurations');
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
     WHERE attrelid = configurations AND attname = 'subscription_key' AND NOT attisdropped
  ) THEN
    ALTER TABLE adcp_reporting_configurations ADD COLUMN subscription_key TEXT NOT NULL DEFAULT '';
  END IF;
END
$subscription_key$;
CREATE UNIQUE INDEX IF NOT EXISTS adcp_reporting_configurations_generation
  ON adcp_reporting_configurations (account_id, delivery_config_id, delivery_config_version, subscription_key);
DO $subscription_unique$
DECLARE
  configurations regclass := to_regclass('adcp_reporting_configurations');
  legacy RECORD;
BEGIN
  FOR legacy IN
    SELECT constraint_row.conname
      FROM pg_constraint constraint_row
     WHERE constraint_row.conrelid = configurations
       AND constraint_row.contype = 'u'
       AND (
         SELECT array_agg(attribute.attname::text ORDER BY attribute.attname::text)
           FROM unnest(constraint_row.conkey) AS key(attnum)
           JOIN pg_attribute attribute
             ON attribute.attrelid = constraint_row.conrelid AND attribute.attnum = key.attnum
       ) = ARRAY['account_id', 'delivery_config_id', 'delivery_config_version']::text[]
  LOOP
    EXECUTE format('ALTER TABLE adcp_reporting_configurations DROP CONSTRAINT %I', legacy.conname);
  END LOOP;
END
$subscription_unique$;

CREATE TABLE IF NOT EXISTS adcp_reporting_obligations (
  obligation_id TEXT PRIMARY KEY,
  configuration_id TEXT NOT NULL REFERENCES adcp_reporting_configurations(configuration_id),
  account_id TEXT NOT NULL,
  period_ordinal BIGINT NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL,
  semantic_fingerprint TEXT NOT NULL,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  lease_owner TEXT,
  lease_generation BIGINT NOT NULL DEFAULT 0,
  lease_expires_at TIMESTAMPTZ,
  UNIQUE (configuration_id, period_ordinal),
  CHECK (period_start < period_end),
  CHECK (state IN ('pending', 'terminal'))
);

ALTER TABLE adcp_reporting_obligations ADD COLUMN IF NOT EXISTS period_ordinal BIGINT;
UPDATE adcp_reporting_obligations
  SET period_ordinal = (data->>'periodOrdinal')::bigint
  WHERE period_ordinal IS NULL AND data->>'periodOrdinal' ~ '^-?[0-9]+$';
ALTER TABLE adcp_reporting_obligations ALTER COLUMN period_ordinal SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS adcp_reporting_obligations_configuration_ordinal
  ON adcp_reporting_obligations (configuration_id, period_ordinal);

CREATE INDEX IF NOT EXISTS adcp_reporting_obligations_due
  ON adcp_reporting_obligations (next_attempt_at, obligation_id)
  WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS adcp_reporting_obligations_account_due
  ON adcp_reporting_obligations (account_id, next_attempt_at, obligation_id)
  WHERE state = 'pending';

-- Index live/history and due filters for reporting claims.
CREATE INDEX IF NOT EXISTS adcp_reporting_obligations_priority_due
  ON adcp_reporting_obligations ((COALESCE(data->>'history', 'false') = 'true'), next_attempt_at, obligation_id)
  WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS adcp_reporting_obligations_account_priority_due
  ON adcp_reporting_obligations (account_id, (COALESCE(data->>'history', 'false') = 'true'), next_attempt_at, obligation_id)
  WHERE state = 'pending';

CREATE INDEX IF NOT EXISTS adcp_reporting_obligations_account_period
  ON adcp_reporting_obligations (account_id, period_start, obligation_id);
CREATE INDEX IF NOT EXISTS adcp_reporting_obligations_changed
  ON adcp_reporting_obligations (account_id, changed_at);

CREATE TABLE IF NOT EXISTS adcp_reporting_revisions (
  revision_id TEXT PRIMARY KEY,
  obligation_id TEXT NOT NULL REFERENCES adcp_reporting_obligations(obligation_id),
  revision_number INTEGER NOT NULL,
  finality TEXT NOT NULL,
  kind TEXT NOT NULL,
  supersedes_revision_id TEXT REFERENCES adcp_reporting_revisions(revision_id),
  content_sha256 TEXT NOT NULL,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (obligation_id, revision_number),
  CHECK (finality IN ('snapshot', 'official')),
  CHECK (kind IN ('snapshot', 'official'))
);
CREATE INDEX IF NOT EXISTS adcp_reporting_revisions_obligation
  ON adcp_reporting_revisions (obligation_id, revision_number);
CREATE INDEX IF NOT EXISTS adcp_reporting_revisions_created
  ON adcp_reporting_revisions (obligation_id, recorded_at);


CREATE TABLE IF NOT EXISTS adcp_reporting_adjustments (
  adjustment_id TEXT PRIMARY KEY,
  obligation_id TEXT NOT NULL REFERENCES adcp_reporting_obligations(obligation_id),
  adjusts_revision_id TEXT NOT NULL REFERENCES adcp_reporting_revisions(revision_id),
  adjustment_number INTEGER NOT NULL,
  content_sha256 TEXT NOT NULL,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (obligation_id, adjustment_number)
);
CREATE INDEX IF NOT EXISTS adcp_reporting_adjustments_obligation
  ON adcp_reporting_adjustments (obligation_id, adjustment_number);
CREATE INDEX IF NOT EXISTS adcp_reporting_adjustments_created
  ON adcp_reporting_adjustments (obligation_id, recorded_at);

CREATE TABLE IF NOT EXISTS adcp_reporting_consumer_statuses (
  account_id TEXT NOT NULL,
  consumer_id TEXT NOT NULL,
  consumer_status_id TEXT NOT NULL,
  chain_key TEXT NOT NULL,
  revision_id TEXT REFERENCES adcp_reporting_revisions(revision_id),
  obligation_id TEXT REFERENCES adcp_reporting_obligations(obligation_id),
  supersedes_consumer_status_id TEXT,
  is_current BOOLEAN NOT NULL DEFAULT true,
  semantic_fingerprint TEXT NOT NULL,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (account_id, consumer_id, consumer_status_id)
);
ALTER TABLE adcp_reporting_consumer_statuses ALTER COLUMN revision_id DROP NOT NULL;
ALTER TABLE adcp_reporting_consumer_statuses ALTER COLUMN obligation_id DROP NOT NULL;
ALTER TABLE adcp_reporting_consumer_statuses ADD COLUMN IF NOT EXISTS account_id TEXT;
ALTER TABLE adcp_reporting_consumer_statuses ADD COLUMN IF NOT EXISTS consumer_id TEXT;
ALTER TABLE adcp_reporting_consumer_statuses ADD COLUMN IF NOT EXISTS chain_key TEXT;
ALTER TABLE adcp_reporting_consumer_statuses ADD COLUMN IF NOT EXISTS is_current BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE adcp_reporting_consumer_statuses ADD COLUMN IF NOT EXISTS semantic_fingerprint TEXT;
-- Preserve predecessor API rows under a reserved compatibility principal;
-- putConsumerStatus/listConsumerStatuses continue to serve this namespace.
UPDATE adcp_reporting_consumer_statuses AS status
SET account_id = COALESCE(
      status.account_id,
      obligation.data->'account'->>'account_id',
      '__legacy_unscoped_account__'
    ),
    consumer_id = COALESCE(status.consumer_id, '__legacy_unscoped_consumer__'),
    chain_key = COALESCE(status.chain_key, 'legacy:' || status.consumer_status_id),
    semantic_fingerprint = COALESCE(status.semantic_fingerprint, 'legacy:' || status.consumer_status_id)
FROM adcp_reporting_obligations AS obligation
WHERE status.obligation_id = obligation.obligation_id
  AND (status.account_id IS NULL OR status.consumer_id IS NULL OR status.chain_key IS NULL
       OR status.semantic_fingerprint IS NULL);
ALTER TABLE adcp_reporting_consumer_statuses ALTER COLUMN account_id SET NOT NULL;
ALTER TABLE adcp_reporting_consumer_statuses ALTER COLUMN consumer_id SET NOT NULL;
ALTER TABLE adcp_reporting_consumer_statuses ALTER COLUMN chain_key SET NOT NULL;
ALTER TABLE adcp_reporting_consumer_statuses ALTER COLUMN semantic_fingerprint SET NOT NULL;
DO $migration$
DECLARE self_fk RECORD;
BEGIN
  FOR self_fk IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'adcp_reporting_consumer_statuses'::regclass
      AND confrelid = 'adcp_reporting_consumer_statuses'::regclass
      AND contype = 'f'
  LOOP
    EXECUTE format(
      'ALTER TABLE adcp_reporting_consumer_statuses DROP CONSTRAINT %I',
      self_fk.conname
    );
  END LOOP;
END
$migration$;
ALTER TABLE adcp_reporting_consumer_statuses DROP CONSTRAINT IF EXISTS adcp_reporting_consumer_statuses_pkey;
ALTER TABLE adcp_reporting_consumer_statuses
  ADD CONSTRAINT adcp_reporting_consumer_statuses_pkey PRIMARY KEY (account_id, consumer_id, consumer_status_id);
CREATE INDEX IF NOT EXISTS adcp_reporting_consumer_statuses_revision
  ON adcp_reporting_consumer_statuses (revision_id, created_at, consumer_status_id);
CREATE INDEX IF NOT EXISTS adcp_reporting_consumer_statuses_scope
  ON adcp_reporting_consumer_statuses (account_id, consumer_id, created_at, consumer_status_id);
CREATE UNIQUE INDEX IF NOT EXISTS adcp_reporting_consumer_statuses_current
  ON adcp_reporting_consumer_statuses (account_id, consumer_id, chain_key) WHERE is_current;
-- The managed state digest is read inside the apply transaction, under the
-- account lock. Filtering this table by obligation alone matched no index, so
-- every apply scanned every consumer status in the deployment while holding
-- that lock and pushed concurrent Core writes past their lock timeout.
CREATE INDEX IF NOT EXISTS adcp_reporting_consumer_statuses_obligation
  ON adcp_reporting_consumer_statuses (obligation_id, created_at, consumer_status_id);

CREATE TABLE IF NOT EXISTS adcp_reporting_consumer_status_batches (
  account_id TEXT NOT NULL,
  consumer_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  status_ids JSONB NOT NULL,
  results JSONB NOT NULL DEFAULT '[]'::jsonb,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (account_id, consumer_id, idempotency_key)
);
ALTER TABLE adcp_reporting_consumer_status_batches ADD COLUMN IF NOT EXISTS results JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS adcp_reporting_issues (
  issue_id TEXT PRIMARY KEY,
  obligation_id TEXT NOT NULL REFERENCES adcp_reporting_obligations(obligation_id),
  data JSONB NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS adcp_reporting_issues_obligation
  ON adcp_reporting_issues (obligation_id, observed_at, issue_id);

-- Per-obligation reconciliation watermark. A reconcile that changes nothing
-- still has to record that it looked, or a change with no health effect stays
-- a candidate forever and starves newer work behind it. Core, not managed:
-- the lifecycle sweep is a Core concern and must not depend on the add-on.
CREATE TABLE IF NOT EXISTS adcp_reporting_lifecycle_state (
  obligation_id TEXT PRIMARY KEY REFERENCES adcp_reporting_obligations(obligation_id),
  processed_state_version TEXT,
  processed_roster_version TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS adcp_reporting_lifecycle_state_processed
  ON adcp_reporting_lifecycle_state (processed_at, obligation_id);
ALTER TABLE adcp_reporting_lifecycle_state
  ADD COLUMN IF NOT EXISTS current_roster_version TEXT;
ALTER TABLE adcp_reporting_lifecycle_state
  ADD COLUMN IF NOT EXISTS failure_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE adcp_reporting_lifecycle_state
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;
ALTER TABLE adcp_reporting_lifecycle_state
  ADD COLUMN IF NOT EXISTS roster_refreshed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS adcp_reporting_lifecycle_state_roster_refreshed
  ON adcp_reporting_lifecycle_state (roster_refreshed_at, obligation_id);

CREATE TABLE IF NOT EXISTS adcp_reporting_transitions (
  transition_id TEXT PRIMARY KEY,
  transition_sequence BIGSERIAL NOT NULL UNIQUE,
  obligation_id TEXT NOT NULL REFERENCES adcp_reporting_obligations(obligation_id),
  data JSONB NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS adcp_reporting_transitions_obligation
  ON adcp_reporting_transitions (obligation_id, occurred_at, transition_id);
CREATE INDEX IF NOT EXISTS adcp_reporting_transitions_pending
  ON adcp_reporting_transitions (recorded_at, transition_id)
  WHERE NOT (data ? 'notifiedAt');

CREATE TABLE IF NOT EXISTS adcp_reporting_snapshots (
  snapshot_id UUID PRIMARY KEY,
  account_id TEXT NOT NULL,
  query_fingerprint TEXT NOT NULL,
  data JSONB NOT NULL,
  byte_count BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS adcp_reporting_snapshots_created
  ON adcp_reporting_snapshots (created_at);
CREATE INDEX IF NOT EXISTS adcp_reporting_snapshots_expiry
  ON adcp_reporting_snapshots (expires_at);

CREATE TABLE IF NOT EXISTS adcp_reporting_checkpoints (
  checkpoint_id UUID PRIMARY KEY,
  account_id TEXT NOT NULL,
  scope_fingerprint TEXT NOT NULL,
  ledger_as_of TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS adcp_reporting_checkpoints_expiry
  ON adcp_reporting_checkpoints (expires_at);

-- A retired period keeps one compact record: it refuses replays that would
-- resurrect the period and preserves the audit conclusion after the period's
-- ledger records are deleted.
CREATE TABLE IF NOT EXISTS adcp_reporting_obligation_tombstones (
  obligation_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  configuration_id TEXT NOT NULL,
  period_ordinal BIGINT NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('retiring', 'retired')),
  final_revision_id TEXT,
  final_content_sha256 TEXT,
  revision_count INTEGER NOT NULL CHECK (revision_count >= 0),
  adjustment_count INTEGER NOT NULL CHECK (adjustment_count >= 0),
  retiring_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  retired_at TIMESTAMPTZ,
  UNIQUE (configuration_id, period_ordinal),
  CHECK ((state = 'retired') = (retired_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS adcp_reporting_obligation_tombstones_account
  ON adcp_reporting_obligation_tombstones (account_id, configuration_id, period_ordinal);
-- Retirement retry state. A period whose external deletes fail on every pass
-- backs off instead of holding a slot at the head of every pass. Guarded on the
-- catalog because ADD COLUMN IF NOT EXISTS takes ACCESS EXCLUSIVE even when the
-- column exists, which would block a rerun behind ordinary traffic.
DO $tombstone_retry$
DECLARE
  tombstones regclass := to_regclass('adcp_reporting_obligation_tombstones');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = tombstones AND attname = 'attempts' AND NOT attisdropped) THEN
    ALTER TABLE adcp_reporting_obligation_tombstones ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = tombstones AND attname = 'next_attempt_at' AND NOT attisdropped) THEN
    ALTER TABLE adcp_reporting_obligation_tombstones ADD COLUMN next_attempt_at TIMESTAMPTZ;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = tombstones AND attname = 'last_failure' AND NOT attisdropped) THEN
    ALTER TABLE adcp_reporting_obligation_tombstones ADD COLUMN last_failure TEXT;
  END IF;
END
$tombstone_retry$;
`.trim();

export const REPORTING_REVISION_SLICE_HISTORY_MIGRATION = 'SELECT 1';
export const REPORTING_CONFIGURATION_PLANNING_END_MIGRATION = `
ALTER TABLE adcp_reporting_configurations ADD COLUMN IF NOT EXISTS planning_end TIMESTAMPTZ;
DO $planning_end_constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'adcp_reporting_configurations'::regclass
       AND conname = 'adcp_reporting_configurations_planning_end_consistent'
  ) THEN
    ALTER TABLE adcp_reporting_configurations
      ADD CONSTRAINT adcp_reporting_configurations_planning_end_consistent CHECK (
        CASE
          WHEN planning_end IS NULL THEN NOT (data ? 'planningEnd')
          ELSE (
            jsonb_typeof(data->'planningEnd') = 'string'
            AND planning_end = (data->>'planningEnd')::timestamptz
          ) IS TRUE
        END
      ) NOT VALID;
  END IF;
END
$planning_end_constraint$;
ALTER TABLE adcp_reporting_configurations
  VALIDATE CONSTRAINT adcp_reporting_configurations_planning_end_consistent;
`.trim();

export const REPORTING_REVISION_SLICE_HISTORY_TRIGGER_MIGRATION = `
DO $slice_history_trigger$
DECLARE
  attempts INTEGER := 0;
  previous_lock_timeout TEXT := current_setting('lock_timeout');
BEGIN
  IF to_regclass('adcp_reporting_revision_slice_history') IS NULL THEN
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = to_regclass('adcp_reporting_revisions') AND tgname = 'adcp_reporting_revisions_slice_history'
  ) THEN
    RETURN;
  END IF;
  PERFORM set_config('lock_timeout', '200ms', true);
  LOOP
    BEGIN
      LOCK TABLE adcp_reporting_revisions IN SHARE ROW EXCLUSIVE MODE;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      attempts := attempts + 1;
      IF attempts >= 150 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(0.2 + random() * 0.2);
    END;
  END LOOP;
  PERFORM set_config('lock_timeout', previous_lock_timeout, true);
  IF EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = to_regclass('adcp_reporting_revisions') AND tgname = 'adcp_reporting_revisions_slice_history'
  ) THEN
    RETURN;
  END IF;
  CREATE OR REPLACE FUNCTION adcp_reporting_record_revision_slice() RETURNS trigger
  LANGUAGE plpgsql SET search_path FROM CURRENT AS $record_slice$
  BEGIN
    INSERT INTO adcp_reporting_revision_slice_history AS history (slice_key, slice_identity, revision_count)
    SELECT md5(slice.identity::text) || md5('adcp.reporting.slice:' || slice.identity::text), slice.identity, 2
      FROM (
        SELECT jsonb_build_object(
                 'account_id', obligation.account_id,
                 'report_definition_id', obligation.data->>'report_definition_id',
                 'reporting_profile', obligation.data#>>'{contract,reportingProfile}',
                 'media_buy_ids', to_jsonb(ARRAY(
                   SELECT member.value
                     FROM jsonb_array_elements_text(obligation.data->'mediaBuyIds') member(value)
                    ORDER BY member.value COLLATE "C"
                 )),
                 'period', jsonb_build_object(
                   'start', to_char(obligation.period_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                   'end', to_char(obligation.period_end AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                   'source_timezone', obligation.data#>>'{period,sourceTimezone}'
                 )
               ) AS identity
          FROM adcp_reporting_obligations obligation
         WHERE obligation.obligation_id = NEW.obligation_id
      ) slice
    ON CONFLICT (slice_key) DO UPDATE
      SET revision_count = GREATEST(history.revision_count, 2)
      WHERE history.slice_identity = EXCLUDED.slice_identity;
    RETURN NULL;
  END
  $record_slice$;
  CREATE TRIGGER adcp_reporting_revisions_slice_history
    AFTER INSERT ON adcp_reporting_revisions
    FOR EACH ROW EXECUTE FUNCTION adcp_reporting_record_revision_slice();
END
$slice_history_trigger$;
`.trim();

export const REPORTING_OBLIGATION_TOMBSTONE_PERIOD_INDEX_MIGRATION = `
CREATE INDEX CONCURRENTLY IF NOT EXISTS adcp_reporting_obligation_tombstones_account_period
  ON adcp_reporting_obligation_tombstones (account_id, period_start, period_end, obligation_id)
`.trim();

/**
 * Constraint installed by {@link REPORTING_LEDGER_FINALITY_WRITER_FENCE_MIGRATION}.
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export const REPORTING_LEDGER_FINALITY_FENCE_CONSTRAINT = 'adcp_reporting_transitions_finality_recorded';

/**
 * Cutover migration that fences pre-SDK-14 writers out of the transition log.
 *
 * A pre-SDK-14 writer appends transitions with no `finality`. Each one becomes
 * the latest row, gets its baseline committed as `none`, and can therefore
 * produce another redundant finality-only transition — so "at most one per
 * obligation at upgrade" only holds once no such writer remains. Wall clocks
 * and deploy ordering cannot establish that; a database constraint can.
 *
 * The constraint is added `NOT VALID`, which enforces it for every INSERT and
 * UPDATE while leaving historical rows untouched and unvalidated. Existing
 * finality-less rows keep working — the baseline resolver and
 * `markTransitionNotified` both write `finality` as part of their update, so the
 * new row version satisfies the check.
 *
 * Run it as part of the cutover, **after** legacy writers are drained. A legacy
 * writer that is still running will fail closed on append rather than silently
 * multiply finality-only events, which is the intended trade: loud rejection
 * beats a quietly broken invariant. Idempotent and re-runnable; it takes no lock
 * once installed.
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 * @deprecated Applied by the versioned migrations: run `npx adcp-reporting-storage migrate` (or `migrate(pool)`), which records each version and lets `postgresStorage().checkSchema()` refuse a schema that is behind. Kept for one beta.
 */
export const REPORTING_LEDGER_FINALITY_WRITER_FENCE_MIGRATION = `
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'adcp_reporting_transitions'::regclass
       AND conname = '${REPORTING_LEDGER_FINALITY_FENCE_CONSTRAINT}'
  ) THEN
    ALTER TABLE adcp_reporting_transitions
      ADD CONSTRAINT ${REPORTING_LEDGER_FINALITY_FENCE_CONSTRAINT}
      CHECK (data ? 'finality') NOT VALID;
  END IF;
END $$;
`.trim();

const MAX_SNAPSHOT_ITEMS = 10_000;
// One receipt leaf per (consumer, subject), which is a product of two
// dimensions the store admits independently: a consumer may hold
// MAX_RECEIPTS_PER_CONSUMER receipts, and an obligation may carry a revision
// plus many adjustments. A flat MAX_SNAPSHOT_ITEMS was the wrong shape for a
// product — 101 consumers against 100 subjects is 10,100 leaves, all of it
// validly admitted, and the projection refused it permanently. This ceiling
// exists only so a pathological tenant cannot exhaust the process; crossing
// it truncates deterministically and marks the evidence incomplete rather
// than failing, because a bound the write path can legitimately cross must
// never be a hard error.
const MAX_LIFECYCLE_RECEIPT_LEAVES = 100_000;
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_EXPANDED_SNAPSHOT_BYTES = 256 * 1024 * 1024;
const MAX_SINGLE_ROW_EXPANDED_BYTES = 128 * 1024 * 1024;
const MAX_STORED_ROW_TEXT_BYTES = 2 * MAX_SNAPSHOT_BYTES;
const MAX_SNAPSHOT_JSON_VALUES = 16 * 1024 * 1024;
const SNAPSHOT_FETCH_TARGET_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_FETCH_MAX_ROWS = 128;
const MAX_ACTIVE_SNAPSHOTS_PER_ACCOUNT = 32;
const MAX_ACTIVE_SNAPSHOT_BYTES_PER_ACCOUNT = 128 * 1024 * 1024;
const MAX_CONSUMER_STATUS_BATCHES = 10_000;
const MAX_CONSUMER_STATUS_STATEMENTS = 100_000;
const SNAPSHOT_RETENTION_MS = 15 * 60 * 1000;
const CHECKPOINT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const TERMINAL_REPAIR_SCAN_COOLDOWN_MS = 30_000;
const INTRADAY_CLAIM_INTERVAL = 5;
const INTRADAY_FRESHNESS_TURN_INTERVAL = 2;
/** The producer's default pass length; longer passes repeat the same claim quota. */
const CLAIM_POSITION_CYCLE = 25;
const CLAIM_POSITION_TTL_MS = 2 * 60 * 60 * 1_000;
const CLAIM_POSITION_PRUNE_INTERVAL_MS = 60_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COMPACT_SNAPSHOT_FORMAT = 'reporting-ledger-obligation-templates-v1';
const SHARDED_SNAPSHOT_FORMAT = 'reporting-ledger-shards-v1';
export const REPORTING_LEDGER_SNAPSHOT_SHARDS_MIGRATION = `
CREATE TABLE IF NOT EXISTS adcp_reporting_snapshot_shards (
  snapshot_id UUID NOT NULL REFERENCES adcp_reporting_snapshots(snapshot_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  data JSONB NOT NULL,
  byte_count BIGINT NOT NULL,
  PRIMARY KEY (snapshot_id, ordinal)
)`.trim();
export const REPORTING_CONSUMER_STATUS_SNAPSHOT_INDEX_MIGRATION = `
CREATE INDEX CONCURRENTLY IF NOT EXISTS adcp_reporting_consumer_statuses_snapshot_scope
  ON adcp_reporting_consumer_statuses (account_id, consumer_id, recorded_at, consumer_status_id)
`.trim();
const SNAPSHOT_SHARD_TARGET_BYTES = 4 * 1024 * 1024;
const SHARDED_SNAPSHOT_FIELDS = [
  'configurations',
  'coverageOrdinals',
  'obligations',
  'revisions',
  'adjustments',
  'managedBindings',
  'materializations',
  'materializationHistoryProjection',
  'materializationProjection',
  'receipts',
  'receiptProjection',
  'adjustmentReceipts',
  'adjustmentReceiptProjection',
  'tombstonedAcceptedSubjects',
  'tombstonedDeliveredRevisionIds',
  'consumerStatuses',
  'consumerStatusProjection',
  'issues',
] as const;

type JsonRow<T> = QueryResultRow & { data: T };
type SnapshotReadBudget = { bytes: number; values: SharedJsonValues };
type SnapshotRowKey = { byte_count: number | string };
type CompactReportingLedgerSnapshotV1 = {
  storageFormat: typeof COMPACT_SNAPSHOT_FORMAT;
  snapshot: Omit<ReportingLedgerSnapshotV1, 'obligations'>;
  obligationTemplates: Array<Record<string, unknown>>;
  obligations: Array<{ templateIndex: number; fields: Record<string, unknown> }>;
};
type StoredReportingLedgerSnapshotV1 = ReportingLedgerSnapshotV1 | CompactReportingLedgerSnapshotV1;
type ShardedReportingLedgerSnapshotV1 = {
  storageFormat: typeof SHARDED_SNAPSHOT_FORMAT;
  snapshot: Record<string, unknown>;
  shardCount: number;
  fields: string[];
};
type ReportingLedgerSnapshotShardV1 = {
  field: (typeof SHARDED_SNAPSHOT_FIELDS)[number];
  values: unknown[];
};
type ReportingLedgerSnapshotDocumentV1 = {
  root: string;
  shards: Array<{ data: string; bytes: number }>;
  bytes: number;
};
type StoredConsumerStatusBatchResult = {
  kind: 'recorded' | 'unchanged' | 'failed';
  id: string;
  errorCode?: string;
  recovery?: ErrorRecovery;
  retryAfterSeconds?: number;
  safeMessage?: string;
  errorField?: string;
  errorKeyword?: string;
};

/**
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export interface PostgresReportingLedgerStoreOptions {
  /** Assert that the supplied PostgreSQL database/schema is isolated to this deployment. */
  acknowledgeIsolatedDatabase?: boolean;
  /** Maximum time a standalone producer waits in the account publication queue. Defaults to 120 seconds. */
  producerLockTimeoutMilliseconds?: number;
  /**
   * Same advertised escalation commitment passed to
   * `createReportingStatusHandler`. The store needs it because the `health`
   * query filter is applied while building the snapshot, before the handler
   * projects anything — so if the two disagree about when a consumer-status
   * mismatch escalates, a filtered `periods` read silently omits obligations
   * the unfiltered read shows.
   */
  consumerMismatchEscalation?: ReportingConsumerMismatchEscalationV1;
  /** Explicitly opt this Core store into projecting the additive #2944 tables. */
  managedDelivery?: boolean;
  /**
   * Supplies the principals that owe a receipt for one obligation.
   *
   * Nothing durable in the managed tables enumerates them — destination
   * authorizations and bindings are keyed by
   * `(account_id, destination_ref, generation)` with no consumer dimension — so
   * without this the store can only report who has already submitted, and must
   * stay conservative: a `consumer_receipt` obligation is then never reported
   * reconciled on a lifecycle transition. Wire this to whatever your
   * authorization layer knows and return `complete: true` to get accurate
   * reconciled transitions and webhooks.
   *
   * `complete: true` is taken at your word, and this is the only place in the
   * subsystem where an adopter assertion can mark billing reconciled: a roster
   * omitting a principal that owes a receipt makes that duty vanish from the
   * fold, so the obligation can be persisted and notified reconciled while
   * that principal never accepted. It is invoked outside the store's
   * transaction and under a deadline, so it may do I/O — but it must not be
   * slower than that deadline.
   */
  obligatedConsumers?: (input: {
    reporting_obligation_id: string;
    account_id: string;
  }) => Promise<{ ids: readonly string[]; complete: boolean; version?: string }>;
  /**
   * Durable notification/activity port invoked inside the authoritative
   * lifecycle transaction. Its tables must be migrated before transitions run.
   */
  notificationActivityPort?: ReportingLedgerNotificationActivityPortV1<ReportingLedgerTransactionV1>;
  /**
   * Store new revision and adjustment rows as verified canonical JSONL chunks
   * (see `REPORTING_ROW_STORAGE_MIGRATION`) instead of inline in the ledger
   * document. `true` uses a single `postgres` binding. Revisions written
   * before enabling this keep their inline rows; reads handle both forms
   * whether or not this option is set.
   */
  rowStorage?: boolean | ReportingRowStorageOptionsV1;
  /**
   * Append obligation, revision, adjustment and retirement changes to the
   * host change feed (`REPORTING_LEDGER_CHANGES_MIGRATION`, PostgreSQL 13+) in
   * the same transaction as each record. Required for `changesAfter`.
   */
  changeFeed?: boolean;
  snapshotStallThresholdMilliseconds?: number;
  onSnapshotStallMetric?: (event: {
    name: 'reporting_change_feed_snapshot_stalled' | 'reporting_change_feed_snapshot_scope_untracked';
  }) => void | Promise<void>;
}

/** Account publication could not enter its transaction within the configured producer wait. */
export class ReportingProducerLockContentionError extends Error {
  override readonly name = 'ReportingProducerLockContentionError';
}

/** Attempts after which a still-failing retirement or sweep is reported as persistent. */
const REPORTING_PERSISTENT_FAILURE_ATTEMPTS = 5;
const SNAPSHOT_STALL_SAMPLE_LIMIT = 128;
const SNAPSHOT_STALL_PROBE_INTERVAL_MILLISECONDS = 60_000;
const SNAPSHOT_STALL_STATEMENT_TIMEOUT_MILLISECONDS = 250;
const SNAPSHOT_STALL_PROBE_DEADLINE_MILLISECONDS = 500;
const SNAPSHOT_STALL_SLOT_LIMIT = 64;
const SNAPSHOT_STALL_SCOPE_LIMIT = 1_024;
const SNAPSHOT_STALL_SCOPE_EXPIRY_MILLISECONDS = 600_000;

/**
 * SQL interval for retrying after `attemptsExpr` consecutive failures: one minute, doubling
 * each time, capped at six hours.
 */
function backoffIntervalSql(attemptsExpr: string): string {
  return `(LEAST(21600, 60 * power(2, LEAST(${attemptsExpr} - 1, 12))) * INTERVAL '1 second')`;
}

/**
 * Bounded global cleanup for expired cursor snapshots and changes checkpoints.
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export async function sweepExpiredReportingLedgerState(
  pool: Pick<ReportingPgPool, 'query'>,
  limit = 1_000
): Promise<{ snapshotsDeleted: number; checkpointsDeleted: number }> {
  positiveInteger(limit, 'limit');
  if (limit > 10_000) throw new RangeError('limit must not exceed 10000');
  try {
    const snapshots = await pool.query(
      `WITH expired AS (
         SELECT snapshot_id FROM adcp_reporting_snapshots
          WHERE expires_at <= clock_timestamp()
          ORDER BY expires_at, snapshot_id
          FOR UPDATE SKIP LOCKED LIMIT $1
       )
       DELETE FROM adcp_reporting_snapshots target
        USING expired WHERE target.snapshot_id = expired.snapshot_id`,
      [limit]
    );
    const checkpoints = await pool.query(
      `WITH expired AS (
         SELECT checkpoint_id FROM adcp_reporting_checkpoints
          WHERE expires_at <= clock_timestamp()
          ORDER BY expires_at, checkpoint_id
          FOR UPDATE SKIP LOCKED LIMIT $1
       )
       DELETE FROM adcp_reporting_checkpoints target
        USING expired WHERE target.checkpoint_id = expired.checkpoint_id`,
      [limit]
    );
    return { snapshotsDeleted: snapshots.rowCount ?? 0, checkpointsDeleted: checkpoints.rowCount ?? 0 };
  } catch (cause) {
    throw new Error('Reporting ledger expiry cleanup failed', { cause });
  }
}

/**
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export class PostgresReportingLedgerStore
  implements ReportingLedgerStore, ReportingIssueEventStoreV1, ConfigurationScopeStoreV1
{
  /**
   * The ledger migrations, which `createReliableReportingService` surfaces as `service.setup.migrations`.
   * The row-storage and change-feed migrations are separate exports, applied when those options are on.
   */
  readonly migrations: readonly string[] = Object.freeze([
    REPORTING_LEDGER_MIGRATION,
    REPORTING_CONFIGURATION_PLANNING_END_MIGRATION,
    REPORTING_CONFIGURATION_PROJECTION_FENCE_MIGRATION,
    REPORTING_REVISION_SLICE_HISTORY_MIGRATION,
    REPORTING_REVISION_SLICE_HISTORY_TRIGGER_MIGRATION,
    REPORTING_LEDGER_SNAPSHOT_SHARDS_MIGRATION,
  ]);
  /**
   * This store records issue-lifecycle events and serves them to the issue observer (adcp-client#3648).
   * `issueEventsReady()` says whether migration `0012` installed their table; until it has, writes record none.
   */
  readonly issueEventsSupported = true as const;
  /** Set once the outbox table is seen; a table is never uninstalled under a running store. */
  private issueEventsInstalled = false;
  /**
   * Exposed so `createReportingStatusHandler` can inherit it and refuse a
   * disagreement. The store applies `health` while building the snapshot and
   * the handler projects severity afterwards, so two independently configured
   * copies of the escalation window would let a filtered periods read
   * contradict the summary.
   */
  readonly consumerMismatchEscalation?: ReportingConsumerMismatchEscalationV1;
  readonly [REPORTING_LEDGER_AUTHORITY]: ReportingLedgerAuthorityV1;
  private readonly managedDelivery: boolean;
  private readonly obligatedConsumers: PostgresReportingLedgerStoreOptions['obligatedConsumers'];
  readonly transactionalNotificationActivity: boolean;
  private readonly notificationActivityPort?: ReportingLedgerNotificationActivityPortV1<ReportingLedgerTransactionV1>;
  private readonly rowStorage: ReportingRowStorageV1;
  private readonly rowStorageWrites: boolean;
  private readonly changeFeed: boolean;
  private readonly snapshotStallThresholdMilliseconds: number;
  private readonly onSnapshotStallMetric?: PostgresReportingLedgerStoreOptions['onSnapshotStallMetric'];
  private lastSnapshotStallWarningAt = 0;
  private lastSnapshotStallCheckWarningAt = 0;
  private readonly snapshotStallScopes = new Map<string, { polledAt: number; slotFreeAt: number }>();
  private readonly producerLockTimeoutMilliseconds: number;
  private readonly terminalRepairScanNotBefore = new Map<string, number>();
  private readonly claimPositionByOwner = new Map<string, { next: number; updatedAt: number }>();
  private nextClaimPositionPruneAt = 0;

  constructor(
    private readonly pool: ReportingPgPool,
    options: PostgresReportingLedgerStoreOptions = {}
  ) {
    const producerLockTimeoutMilliseconds = options.producerLockTimeoutMilliseconds ?? 120_000;
    if (
      !Number.isSafeInteger(producerLockTimeoutMilliseconds) ||
      producerLockTimeoutMilliseconds < 1 ||
      producerLockTimeoutMilliseconds > 2_147_483_647
    ) {
      throw new RangeError('producerLockTimeoutMilliseconds must be a positive PostgreSQL millisecond timeout');
    }
    this.producerLockTimeoutMilliseconds = producerLockTimeoutMilliseconds;
    this.managedDelivery = options.managedDelivery === true;
    this.obligatedConsumers = options.obligatedConsumers;
    this[REPORTING_LEDGER_AUTHORITY] = { substrate: pool, managedDelivery: this.managedDelivery };
    const development = process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development';
    if (!development && !options.acknowledgeIsolatedDatabase) {
      throw new Error(
        'PostgresReportingLedgerStore requires an isolated database/schema or acknowledgeIsolatedDatabase: true'
      );
    }
    this.consumerMismatchEscalation = assertReportingConsumerMismatchEscalation(options.consumerMismatchEscalation);
    this.notificationActivityPort = options.notificationActivityPort;
    this.transactionalNotificationActivity = options.notificationActivityPort !== undefined;
    this.rowStorage = new ReportingRowStorageV1(pool, typeof options.rowStorage === 'object' ? options.rowStorage : {});
    this.rowStorageWrites = options.rowStorage !== undefined && options.rowStorage !== false;
    this.changeFeed = options.changeFeed === true;
    const snapshotStallThresholdMilliseconds = options.snapshotStallThresholdMilliseconds ?? 60_000;
    if (!Number.isSafeInteger(snapshotStallThresholdMilliseconds) || snapshotStallThresholdMilliseconds < 0) {
      throw new RangeError('snapshotStallThresholdMilliseconds must be a non-negative integer');
    }
    this.snapshotStallThresholdMilliseconds = snapshotStallThresholdMilliseconds;
    this.onSnapshotStallMetric = options.onSnapshotStallMetric;
  }

  /** Whether this store writes the host change feed (`changeFeed: true`). */
  get changeFeedEnabled(): boolean {
    return this.changeFeed;
  }

  /**
   * Delete expired cursor snapshots and changes checkpoints, a bounded batch
   * at a time. The store-bound form of `sweepExpiredReportingLedgerState`, for
   * hosts that hold the store but not the pool.
   */
  async sweepExpiredState(limit = 1_000): Promise<{ snapshotsDeleted: number; checkpointsDeleted: number }> {
    return sweepExpiredReportingLedgerState(this.pool, limit);
  }

  /** Append one host change-feed row inside the caller's account-locked transaction. */
  private async appendChange(
    client: ReportingLedgerTransactionV1,
    kind: ReportingChangeKindV1,
    accountId: string,
    recordId: string,
    obligationId: string
  ): Promise<void> {
    if (!this.changeFeed) return;
    await client.query(
      `INSERT INTO adcp_reporting_changes (account_id, record_kind, record_id, obligation_id) VALUES ($1, $2, $3, $4)`,
      [accountId, kind, recordId, obligationId]
    );
  }

  /**
   * Defense in depth for snapshot compaction (see `compactSupersededSnapshots`): throws `INVALID_INPUT`
   * if a writable object row binding's key template omits `{revision_key}`. Every such binding is
   * already refused when the store is configured, so this only guards a configuration changed after
   * construction; `readOnly` bindings are skipped. Called by `compactSupersededSnapshots` and by
   * service construction when compaction is enabled.
   */
  assertCompactionSafeRowBindings(): void {
    this.rowStorage.assertCompactionSafeKeyTemplates();
  }

  /** Probe and register row storage when enabled. Safe to call repeatedly. */
  async readyRowStorage(): Promise<void> {
    if (this.rowStorageWrites) await this.rowStorage.ready();
  }

  /**
   * Move legacy inline revision and adjustment rows into row storage, a
   * bounded batch at a time. Each row set is re-encoded, proven to reproduce
   * its committed binding, written, and only then removed from the ledger
   * document, in one transaction under the account lock. A document whose
   * rows do not reproduce its binding is never rewritten: it is reported in
   * `quarantined` and left inline. Pass the returned `cursor` back to resume
   * after the last examined document; it is absent once every candidate has
   * been examined. Reclaiming the freed space needs `VACUUM FULL` or an online
   * repack.
   */
  async migrateInlineRows(
    input: { limit?: number; account_id?: string; cursor?: string; bindingId?: string; signal?: AbortSignal } = {}
  ): Promise<{ migrated: number; quarantined: string[]; cursor?: string }> {
    if (!this.rowStorageWrites) throw new Error('migrateInlineRows requires rowStorage');
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
      throw new RangeError('migrateInlineRows limit must be between 1 and 10000');
    }
    let after: { at: string; id: string } | undefined;
    if (input.cursor !== undefined) {
      try {
        const parsed = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
        if (typeof parsed.at !== 'string' || typeof parsed.id !== 'string') throw new Error('invalid');
        after = { at: parsed.at, id: parsed.id };
      } catch {
        throw new RangeError('migrateInlineRows cursor is invalid');
      }
    }
    await this.rowStorage.ready();
    const candidates = await this.query<{
      kind: 'revision' | 'adjustment';
      id: string;
      account_id: string;
      at: string;
    }>(
      `SELECT kind, id, account_id, to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
         FROM (
           SELECT 'revision' AS kind, revision.revision_id AS id, obligation.account_id, revision.recorded_at
             FROM adcp_reporting_revisions revision
             JOIN adcp_reporting_obligations obligation ON obligation.obligation_id = revision.obligation_id
            WHERE revision.data ? 'rows' AND ($2::text IS NULL OR obligation.account_id = $2)
           UNION ALL
           SELECT 'adjustment', adjustment.adjustment_id, obligation.account_id, adjustment.recorded_at
             FROM adcp_reporting_adjustments adjustment
             JOIN adcp_reporting_obligations obligation ON obligation.obligation_id = adjustment.obligation_id
            WHERE adjustment.data ? 'rows' AND ($2::text IS NULL OR obligation.account_id = $2)
         ) inline_rows
        WHERE $3::timestamptz IS NULL OR (recorded_at, id) > ($3::timestamptz, $4::text)
        ORDER BY recorded_at, id
        LIMIT $1`,
      [limit + 1, input.account_id ?? null, after?.at ?? null, after?.id ?? null]
    );
    let migrated = 0;
    const quarantined: string[] = [];
    for (const candidate of candidates.rows.slice(0, limit)) {
      input.signal?.throwIfAborted();
      const table = candidate.kind === 'revision' ? 'adcp_reporting_revisions' : 'adcp_reporting_adjustments';
      const idColumn = candidate.kind === 'revision' ? 'revision_id' : 'adjustment_id';
      const outcome = await this.transaction(
        async client => {
          const locked = await client.query<JsonRow<ReportingLedgerRevisionV1 & ReportingLedgerAdjustmentV1>>(
            `SELECT data FROM ${table} WHERE ${idColumn} = $1 AND data ? 'rows' FOR UPDATE`,
            [candidate.id]
          );
          const document = locked.rows[0]?.data;
          if (!document) return 'skipped' as const;
          let prepared;
          try {
            prepared = await this.rowStorage.prepare({
              rowSetId: candidate.id,
              rowSetKind: candidate.kind,
              accountId: candidate.account_id,
              obligationId: document.reporting_obligation_id,
              rows: document.rows,
              ...(candidate.kind === 'revision'
                ? { finality: document.finality, controlTotals: document.wireRevision.control_totals }
                : {}),
              binding: document.binding,
              ...(input.bindingId ? { bindingId: input.bindingId } : {}),
            });
          } catch (error) {
            // Rows that cannot be canonicalized or no longer reproduce their
            // committed binding are reported, never rewritten.
            if (isReportingRowStoreError(error) && error.code === 'INVALID_INPUT') return 'quarantined' as const;
            throw error;
          }
          if (prepared.binding.kind !== 'postgres') {
            throw new ReportingRowStoreError(
              'INVALID_INPUT',
              'migrateInlineRows writes PostgreSQL-kind row sets; select a postgres binding for migrated rows'
            );
          }
          await this.rowStorage.writeInTransaction(client, prepared);
          await client.query(`UPDATE ${table} SET data = data - 'rows' WHERE ${idColumn} = $1`, [candidate.id]);
          return 'migrated' as const;
        },
        { preBeginAdvisoryLock: accountLock(candidate.account_id) }
      );
      if (outcome === 'migrated') migrated += 1;
      if (outcome === 'quarantined') quarantined.push(candidate.id);
    }
    const last = candidates.rows.length > limit ? candidates.rows[limit - 1] : undefined;
    return {
      migrated,
      quarantined,
      ...(last
        ? { cursor: Buffer.from(JSON.stringify({ at: last.at, id: last.id }), 'utf8').toString('base64url') }
        : {}),
    };
  }

  withConfigurationScope<Value>(
    request: ConfigurationScopeRequestV1,
    work: (scope: ConfigurationWorkV1) => Promise<Value>,
    validate: (reader: ConfigurationReaderV1, effects: ConfigurationEffectsV1) => Promise<void>
  ): Promise<ConfigurationCommitV1<Value>> {
    const enclosing = configurationScopeContext.getStore();
    if (enclosing) return enclosing.refuse(new Error('Nested reporting configuration scopes are not supported'));
    try {
      return new ConfigurationScopeSession(this.pool, request).run(work, validate);
    } catch (error) {
      return rejectedConfigurationOperation(error);
    }
  }

  withCallerConfigurationTransaction<Value>(
    transaction: ReportingPgTransaction,
    request: CallerConfigurationTransactionRequestV1,
    work: (scope: CallerConfigurationWorkV1) => Promise<Value>
  ): Promise<Value> {
    try {
      return new CallerConfigurationTransactionSession(transaction, request).run(work);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  async putConfiguration(configuration: ReportingLedgerConfigurationV1) {
    configuration = normalizeConfiguration(configuration);
    return this.transaction(
      async client => {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          `adcp-reporting-config:${configuration.account.account_id}:${configuration.delivery_config_id}`,
        ]);
        const subscriptionKey = reportingLedgerSubscriptionKeyV1(configuration);
        // Version order is a property of an account configuration's lineage. A subscription
        // installs one generation per resolved offering as its periods freeze, so an older
        // version's offering can legitimately arrive after a newer one.
        if (subscriptionKey === '') {
          const newer = await client.query<QueryResultRow & { highest: number | null }>(
            `SELECT MAX(delivery_config_version)::integer AS highest
             FROM adcp_reporting_configurations
            WHERE account_id = $1 AND delivery_config_id = $2 AND subscription_key = ''`,
            [configuration.account.account_id, configuration.delivery_config_id]
          );
          if ((newer.rows[0]?.highest ?? -1) > configuration.delivery_config_version) {
            throw new Error('Reporting configuration version cannot regress');
          }
        }
        if (configuration.historyStart !== undefined) {
          const generations = await client.query<JsonRow<ReportingLedgerConfigurationV1>>(
            `SELECT data FROM adcp_reporting_configurations
              WHERE account_id = $1 AND delivery_config_id = $2 AND subscription_key = ''`,
            [configuration.account.account_id, configuration.delivery_config_id]
          );
          assertReportingLedgerHistoryDoesNotOverlap(
            configuration,
            generations.rows.map(row => row.data)
          );
        }
        const inserted = await insertConfiguration<JsonRow<ReportingLedgerConfigurationV1>>(
          client,
          configuration,
          subscriptionKey,
          'data'
        );
        const value =
          inserted.rows[0]?.data ??
          (
            await findConfigurationGeneration<JsonRow<ReportingLedgerConfigurationV1>>(
              client,
              configuration,
              subscriptionKey,
              'data'
            )
          ).rows[0]?.data;
        if (!value || value.semanticFingerprint !== configuration.semanticFingerprint) {
          throw new Error('Immutable reporting configuration identity names different content');
        }
        return { inserted: inserted.rowCount === 1, value: clone(value) };
      },
      {
        preBeginAdvisoryLock: accountLock(configuration.account.account_id),
        lockWaitMilliseconds: this.producerLockTimeoutMilliseconds,
      }
    );
  }

  async extendConfigurationHistory(input: {
    configurationId: string;
    historyStart: string;
    historyStartOrdinal: number;
  }): Promise<ReportingLedgerConfigurationV1> {
    input = { ...input, historyStart: new Date(ReportingInstantV1Schema.parse(input.historyStart)).toISOString() };
    const found = await this.query<JsonRow<ReportingLedgerConfigurationV1>>(
      'SELECT data FROM adcp_reporting_configurations WHERE configuration_id = $1',
      [input.configurationId]
    );
    const target = found.rows[0]?.data;
    if (!target) throw new Error('Unknown reporting configuration');
    return this.transaction(
      async client => {
        // The account fence also serializes generation installation and history extension.
        const result = await client.query<JsonRow<ReportingLedgerConfigurationV1>>(
          `SELECT data FROM adcp_reporting_configurations
            WHERE account_id = $1 AND delivery_config_id = $2 AND subscription_key = ''`,
          [target.account.account_id, target.delivery_config_id]
        );
        const configurations = result.rows.map(row => row.data);
        const stored = configurations.find(value => value.configurationId === input.configurationId);
        if (!stored) throw new Error('Unknown reporting configuration');
        const schedule = reportingPeriodSchedule(stored);
        const previous =
          stored.historyStart ??
          new Date(
            schedule.boundary(
              Math.max(0, schedule.ceil(Math.max(Date.parse(stored.schedule.anchor), Date.parse(stored.installedAt))))
            )
          ).toISOString();
        if (
          !Number.isSafeInteger(input.historyStartOrdinal) ||
          schedule.boundary(input.historyStartOrdinal) !== Date.parse(input.historyStart)
        ) {
          throw new TypeError('Reporting historyStart must match its schedule ordinal');
        }
        if (compareReportingInstants(input.historyStart, previous) > 0) {
          throw new RangeError('Reporting historyStart may only move earlier');
        }
        if (stored.historyStart === input.historyStart) return clone(stored);
        const value = { ...stored, historyStart: input.historyStart, historyStartOrdinal: input.historyStartOrdinal };
        assertReportingLedgerHistoryDoesNotOverlap(value, configurations);
        await client.query(
          'UPDATE adcp_reporting_configurations SET history_start = $2, data = $3::jsonb WHERE configuration_id = $1',
          [input.configurationId, input.historyStart, JSON.stringify(value)]
        );
        return clone(value);
      },
      {
        preBeginAdvisoryLock: accountLock(target.account.account_id),
        lockWaitMilliseconds: this.producerLockTimeoutMilliseconds,
      }
    );
  }

  async endConfigurationPlanning(input: {
    account_id: string;
    configurationId: string;
    planningEnd: string;
  }): Promise<ReportingConfigurationPlanningEndResultV1> {
    const planningEnd = new Date(ReportingInstantV1Schema.parse(input.planningEnd)).toISOString();
    return this.transaction(
      async client => {
        const found = await client.query<JsonRow<ReportingLedgerConfigurationV1> & { planning_end: string | null }>(
          `SELECT ${rfc3339Microseconds('planning_end')} AS planning_end, data
             FROM adcp_reporting_configurations
            WHERE account_id = $1 AND configuration_id = $2 AND subscription_key = ''
            FOR UPDATE`,
          [input.account_id, input.configurationId]
        );
        const initial = found.rows[0]?.data;
        if (!initial) {
          throw new ReportingConfigurationGenerationChangedError({
            accountId: input.account_id,
            configurationId: input.configurationId,
          });
        }
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          `adcp-reporting-config:${input.account_id}:${initial.delivery_config_id}`,
        ]);
        const family = await client.query<JsonRow<ReportingLedgerConfigurationV1> & { planning_end: string | null }>(
          `SELECT ${rfc3339Microseconds('planning_end')} AS planning_end, data
             FROM adcp_reporting_configurations
            WHERE account_id = $1 AND delivery_config_id = $2 AND subscription_key = ''
            ORDER BY delivery_config_version, configuration_id
            FOR UPDATE`,
          [input.account_id, initial.delivery_config_id]
        );
        const configurations = family.rows.map(row => row.data);
        const storedRow = family.rows.find(row => row.data.configurationId === input.configurationId);
        const stored = storedRow?.data;
        if (!stored || !storedRow) {
          throw new ReportingConfigurationGenerationChangedError({
            accountId: input.account_id,
            configurationId: input.configurationId,
          });
        }
        const planningEndConsistent =
          stored.planningEnd === undefined
            ? storedRow.planning_end === null
            : storedRow.planning_end !== null &&
              compareReportingInstants(stored.planningEnd, storedRow.planning_end) === 0;
        if (!planningEndConsistent) {
          throw new Error('Reporting configuration planning end storage is inconsistent');
        }
        if (stored.planningEnd !== undefined) {
          if (stored.planningEnd !== planningEnd) {
            throw new ReportingConfigurationPlanningEndConflictError({
              accountId: input.account_id,
              configurationId: input.configurationId,
            });
          }
          return { outcome: 'unchanged' as const, configuration: clone(stored) };
        }
        const newerGeneration = configurations.some(
          value =>
            value.configurationId !== stored.configurationId &&
            value.delivery_config_version > stored.delivery_config_version
        );
        if (
          newerGeneration ||
          reportingLedgerConfigurationPlanningEnd(stored, configurations) < Number.POSITIVE_INFINITY
        ) {
          throw new ReportingConfigurationGenerationChangedError({
            accountId: input.account_id,
            configurationId: input.configurationId,
          });
        }
        const schedule = reportingPeriodSchedule(stored);
        const planningEndOrdinal = schedule.ceil(Date.parse(planningEnd));
        const firstOwnedOrdinal =
          stored.historyStartOrdinal ??
          Math.max(0, schedule.ceil(Math.max(Date.parse(stored.schedule.anchor), Date.parse(stored.installedAt))));
        if (schedule.boundary(planningEndOrdinal) !== Date.parse(planningEnd)) {
          throw new RangeError('Reporting planningEnd must match a frozen schedule boundary');
        }
        if (planningEndOrdinal < firstOwnedOrdinal) {
          throw new RangeError('Reporting planningEnd precedes owned coverage');
        }
        const configuration = { ...stored, planningEnd };
        const updated = await client.query(
          `UPDATE adcp_reporting_configurations
              SET planning_end = $2, data = $3::jsonb
            WHERE configuration_id = $1 AND planning_end IS NULL`,
          [input.configurationId, planningEnd, JSON.stringify(configuration)]
        );
        if (updated.rowCount !== 1) throw new Error('Reporting configuration planning end update was not applied');
        return { outcome: 'recorded' as const, configuration: clone(configuration) };
      },
      {
        preBeginAdvisoryLock: accountLock(input.account_id),
        lockWaitMilliseconds: this.producerLockTimeoutMilliseconds,
      }
    );
  }

  async recordOwedSetProgress(input: ReportingLedgerOwedSetProgressV1): Promise<ReportingLedgerConfigurationV1> {
    const { configurationId, account_id, ...progress } = input;
    return this.transaction(
      async client => {
        const found = await client.query<JsonRow<ReportingLedgerConfigurationV1>>(
          `SELECT data FROM adcp_reporting_configurations
            WHERE configuration_id = $1 AND account_id = $2 AND subscription_key <> ''
            FOR UPDATE`,
          [configurationId, account_id]
        );
        const stored = found.rows[0]?.data;
        if (!stored || !isReportingLedgerOwedSetV1(stored)) {
          throw new Error('Unknown subscription reporting configuration');
        }
        const owedSet = mergeReportingLedgerOwedSetV1(stored.owedSet, progress);
        if (JSON.stringify(owedSet) === JSON.stringify(stored.owedSet ?? null)) return clone(stored);
        const value = { ...stored, owedSet };
        // Mutable progress only: the fingerprint and every immutable field are untouched.
        await client.query(
          `UPDATE adcp_reporting_configurations SET data = jsonb_set(data, '{owedSet}', $2::jsonb, true)
            WHERE configuration_id = $1`,
          [configurationId, JSON.stringify(owedSet)]
        );
        return clone(value);
      },
      {
        preBeginAdvisoryLock: accountLock(account_id),
        lockWaitMilliseconds: this.producerLockTimeoutMilliseconds,
      }
    );
  }

  async findObligationByOrdinal(input: {
    account_id: string;
    configurationId: string;
    periodOrdinal: number;
  }): Promise<ReportingLedgerObligationV1 | null> {
    return this.one<ReportingLedgerObligationV1>(
      `SELECT data FROM adcp_reporting_obligations
        WHERE account_id = $1 AND configuration_id = $2 AND period_ordinal = $3`,
      [input.account_id, input.configurationId, input.periodOrdinal]
    );
  }

  async listConfigurations(account_id?: string): Promise<ReportingLedgerConfigurationV1[]> {
    const result = await this.query<JsonRow<ReportingLedgerConfigurationV1>>(
      `SELECT data FROM adcp_reporting_configurations
        WHERE ($1::text IS NULL OR account_id = $1)
        ORDER BY created_at, configuration_id`,
      [account_id ?? null]
    );
    return result.rows.map(row => clone(row.data));
  }

  async putObligation(obligation: ReportingLedgerObligationV1) {
    const capturedObligation = freezeConfigurationEvidence(obligation);
    return this.transaction(
      async client => {
        const replay = await client.query<JsonRow<ReportingLedgerObligationV1>>(
          `SELECT data FROM adcp_reporting_obligations
            WHERE configuration_id = $1 AND period_ordinal = $2
            FOR UPDATE`,
          [capturedObligation.configurationId, capturedObligation.periodOrdinal]
        );
        const existing = replay.rows[0]?.data;
        if (existing) {
          if (existing.semanticFingerprint !== capturedObligation.semanticFingerprint) {
            throw new Error('Immutable reporting ledger identity names different content');
          }
          return { inserted: false, value: clone(existing) };
        }
        const configurationResult = await client.query<
          JsonRow<ReportingLedgerConfigurationV1> & { subscription_key: string }
        >(
          `SELECT data, subscription_key FROM adcp_reporting_configurations
            WHERE configuration_id = $1 AND account_id = $2
            FOR UPDATE`,
          [capturedObligation.configurationId, capturedObligation.account.account_id]
        );
        const configurationRow = configurationResult.rows[0];
        if (!configurationRow) throw new ReportingLedgerPlanningEndedError();
        const configuration = configurationRow.data;
        if (
          capturedObligation.delivery_config_id !== configuration.delivery_config_id ||
          capturedObligation.delivery_config_version !== configuration.delivery_config_version
        ) {
          throw new ReportingLedgerPlanningEndedError();
        }
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          `adcp-reporting-config:${capturedObligation.account.account_id}:${configuration.delivery_config_id}`,
        ]);
        const retired = await client.query(
          `SELECT 1 FROM adcp_reporting_obligation_tombstones
            WHERE configuration_id = $1 AND period_ordinal = $2`,
          [capturedObligation.configurationId, capturedObligation.periodOrdinal]
        );
        if (retired.rows.length > 0) throw new ReportingLedgerPeriodRetiredError();
        if (configurationRow.subscription_key === '') {
          const family = await client.query<JsonRow<ReportingLedgerConfigurationV1>>(
            `SELECT data FROM adcp_reporting_configurations
              WHERE account_id = $1 AND delivery_config_id = $2 AND subscription_key = ''
              ORDER BY delivery_config_version, configuration_id
              FOR UPDATE`,
            [capturedObligation.account.account_id, configuration.delivery_config_id]
          );
          const configurations = family.rows.map(row => row.data);
          const stored = configurations.find(value => value.configurationId === capturedObligation.configurationId);
          if (!stored) throw new ReportingLedgerPlanningEndedError();
          const pending = await client.query(
            `SELECT 1 FROM adcp_reporting_configuration_projection_fences
              WHERE account_id = $1 AND delivery_config_id = $2
              LIMIT 1`,
            [capturedObligation.account.account_id, configuration.delivery_config_id]
          );
          const periodStart = Date.parse(capturedObligation.period.start);
          const ownedStart = stored.historyStart
            ? Date.parse(stored.historyStart)
            : Math.max(Date.parse(stored.schedule.anchor), Date.parse(stored.installedAt));
          const planningEnd = reportingLedgerConfigurationPlanningEnd(stored, configurations);
          if (pending.rows.length > 0 || periodStart < ownedStart || periodStart >= planningEnd) {
            throw new ReportingLedgerPlanningEndedError();
          }
        }
        const inserted = await client.query<JsonRow<ReportingLedgerObligationV1>>(
          `INSERT INTO adcp_reporting_obligations
             (obligation_id, configuration_id, account_id, period_ordinal, period_start, period_end,
              next_attempt_at, state, semantic_fingerprint, data, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, clock_timestamp())
           ON CONFLICT DO NOTHING RETURNING data`,
          [
            capturedObligation.reporting_obligation_id,
            capturedObligation.configurationId,
            capturedObligation.account.account_id,
            capturedObligation.periodOrdinal,
            capturedObligation.period.start,
            capturedObligation.period.end,
            capturedObligation.nextAttemptAt,
            capturedObligation.state,
            capturedObligation.semanticFingerprint,
            JSON.stringify(capturedObligation),
          ]
        );
        if (inserted.rowCount !== 1) {
          const resolved = await client.query<JsonRow<ReportingLedgerObligationV1>>(
            `SELECT data FROM adcp_reporting_obligations
              WHERE configuration_id = $1 AND period_ordinal = $2`,
            [capturedObligation.configurationId, capturedObligation.periodOrdinal]
          );
          const value = resolved.rows[0]?.data;
          if (!value) throw new ReportingLedgerPlanningEndedError();
          if (value.semanticFingerprint !== capturedObligation.semanticFingerprint) {
            throw new Error('Immutable reporting ledger identity names different content');
          }
          return { inserted: false, value: clone(value) };
        }
        if (this.changeFeed) {
          await this.appendChange(
            client,
            'obligation',
            capturedObligation.account.account_id,
            capturedObligation.reporting_obligation_id,
            capturedObligation.reporting_obligation_id
          );
        }
        return { inserted: true, value: clone(inserted.rows[0]!.data) };
      },
      {
        preBeginAdvisoryLock: accountLock(capturedObligation.account.account_id),
        lockWaitMilliseconds: this.producerLockTimeoutMilliseconds,
      }
    );
  }

  async getObligation(id: string, account_id?: string): Promise<ReportingLedgerObligationV1 | null> {
    return this.one<ReportingLedgerObligationV1>(
      `SELECT data FROM adcp_reporting_obligations
        WHERE obligation_id = $1 AND ($2::text IS NULL OR account_id = $2)`,
      [id, account_id ?? null]
    );
  }

  /** Periods retired by retention; planners treat them as already covered. */
  async listRetiredObligationOrdinals(
    account_id?: string
  ): Promise<{ configurationId: string; periodOrdinal: number }[]> {
    const result = await this.query<{ configuration_id: string; period_ordinal: string }>(
      `SELECT configuration_id, period_ordinal FROM adcp_reporting_obligation_tombstones
        WHERE ($1::text IS NULL OR account_id = $1) ORDER BY configuration_id, period_ordinal`,
      [account_id ?? null]
    );
    return result.rows.map(row => ({
      configurationId: row.configuration_id,
      periodOrdinal: Number(row.period_ordinal),
    }));
  }

  async listObligations(account_id?: string): Promise<ReportingLedgerObligationV1[]> {
    const result = await this.query<JsonRow<ReportingLedgerObligationV1>>(
      `SELECT data FROM adcp_reporting_obligations
        WHERE ($1::text IS NULL OR account_id = $1) ORDER BY period_start, obligation_id`,
      [account_id ?? null]
    );
    return result.rows.map(row => clone(row.data));
  }

  async listLifecycleDueObligations(input: {
    ledgerAsOf: string;
    account_id?: string;
    limit: number;
  }): Promise<ReportingLedgerObligationV1[]> {
    positiveInteger(input.limit, 'limit');
    if (input.limit > 1_000) throw new RangeError('limit must not exceed 1000');
    if (!Number.isFinite(Date.parse(input.ledgerAsOf))) throw new TypeError('ledgerAsOf must be an RFC 3339 instant');
    // The managed arm names managed tables, and PostgreSQL resolves those at
    // parse time regardless of any runtime guard — so a Core-only deployment
    // would fail on "relation does not exist". Include it only when the
    // managed schema is actually present.
    const managedDueArm = (await this.managedDueTablesReady()) ? MANAGED_DUE_ARM : '';
    const result = await this.query<JsonRow<ReportingLedgerObligationV1>>(
      `SELECT obligation.data FROM adcp_reporting_obligations obligation
       LEFT JOIN LATERAL (
         SELECT transition.data->>'health' AS health, transition.occurred_at
           FROM adcp_reporting_transitions transition
          WHERE transition.obligation_id = obligation.obligation_id
          ORDER BY transition.transition_sequence DESC LIMIT 1
       ) latest ON TRUE
       LEFT JOIN adcp_reporting_lifecycle_state state
              ON state.obligation_id = obligation.obligation_id
       CROSS JOIN LATERAL (
         -- A reconcile that changed no health still has to count as work done,
         -- or a managed change with no health effect keeps the obligation due
         -- forever and, at small page sizes, starves everything behind it.
         SELECT GREATEST(
                  COALESCE(state.processed_at, obligation.created_at),
                  COALESCE(latest.occurred_at, obligation.created_at)
                ) AS since
       ) watermark
       WHERE ($1::text IS NULL OR obligation.account_id = $1)
         AND ((COALESCE(latest.health, 'waiting') = 'waiting'
               AND (obligation.data->>'expectedAt')::timestamptz <= $2)
           OR (latest.health = 'delayed'
               AND (obligation.data->>'recoveryDeadlineAt')::timestamptz <= $2)
           OR (obligation.state = 'terminal'
               AND COALESCE(latest.health, 'waiting') <> 'complete'
               AND EXISTS (
                 SELECT 1 FROM adcp_reporting_revisions revision
                  WHERE revision.obligation_id = obligation.obligation_id
               ))
${managedDueArm}       )
         -- A tenant that keeps failing must not monopolise every sweep. Its
         -- backoff cursor holds it out of selection until it is due again,
         -- while processed_at ordering still favours whoever has waited
         -- longest among the eligible.
         AND (state.next_attempt_at IS NULL OR state.next_attempt_at <= $2)
       ORDER BY watermark.since, LEAST(
         (obligation.data->>'expectedAt')::timestamptz,
         (obligation.data->>'recoveryDeadlineAt')::timestamptz
       ), obligation.obligation_id
       LIMIT $3`,
      [input.account_id ?? null, input.ledgerAsOf, input.limit]
    );
    return result.rows.map(row => clone(row.data));
  }

  async updateObligation(
    obligation: ReportingLedgerObligationV1,
    lease: ReportingLedgerLeaseV1,
    issue?: ReportingLedgerIssueV1
  ): Promise<void> {
    assertLeaseTarget(obligation.reporting_obligation_id, lease);
    await this.transaction(
      async client => {
        const result = await client.query(
          `UPDATE adcp_reporting_obligations
          SET next_attempt_at = $2, state = $3, data = $4::jsonb, changed_at = clock_timestamp()
        WHERE obligation_id = $1 AND semantic_fingerprint = $5
          AND lease_owner = $6 AND lease_generation = $7 AND lease_expires_at > clock_timestamp()`,
          [
            obligation.reporting_obligation_id,
            obligation.nextAttemptAt,
            obligation.state,
            JSON.stringify(obligation),
            obligation.semanticFingerprint,
            lease.owner,
            lease.generation,
          ]
        );
        if (result.rowCount !== 1) throw new ReportingLedgerLeaseLostError();
        await this.appendChange(
          client,
          'obligation',
          lease.obligation.account.account_id,
          obligation.reporting_obligation_id,
          obligation.reporting_obligation_id
        );
        if (issue) {
          if (issue.reporting_obligation_id !== obligation.reporting_obligation_id) {
            throw new Error('Reporting issue must belong to the leased obligation');
          }
          issue = await this.normalizeUnreadableMarkOn(client, issue);
          const issueResult = await client.query(
            `INSERT INTO adcp_reporting_issues (issue_id, obligation_id, data, observed_at, resolved_at)
             VALUES ($1, $2, $3::jsonb, $4, $5)
             -- rc.3 fixes opened_at at first emission: it MUST NOT advance while
             -- the same issue_id is re-emitted, including across the delayed ->
             -- action_required severity change that re-upserts this row. Keep the
             -- stored anchor and let every other field advance.
             ON CONFLICT (issue_id) DO UPDATE SET
               data = jsonb_set(EXCLUDED.data, '{openedAt}', COALESCE(adcp_reporting_issues.data -> 'openedAt', EXCLUDED.data -> 'openedAt')),
               observed_at = EXCLUDED.observed_at,
               resolved_at = EXCLUDED.resolved_at,
               changed_at = clock_timestamp()
             WHERE adcp_reporting_issues.obligation_id = EXCLUDED.obligation_id`,
            [
              issue.issueId,
              issue.reporting_obligation_id,
              JSON.stringify(issue),
              issue.observedAt,
              issue.resolvedAt ?? null,
            ]
          );
          if (issueResult.rowCount !== 1) throw new Error('Reporting issue identity belongs to another obligation');
          await this.settleUnreadableMarkOn(client, issue);
        }
      },
      {
        preBeginAdvisoryLock: accountLock(obligation.account.account_id),
        lockWaitMilliseconds: this.producerLockTimeoutMilliseconds,
      }
    );
  }

  async claimObligation(input: {
    owner: string;
    now: string;
    leaseMilliseconds: number;
    account_id?: string;
    configurationId?: string;
    reporting_obligation_id?: string;
    excludeConfigurationIds?: string[];
    excludeHistoryOfferingIds?: string[];
    preferHistory?: boolean;
  }): Promise<ReportingLedgerLeaseV1 | null> {
    positiveInteger(input.leaseMilliseconds, 'leaseMilliseconds');
    if (!Number.isFinite(Date.parse(input.now))) throw new TypeError('now must be an RFC 3339 instant');
    const params = [
      input.owner,
      input.now,
      input.leaseMilliseconds,
      input.account_id ?? null,
      input.excludeHistoryOfferingIds ?? [],
      input.configurationId ?? null,
      input.excludeConfigurationIds ?? [],
      input.reporting_obligation_id ?? null,
    ];
    const claimTime = Date.now();
    if (claimTime >= this.nextClaimPositionPruneAt) {
      for (const [owner, position] of this.claimPositionByOwner) {
        if (position.updatedAt + CLAIM_POSITION_TTL_MS <= claimTime) this.claimPositionByOwner.delete(owner);
      }
      this.nextClaimPositionPruneAt = claimTime + CLAIM_POSITION_PRUNE_INTERVAL_MS;
    }
    let preferIntraday = false;
    let preferNewestDueIntraday = false;
    if (!input.preferHistory && !input.configurationId && !input.reporting_obligation_id) {
      const position = this.claimPositionByOwner.get(input.owner)?.next ?? 0;
      preferIntraday = position % INTRADAY_CLAIM_INTERVAL === INTRADAY_CLAIM_INTERVAL - 1;
      preferNewestDueIntraday =
        preferIntraday && Math.floor(position / INTRADAY_CLAIM_INTERVAL) % INTRADAY_FRESHNESS_TURN_INTERVAL === 0;
      // The producer uses a fresh owner per pass. Expire short passes and release complete ones.
      if (position === CLAIM_POSITION_CYCLE - 1) this.claimPositionByOwner.delete(input.owner);
      else this.claimPositionByOwner.set(input.owner, { next: position + 1, updatedAt: claimTime });
    }
    const reportPriority = `CASE WHEN data->'schedule'->>'periodMilliseconds' = '86400000'
      OR data->>'requiredFinality' = 'official' THEN ${preferIntraday ? 1 : 0} ELSE ${preferIntraday ? 0 : 1} END`;
    const livePt5m = `data->'schedule'->>'periodMilliseconds' = '300000'
      AND data->>'requiredFinality' <> 'official'`;
    const intradayFreshnessOrder = preferNewestDueIntraday
      ? `CASE WHEN ${livePt5m} THEN 0 ELSE 1 END,
         CASE WHEN ${livePt5m} THEN period_end END DESC NULLS LAST, `
      : '';
    const historyPriority = `(COALESCE(data->>'history', 'false') = 'true')${input.preferHistory ? ' DESC' : ''}`;
    const claimOrder = `${historyPriority}, ${reportPriority}, ${intradayFreshnessOrder}next_attempt_at, obligation_id`;
    const result = await this.query<
      QueryResultRow & { data: ReportingLedgerObligationV1; lease_generation: string; lease_expires_at: Date }
    >(
      `WITH candidate AS (
         SELECT obligation_id FROM adcp_reporting_obligations
          WHERE state = 'pending' AND next_attempt_at <= $2
            AND ($4::text IS NULL OR account_id = $4)
            AND ($6::text IS NULL OR configuration_id = $6)
            AND ($8::text IS NULL OR obligation_id = $8)
            AND NOT (configuration_id = ANY($7::text[]))
            AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
            AND (COALESCE(data->>'history', 'false') <> 'true'
              OR NOT (data->>'offeringId' = ANY($5::text[])))
          ORDER BY ${claimOrder}
          FOR UPDATE SKIP LOCKED LIMIT 1
       )
       UPDATE adcp_reporting_obligations obligation
          SET lease_owner = $1, lease_generation = lease_generation + 1,
              lease_expires_at = clock_timestamp() + ($3::bigint * INTERVAL '1 millisecond')
         FROM candidate WHERE obligation.obligation_id = candidate.obligation_id
       RETURNING obligation.data, obligation.lease_generation::text, obligation.lease_expires_at`,
      params
    );
    let row = result.rows[0];
    if (!row) {
      const repairScanNow = Date.now();
      const terminalRepairScanKey = canonicalize({
        account_id: input.account_id ?? null,
        configurationId: input.configurationId ?? null,
        reporting_obligation_id: input.reporting_obligation_id ?? null,
        excludeConfigurationIds: [...new Set(input.excludeConfigurationIds ?? [])].sort(),
        excludeHistoryOfferingIds: [...new Set(input.excludeHistoryOfferingIds ?? [])].sort(),
      });
      for (const [key, notBefore] of this.terminalRepairScanNotBefore) {
        if (notBefore <= repairScanNow) this.terminalRepairScanNotBefore.delete(key);
      }
      if (this.terminalRepairScanNotBefore.has(terminalRepairScanKey)) return null;
      const repair = await this.query<
        QueryResultRow & { data: ReportingLedgerObligationV1; lease_generation: string; lease_expires_at: Date }
      >(
        `WITH candidate AS (
           SELECT obligation_id FROM adcp_reporting_obligations
            WHERE state = 'terminal'
              AND data->>'requiredFinality' = 'official'
              AND data->'mediaBuyIds' = '[]'::jsonb
              AND data->'constituents' = '[]'::jsonb
              AND data->'coverage'->>'status' = 'full'
              AND data->'coverage'->'mediaBuyIds' = '[]'::jsonb
              AND NOT EXISTS (
                SELECT 1 FROM adcp_reporting_revisions revision
                 WHERE revision.obligation_id = adcp_reporting_obligations.obligation_id
              )
              AND next_attempt_at <= $2
              AND ($4::text IS NULL OR account_id = $4)
              AND ($6::text IS NULL OR configuration_id = $6)
              AND ($8::text IS NULL OR obligation_id = $8)
              AND NOT (configuration_id = ANY($7::text[]))
              AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
              AND (COALESCE(data->>'history', 'false') <> 'true'
                OR NOT (data->>'offeringId' = ANY($5::text[])))
            ORDER BY ${claimOrder}
            FOR UPDATE SKIP LOCKED LIMIT 1
         )
         UPDATE adcp_reporting_obligations obligation
            SET lease_owner = $1, lease_generation = lease_generation + 1,
                lease_expires_at = clock_timestamp() + ($3::bigint * INTERVAL '1 millisecond')
           FROM candidate WHERE obligation.obligation_id = candidate.obligation_id
         RETURNING obligation.data, obligation.lease_generation::text, obligation.lease_expires_at`,
        params
      );
      row = repair.rows[0];
      if (!row) {
        this.terminalRepairScanNotBefore.set(terminalRepairScanKey, repairScanNow + TERMINAL_REPAIR_SCAN_COOLDOWN_MS);
      }
    }
    return row
      ? {
          obligation: clone(row.data),
          owner: input.owner,
          generation: Number(row.lease_generation),
          expiresAt: row.lease_expires_at.toISOString(),
        }
      : null;
  }

  async releaseObligationLease(lease: ReportingLedgerLeaseV1): Promise<void> {
    await this.query(
      `UPDATE adcp_reporting_obligations SET lease_owner = NULL, lease_expires_at = NULL
        WHERE obligation_id = $1 AND lease_owner = $2 AND lease_generation = $3`,
      [lease.obligation.reporting_obligation_id, lease.owner, lease.generation]
    );
  }

  async commitRevision(revision: ReportingLedgerRevisionV1, lease: ReportingLedgerLeaseV1) {
    assertLeaseTarget(revision.reporting_obligation_id, lease);
    validateRevisionBinding(revision);
    const prepared = this.rowStorageWrites
      ? await this.rowStorage.prepare({
          rowSetId: revision.reporting_revision_id,
          rowSetKind: 'revision',
          accountId: lease.obligation.account.account_id,
          obligationId: revision.reporting_obligation_id,
          rows: revision.rows,
          finality: revision.finality,
          periodStart: lease.obligation.period.start,
          sourceTimezone: lease.obligation.period.sourceTimezone,
          binding: revision.binding,
          controlTotals: revision.wireRevision.control_totals,
        })
      : undefined;
    const upload =
      prepared?.binding.kind === 'object'
        ? await this.uploadRowSetUnlessCommitted(prepared, lease, 'adcp_reporting_revisions', 'revision_id')
        : undefined;
    const port = this.notificationActivityPort?.recordLedgerChanged ? this.notificationActivityPort : undefined;
    const result = await this.putImmutable(
      `WITH leased_obligation AS (
         SELECT * FROM adcp_reporting_obligations obligation
          WHERE obligation.obligation_id = $2
            AND obligation.lease_owner = $9 AND obligation.lease_generation = $10
            AND obligation.lease_expires_at > clock_timestamp()
          FOR UPDATE
       )
       INSERT INTO adcp_reporting_revisions
         (revision_id, obligation_id, revision_number, finality, kind,
          supersedes_revision_id, content_sha256, data, created_at)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8::jsonb, clock_timestamp()
         FROM leased_obligation obligation
        WHERE NOT EXISTS (
            SELECT 1 FROM adcp_reporting_revisions terminal_revision
             WHERE terminal_revision.obligation_id = obligation.obligation_id
               AND terminal_revision.finality = 'official'
          )
          AND $3 = COALESCE((
            SELECT MAX(sequence_revision.revision_number) + 1
              FROM adcp_reporting_revisions sequence_revision
             WHERE sequence_revision.obligation_id = obligation.obligation_id
          ), 1)
          AND (($3 = 1 AND $6::text IS NULL) OR $6 = (
            SELECT predecessor.revision_id FROM adcp_reporting_revisions predecessor
             WHERE predecessor.obligation_id = obligation.obligation_id
               AND predecessor.revision_number = $3 - 1
          ))
       ON CONFLICT DO NOTHING RETURNING data`,
      [
        revision.reporting_revision_id,
        revision.reporting_obligation_id,
        revision.revisionNumber,
        revision.finality,
        revision.kind,
        revision.supersedes_reporting_revision_id ?? null,
        revision.binding.sha256,
        JSON.stringify(prepared ? withoutRows(revision) : revision),
        lease.owner,
        lease.generation,
      ],
      'SELECT data FROM adcp_reporting_revisions WHERE obligation_id = $1 AND revision_number = $2',
      [revision.reporting_obligation_id, revision.revisionNumber],
      revision,
      revisionIdentityFingerprint,
      accountLock(lease.obligation.account.account_id),
      {
        obligationId: revision.reporting_obligation_id,
        owner: lease.owner,
        generation: lease.generation,
      },
      revisionLegacyCanonicalDigestReplay,
      async (client, committed) => {
        if (prepared) await this.writePreparedRowSet(client, prepared, upload);
        const earlierRevisionInSlice =
          !port || revision.finality !== 'snapshot' || revision.binding.rowCount !== 0
            ? true
            : await hasEarlierRevisionInSlice(client, lease.obligation, revision.reporting_revision_id);
        await this.appendChange(
          client,
          'revision',
          lease.obligation.account.account_id,
          revision.reporting_revision_id,
          revision.reporting_obligation_id
        );
        await port?.recordLedgerChanged!(
          {
            obligation: lease.obligation,
            revision: withRows(committed, revision.rows),
            hasEarlierRevisionInSlice: earlierRevisionInSlice,
          },
          client
        );
        // A restatement can make a consumer's leaf conflict (or anchor one filed before any revision), or
        // clear one. Recorded under the account lock this commit holds.
        if (await this.issueEventsOn(client)) {
          await settleIssueObligationOn(client, revision.reporting_obligation_id, await databaseInstantOn(client));
        }
      },
      true
    );
    return { inserted: result.inserted, value: withRows(result.value, revision.rows) };
  }

  async getRevision(id: string, accountId: string): Promise<ReportingLedgerRevisionV1 | null> {
    const revision = await this.one<ReportingLedgerRevisionV1>(
      `SELECT revision.data FROM adcp_reporting_revisions revision
         JOIN adcp_reporting_obligations obligation ON obligation.obligation_id = revision.obligation_id
        WHERE revision.revision_id = $1 AND obligation.account_id = $2`,
      [id, accountId]
    );
    return revision ? this.hydrateRevision(revision, accountId) : null;
  }

  async getRevisionMetadata(id: string, accountId: string): Promise<ReportingLedgerRevisionMetadataV1 | null> {
    return this.one<ReportingLedgerRevisionMetadataV1>(
      `SELECT revision.data - 'rows' AS data FROM adcp_reporting_revisions revision
         JOIN adcp_reporting_obligations obligation ON obligation.obligation_id = revision.obligation_id
        WHERE revision.revision_id = $1 AND obligation.account_id = $2`,
      [id, accountId]
    );
  }

  async readRevisionRows(input: ReportingRevisionRowsReadV1): Promise<ReportingRevisionRowsPageV1 | null> {
    if (
      !Number.isSafeInteger(input.offset) ||
      input.offset < 0 ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1
    ) {
      throw new RangeError('Reporting row page bounds are invalid');
    }
    // Inline (legacy) rows are sliced inside PostgreSQL so a page never
    // ships the whole revision; chunked rows are read segment by segment and
    // verified before release.
    const result = await this.query<{ inline: boolean; total: number | null; rows: Record<string, unknown>[] | null }>(
      `SELECT revision.data ? 'rows' AS inline,
              CASE WHEN revision.data ? 'rows' THEN jsonb_array_length(revision.data->'rows') END AS total,
              CASE WHEN revision.data ? 'rows' THEN jsonb_path_query_array(
                revision.data->'rows',
                '$[$from to $to]',
                jsonb_build_object('from', $3::bigint, 'to', $3::bigint + $4::bigint - 1)
              ) END AS rows
         FROM adcp_reporting_revisions revision
         JOIN adcp_reporting_obligations obligation ON obligation.obligation_id = revision.obligation_id
        WHERE revision.revision_id = $1 AND obligation.account_id = $2`,
      [input.reporting_revision_id, input.account_id, input.offset, input.limit]
    );
    const row = result.rows[0];
    if (!row) return null;
    if (row.inline) return { rows: clone(row.rows ?? []), total: Number(row.total) };
    const handle = await this.rowStorage.find(input.reporting_revision_id, input.account_id);
    if (!handle) throw new ReportingRowStoreError('ROWS_INTEGRITY_FAILED', 'revision rows are not recorded');
    if (input.offset >= handle.rowCount) return { rows: [], total: handle.rowCount };
    return {
      rows: await this.rowStorage.readPage(handle, input.offset, input.limit, input.signal),
      total: handle.rowCount,
    };
  }

  async listRevisions(obligationId: string): Promise<ReportingLedgerRevisionV1[]> {
    const result = await this.query<JsonRow<ReportingLedgerRevisionV1> & { account_id: string }>(
      `SELECT revision.data, obligation.account_id FROM adcp_reporting_revisions revision
         JOIN adcp_reporting_obligations obligation ON obligation.obligation_id = revision.obligation_id
        WHERE revision.obligation_id = $1
        ORDER BY revision.revision_number, revision.revision_id`,
      [obligationId]
    );
    const revisions: ReportingLedgerRevisionV1[] = [];
    for (const row of result.rows) {
      try {
        revisions.push(await this.hydrateRevision(clone(row.data), row.account_id));
      } catch (error) {
        // Compacted content is gone by design (see compactSupersededSnapshots);
        // `listRevisionMetadata` still lists the revision.
        if (isReportingRowStoreError(error) && error.code === 'ROWS_EXPIRED') continue;
        throw error;
      }
    }
    return revisions;
  }

  async listRevisionMetadata(obligationId: string, accountId?: string): Promise<ReportingLedgerRevisionMetadataV1[]> {
    const result = await this.query<JsonRow<ReportingLedgerRevisionMetadataV1>>(
      `SELECT revision.data - 'rows' AS data FROM adcp_reporting_revisions revision
         JOIN adcp_reporting_obligations obligation ON obligation.obligation_id = revision.obligation_id
        WHERE revision.obligation_id = $1 AND ($2::text IS NULL OR obligation.account_id = $2)
        ORDER BY revision.revision_number, revision.revision_id`,
      [obligationId, accountId ?? null]
    );
    return result.rows.map(row => clone(row.data));
  }

  async commitAdjustment(adjustment: ReportingLedgerAdjustmentV1, lease: ReportingLedgerLeaseV1) {
    assertLeaseTarget(adjustment.reporting_obligation_id, lease);
    validateBoundRows(adjustment);
    const prepared = this.rowStorageWrites
      ? await this.rowStorage.prepare({
          rowSetId: adjustment.reporting_adjustment_id,
          rowSetKind: 'adjustment',
          accountId: lease.obligation.account.account_id,
          obligationId: adjustment.reporting_obligation_id,
          rows: adjustment.rows,
          periodStart: lease.obligation.period.start,
          sourceTimezone: lease.obligation.period.sourceTimezone,
          binding: adjustment.binding,
        })
      : undefined;
    const upload =
      prepared?.binding.kind === 'object'
        ? await this.uploadRowSetUnlessCommitted(prepared, lease, 'adcp_reporting_adjustments', 'adjustment_id')
        : undefined;
    const port = this.notificationActivityPort?.recordLedgerChanged ? this.notificationActivityPort : undefined;
    const result = await this.putImmutable(
      `WITH leased_obligation AS (
         SELECT * FROM adcp_reporting_obligations obligation
          WHERE obligation.obligation_id = $2
            AND obligation.lease_owner = $7 AND obligation.lease_generation = $8
            AND obligation.lease_expires_at > clock_timestamp()
          FOR UPDATE
       )
       INSERT INTO adcp_reporting_adjustments
         (adjustment_id, obligation_id, adjusts_revision_id, adjustment_number,
          content_sha256, data, created_at)
       SELECT $1, $2, $3, $4, $5, $6::jsonb, clock_timestamp()
         FROM leased_obligation obligation
        WHERE EXISTS (
            SELECT 1 FROM adcp_reporting_revisions official_revision
             WHERE official_revision.obligation_id = obligation.obligation_id
               AND official_revision.revision_id = $3
               AND official_revision.finality = 'official'
          )
          AND $4 = COALESCE((
            SELECT MAX(sequence_adjustment.adjustment_number) + 1
              FROM adcp_reporting_adjustments sequence_adjustment
             WHERE sequence_adjustment.obligation_id = obligation.obligation_id
          ), 1)
       ON CONFLICT DO NOTHING RETURNING data`,
      [
        adjustment.reporting_adjustment_id,
        adjustment.reporting_obligation_id,
        adjustment.adjusts_reporting_revision_id,
        adjustment.adjustmentNumber,
        adjustment.binding.sha256,
        JSON.stringify(prepared ? withoutRows(adjustment) : adjustment),
        lease.owner,
        lease.generation,
      ],
      'SELECT data FROM adcp_reporting_adjustments WHERE obligation_id = $1 AND adjustment_number = $2',
      [adjustment.reporting_obligation_id, adjustment.adjustmentNumber],
      adjustment,
      adjustmentIdentityFingerprint,
      accountLock(lease.obligation.account.account_id),
      {
        obligationId: adjustment.reporting_obligation_id,
        owner: lease.owner,
        generation: lease.generation,
      },
      adjustmentLegacyCanonicalDigestReplay,
      prepared || port || this.changeFeed
        ? async (client, committed) => {
            if (prepared) await this.writePreparedRowSet(client, prepared, upload);
            await this.appendChange(
              client,
              'adjustment',
              lease.obligation.account.account_id,
              adjustment.reporting_adjustment_id,
              adjustment.reporting_obligation_id
            );
            await port?.recordLedgerChanged!(
              { obligation: lease.obligation, adjustment: withRows(committed, adjustment.rows) },
              client
            );
          }
        : undefined,
      true
    );
    return { inserted: result.inserted, value: withRows(result.value, adjustment.rows) };
  }

  async listAdjustments(obligationId: string): Promise<ReportingLedgerAdjustmentV1[]> {
    const result = await this.query<JsonRow<ReportingLedgerAdjustmentV1> & { account_id: string }>(
      `SELECT adjustment.data, obligation.account_id FROM adcp_reporting_adjustments adjustment
         JOIN adcp_reporting_obligations obligation ON obligation.obligation_id = adjustment.obligation_id
        WHERE adjustment.obligation_id = $1
        ORDER BY adjustment.adjustment_number, adjustment.adjustment_id`,
      [obligationId]
    );
    const adjustments: ReportingLedgerAdjustmentV1[] = [];
    for (const row of result.rows) {
      const adjustment = clone(row.data);
      if (Array.isArray(adjustment.rows)) {
        adjustments.push(adjustment);
        continue;
      }
      const handle = await this.rowStorage.find(adjustment.reporting_adjustment_id, row.account_id);
      if (!handle) throw new ReportingRowStoreError('ROWS_INTEGRITY_FAILED', 'adjustment rows are not recorded');
      adjustments.push({ ...adjustment, rows: await this.rowStorage.readAll(handle) });
    }
    return adjustments;
  }

  /**
   * The obligation's current revision header: its official revision if one
   * exists, otherwise its highest-numbered snapshot. An official revision is
   * terminal, so this is always the highest revision number — one index
   * lookup. Rows are read separately through `readRevisionRows`.
   */
  async getCurrentRevision(input: {
    account_id: string;
    reporting_obligation_id: string;
  }): Promise<ReportingLedgerRevisionMetadataV1 | null> {
    return this.one<ReportingLedgerRevisionMetadataV1>(
      `SELECT revision.data - 'rows' AS data
         FROM adcp_reporting_obligations obligation
         JOIN LATERAL (
           SELECT data FROM adcp_reporting_revisions current_revision
            WHERE current_revision.obligation_id = obligation.obligation_id
            ORDER BY current_revision.revision_number DESC LIMIT 1
         ) revision ON TRUE
        WHERE obligation.obligation_id = $1 AND obligation.account_id = $2`,
      [input.reporting_obligation_id, input.account_id]
    );
  }

  /**
   * Current revision headers for an account's obligations whose period starts
   * in `[period_start_from, period_start_to)`, ordered by period start.
   * Obligations without a revision yet are omitted. Page with `cursor`.
   */
  async listCurrentRevisions(input: {
    account_id: string;
    period_start_from: string;
    period_start_to: string;
    delivery_config_id?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ revisions: ReportingLedgerRevisionMetadataV1[]; cursor?: string }> {
    const limit = input.limit ?? 100;
    positiveInteger(limit, 'limit');
    if (limit > 1_000) throw new RangeError('listCurrentRevisions limit must not exceed 1000');
    let after: { start: string; id: string } | undefined;
    if (input.cursor !== undefined) {
      try {
        const parsed = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
        if (typeof parsed.start !== 'string' || typeof parsed.id !== 'string') throw new Error('invalid');
        after = { start: parsed.start, id: parsed.id };
      } catch {
        throw new RangeError('listCurrentRevisions cursor is invalid');
      }
    }
    const result = await this.query<JsonRow<ReportingLedgerRevisionMetadataV1> & { start: string; id: string }>(
      `SELECT revision.data - 'rows' AS data,
              to_char(obligation.period_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS start,
              obligation.obligation_id AS id
         FROM adcp_reporting_obligations obligation
         JOIN LATERAL (
           SELECT data FROM adcp_reporting_revisions current_revision
            WHERE current_revision.obligation_id = obligation.obligation_id
            ORDER BY current_revision.revision_number DESC LIMIT 1
         ) revision ON TRUE
        WHERE obligation.account_id = $1
          AND obligation.period_start >= $2::timestamptz AND obligation.period_start < $3::timestamptz
          AND ($4::text IS NULL OR obligation.data->>'delivery_config_id' = $4)
          AND ($5::timestamptz IS NULL
               OR (obligation.period_start, obligation.obligation_id) > ($5::timestamptz, $6::text))
        ORDER BY obligation.period_start, obligation.obligation_id
        LIMIT $7`,
      [
        input.account_id,
        input.period_start_from,
        input.period_start_to,
        input.delivery_config_id ?? null,
        after?.start ?? null,
        after?.id ?? null,
        limit + 1,
      ]
    );
    const page = result.rows.slice(0, limit);
    const last = result.rows.length > limit ? page.at(-1) : undefined;
    return {
      revisions: page.map(row => clone(row.data)),
      ...(last
        ? { cursor: Buffer.from(JSON.stringify({ start: last.start, id: last.id }), 'utf8').toString('base64url') }
        : {}),
    };
  }

  /**
   * Host change feed. Omit `cursor` to start from the oldest retained change.
   * Every feed, account-scoped or deployment-wide, orders by `(xid, seq)` and
   * returns only changes whose transaction precedes every transaction still in
   * flight (`xid < pg_snapshot_xmin(pg_current_snapshot())`), so no commit is
   * ever skipped and the order does not depend on the account lock. An empty
   * page can therefore mean either caught up or held back by an older open
   * transaction. A ledger database must have exactly one writer SDK; see
   * `docs/guides/REPORTING-LEDGER.md`. A cursor older
   * than the retained history throws `ReportingChangeCursorExpiredError`;
   * resynchronize from `listCurrentRevisions`.
   *
   * An account cursor issued before the account feed ordered by `(xid, seq)`
   * carries a `seq` and no `xid`. It is accepted and mapped to a position that
   * cannot skip a change: the lowest transaction id any change after its `seq`
   * could have (the smaller of the oldest such change's `xid` and the reading
   * snapshot's `xmin`). That position can hand out a few changes the consumer
   * already read, those with a lower `seq` and a higher `xid`, so consumers must
   * treat redelivery as normal. The page returns a cursor in the new format.
   * A legacy cursor fails closed with `CURSOR_EXPIRED` when a change with a
   * higher `seq` has been pruned.
   *
   * A read without a `cursor` can throw `ReportingChangeCursorExpiredError`
   * (`code === 'CURSOR_EXPIRED'`) too. The horizon is re-read after the page,
   * so a prune that commits mid-read rejects the page instead of returning one
   * that silently skips the pruned changes. Retrying the read starts from the
   * new, later horizon. Match on `error.code` rather than `instanceof`, which
   * fails when the error crosses a CJS/ESM module boundary.
   */
  async changesAfter(
    input: {
      cursor?: string;
      account_id?: string;
      kinds?: readonly ReportingChangeKindV1[];
      limit?: number;
    } = {}
  ): Promise<ReportingChangesPageV1> {
    if (!this.changeFeed) throw new Error('changesAfter requires the store changeFeed option');
    const limit = input.limit ?? 500;
    positiveInteger(limit, 'limit');
    if (limit > 10_000) throw new RangeError('changesAfter limit must not exceed 10000');
    const account = input.account_id ?? null;
    const cursor = input.cursor === undefined ? undefined : decodeReportingChangeCursorV1(input.cursor, account);
    const legacy = cursor !== undefined && isLegacyAccountChangeCursor(cursor);
    type Horizon = { xid: string; seq: string; maxSeq: string };
    // The pruned horizon in this feed's own order. A supplied cursor below it
    // may have missed a pruned change and fails closed; a consumer starting
    // without a cursor begins at it, which is the oldest retained change.
    // `maxSeq` is the highest `seq` pruned for the account, whatever its `xid`:
    // the exact check for a legacy cursor, which has no `xid` to compare.
    const readHorizon = async (queryable: ReportingPgPool | ReportingPgClient = this.pool): Promise<Horizon> => {
      const row = (
        await this.query<{ xid: string; seq: string; max_seq: string }>(
          account !== null
            ? `SELECT pruned_through_xid::text AS xid, pruned_through_xid_seq::text AS seq,
                      pruned_through_seq::text AS max_seq
                 FROM adcp_reporting_change_account_horizon WHERE account_id = $1`
            : `SELECT pruned_through_xid::text AS xid, pruned_through_seq::text AS seq,
                      pruned_through_seq::text AS max_seq
                 FROM adcp_reporting_change_horizon WHERE singleton`,
          account !== null ? [account] : [],
          queryable
        )
      ).rows[0];
      return { xid: row?.xid ?? '0', seq: row?.seq ?? '0', maxSeq: row?.max_seq ?? '0' };
    };
    const assertRetained = (position: { seq: string; xid?: string }, horizon: Horizon) => {
      const behind =
        position.xid === undefined
          ? BigInt(horizon.maxSeq) > BigInt(position.seq)
          : BigInt(horizon.xid) > BigInt(position.xid) ||
            (BigInt(horizon.xid) === BigInt(position.xid) && BigInt(horizon.seq) > BigInt(position.seq));
      if (behind) {
        throw new ReportingChangeCursorExpiredError(
          encodeReportingChangeCursorV1({
            v: 1,
            account,
            seq: position.seq,
            ...(position.xid !== undefined ? { xid: position.xid } : {}),
          })
        );
      }
    };
    const horizon = await readHorizon();
    if (cursor) assertRetained(cursor, horizon);
    const position: { seq: string; xid: string } = cursor
      ? { seq: cursor.seq, xid: legacy ? await this.legacyAccountCursorXid(account!, cursor.seq) : cursor.xid! }
      : { seq: horizon.seq, xid: horizon.xid };
    const kinds = input.kinds?.length ? [...input.kinds] : null;
    type ChangeRow = {
      seq: string;
      xid: string;
      account_id: string;
      record_kind: ReportingChangeKindV1;
      record_id: string;
      obligation_id: string;
      recorded_at: string;
    };
    // Sort keys below are table-qualified on purpose: a bare `ORDER BY seq` binds to
    // the `seq::text AS seq` output column and sorts as text ('100' < '95').
    const columns = `seq::text AS seq, xid::text AS xid, account_id, record_kind, record_id, obligation_id,
      to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at`;
    // Both feeds order by (xid, seq) and stop below the reading snapshot's xmin. Every change
    // with a higher xid than a returned one either committed before it or is not returned yet,
    // so the cursor never passes a change that commits late, with no assumption about the lock
    // a writer took or the order it drew `seq` in. The account scan is served by the
    // (account_id, xid, seq) index.
    const client = await this.pool.connect();
    let page: ReportingChangesPageV1;
    let stalledBySnapshot: ReportingSnapshotStallV1 | undefined;
    let snapshotCheckError: unknown;
    let releaseError: Error | undefined;
    let scopeUntracked = false;
    try {
      const result =
        account !== null
          ? await this.query<ChangeRow>(
              `SELECT ${columns}
               FROM adcp_reporting_changes
              WHERE account_id = $1 AND (xid, seq) > ($2::text::xid8, $3::bigint)
                AND xid < pg_snapshot_xmin(pg_current_snapshot())
                AND ($4::text[] IS NULL OR record_kind = ANY($4))
              ORDER BY adcp_reporting_changes.xid, adcp_reporting_changes.seq LIMIT $5`,
              [account, position.xid, position.seq, kinds, limit],
              client
            )
          : await this.query<ChangeRow>(
              `SELECT ${columns} FROM adcp_reporting_changes
              WHERE (xid, seq) > ($1::text::xid8, $2::bigint)
                AND xid < pg_snapshot_xmin(pg_current_snapshot())
                AND ($3::text[] IS NULL OR record_kind = ANY($3))
              ORDER BY adcp_reporting_changes.xid, adcp_reporting_changes.seq LIMIT $4`,
              [position.xid, position.seq, kinds, limit],
              client
            );
      // Pruning can commit between the horizon and page queries. Check the
      // original position again so a missing change cannot become a new cursor.
      assertRetained(cursor ?? position, await readHorizon(client));
      const last = result.rows.at(-1);
      // A legacy cursor is replaced by its mapped position even on an empty page, so the consumer
      // saves a cursor in the new format.
      const next = last
        ? encodeReportingChangeCursorV1({ v: 1, account, seq: last.seq, xid: last.xid })
        : cursor && !legacy
          ? input.cursor!
          : encodeReportingChangeCursorV1({ v: 1, account, seq: position.seq, xid: position.xid });
      page = {
        records: result.rows.map(row => ({
          kind: row.record_kind,
          record_id: row.record_id,
          reporting_obligation_id: row.obligation_id,
          account_id: row.account_id,
          recorded_at: row.recorded_at,
        })),
        cursor: next,
      };
      if (result.rows.length < limit) {
        const scopeKey = JSON.stringify([account, kinds ? [...new Set(kinds)].sort() : null]);
        const admission = this.reserveSnapshotStallProbe(scopeKey);
        scopeUntracked = admission === 'untracked';
        if (admission === 'reserved') {
          try {
            const probe = await this.readSnapshotStall(client, account, position, kinds);
            stalledBySnapshot = probe.stall;
            snapshotCheckError = probe.error;
            if (probe.discardClient) releaseError = new Error('Snapshot stall probe did not clean up');
          } catch (error) {
            snapshotCheckError = error;
            releaseError = new Error('Snapshot stall probe did not clean up');
          } finally {
            this.finishSnapshotStallProbe(scopeKey);
          }
        }
      }
      if (stalledBySnapshot) page.stalled_by_snapshot = stalledBySnapshot;
    } finally {
      client.release(releaseError);
    }
    if (snapshotCheckError !== undefined) {
      const now = Date.now();
      if (now - this.lastSnapshotStallCheckWarningAt >= 60_000) {
        this.lastSnapshotStallCheckWarningAt = now;
        this.emitSnapshotWarning({
          event: 'reporting_change_feed_snapshot_check_failed',
          error: snapshotCheckError instanceof Error ? snapshotCheckError.message : String(snapshotCheckError),
        });
      }
    }
    if (scopeUntracked) this.emitSnapshotStallMetric('reporting_change_feed_snapshot_scope_untracked');
    if (stalledBySnapshot) this.warnSnapshotStall(stalledBySnapshot);
    return page;
  }

  private reserveSnapshotStallProbe(scopeKey: string): 'reserved' | 'refused' | 'untracked' {
    const now = performance.now();
    let scope: { polledAt: number; slotFreeAt: number } | undefined;
    let occupied = 0;
    let ahead = 0;
    for (const [key, entry] of this.snapshotStallScopes) {
      const holdsSlot = entry.slotFreeAt > now;
      if (!holdsSlot && now - entry.polledAt > SNAPSHOT_STALL_SCOPE_EXPIRY_MILLISECONDS) {
        this.snapshotStallScopes.delete(key);
        continue;
      }
      if (holdsSlot) occupied += 1;
      if (key === scopeKey) scope = entry;
      else if (!scope && !holdsSlot) ahead += 1;
    }
    if (!scope) {
      if (this.snapshotStallScopes.size >= SNAPSHOT_STALL_SCOPE_LIMIT) return 'untracked';
      scope = { polledAt: now, slotFreeAt: 0 };
      this.snapshotStallScopes.set(scopeKey, scope);
    }
    scope.polledAt = now;
    if (scope.slotFreeAt > now || ahead >= SNAPSHOT_STALL_SLOT_LIMIT - occupied) return 'refused';
    scope.slotFreeAt = Number.POSITIVE_INFINITY;
    return 'reserved';
  }

  private finishSnapshotStallProbe(scopeKey: string): void {
    const scope = this.snapshotStallScopes.get(scopeKey)!;
    scope.slotFreeAt = performance.now() + SNAPSHOT_STALL_PROBE_INTERVAL_MILLISECONDS;
    this.snapshotStallScopes.delete(scopeKey);
    this.snapshotStallScopes.set(scopeKey, scope);
  }

  private async readSnapshotStall(
    client: ReportingPgClient,
    account: string | null,
    position: { seq: string; xid: string },
    kinds: ReportingChangeKindV1[] | null
  ): Promise<{ stall?: ReportingSnapshotStallV1; error?: unknown; discardClient: boolean }> {
    let timedOut = false;
    let cleanupFailed = false;
    const deadlineError = new Error('Snapshot stall probe deadline exceeded');
    const query = async <Row extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) => {
      if (timedOut) throw deadlineError;
      const result = await client.query<Row>(text, values);
      if (timedOut) throw deadlineError;
      return result;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(deadlineError);
      }, SNAPSHOT_STALL_PROBE_DEADLINE_MILLISECONDS);
    });
    const probe = (async (): Promise<ReportingSnapshotStallV1 | undefined> => {
      try {
        await query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await query("SELECT set_config('statement_timeout', $1, true)", [
          `${SNAPSHOT_STALL_STATEMENT_TIMEOUT_MILLISECONDS}ms`,
        ]);
        const snapshot = await query<{ xmin: string; xmin_age: number }>(
          `WITH snapshot AS (
         SELECT value, pg_snapshot_xmin(value) AS xmin, pg_snapshot_xmax(value) AS xmax
           FROM (SELECT pg_current_snapshot() AS value) current_snapshot
       )
       SELECT snapshot.xmin::text AS xmin,
              GREATEST(0, snapshot.xmax::text::numeric - snapshot.xmin::text::numeric)::float8 AS xmin_age
         FROM snapshot`
        );
        const row = snapshot.rows[0];
        if (!row) return undefined;
        const stall: ReportingSnapshotStallV1 = {
          xmin: row.xmin,
          xmin_age: row.xmin_age,
        };
        const params: unknown[] = [position.xid, position.seq, row.xmin];
        let predicate = `(xid, seq) > ($1::text::xid8, $2::bigint) AND xid >= $3::text::xid8`;
        if (account !== null) {
          params.push(account);
          predicate += ` AND account_id = $${params.length}`;
        }
        if (kinds !== null) {
          params.push(kinds);
          predicate += ` AND record_kind = ANY($${params.length}::text[])`;
        }
        let hasWithheld = false;
        try {
          const count = await query<{ count: number }>(
            `SELECT COUNT(*)::int AS count FROM (
             SELECT 1 FROM adcp_reporting_changes
              WHERE ${predicate}
              ORDER BY xid, seq LIMIT ${SNAPSHOT_STALL_SAMPLE_LIMIT + 1}
           ) bounded`,
            params
          );
          const observed = count.rows[0]?.count ?? 0;
          if (observed > 0) {
            hasWithheld = true;
            stall.withheld_count = Math.min(observed, SNAPSHOT_STALL_SAMPLE_LIMIT);
            if (observed > SNAPSHOT_STALL_SAMPLE_LIMIT) stall.withheld_count_at_least = true;
            const oldest = await query<{ age_seconds: number }>(
              `SELECT EXTRACT(EPOCH FROM clock_timestamp() - recorded_at)::float8 AS age_seconds
               FROM adcp_reporting_changes
              WHERE ${predicate}
              ORDER BY seq LIMIT 1`,
              params
            );
            if (oldest.rows[0]) stall.oldest_withheld_age_seconds = Math.max(0, oldest.rows[0].age_seconds);
          }
        } catch (error) {
          if (!hasWithheld || (error as { code?: string }).code !== '57014') throw error;
          stall.snapshot_check_timed_out = true;
        }
        if (hasWithheld && !stall.snapshot_check_timed_out) {
          try {
            const activity = await query<{
              backend_xid: string | null;
              backend_xmin: string | null;
              xact_start: Date | null;
              age_seconds: number | null;
            }>(
              `SELECT backend_xid::text AS backend_xid, backend_xmin::text AS backend_xmin,
                  xact_start, EXTRACT(EPOCH FROM clock_timestamp() - xact_start)::float8 AS age_seconds
             FROM pg_stat_activity
            WHERE pid <> pg_backend_pid()
              AND (backend_xid::text = (($1::numeric % 4294967296)::bigint)::text
                OR backend_xmin::text = (($1::numeric % 4294967296)::bigint)::text)
            ORDER BY xact_start NULLS LAST LIMIT 1`,
              [row.xmin]
            );
            const holder = activity.rows[0];
            if (holder?.xact_start && holder.age_seconds !== null) {
              if (holder.backend_xid) stall.backend_xid = holder.backend_xid;
              if (holder.backend_xmin) stall.backend_xmin = holder.backend_xmin;
              stall.xact_start = holder.xact_start.toISOString();
              stall.holding_transaction_age_seconds = Math.max(0, holder.age_seconds);
            }
          } catch {
            stall.holding_transaction_age_seconds = undefined;
          }
        }
        if (timedOut) throw deadlineError;
        return hasWithheld ? stall : undefined;
      } finally {
        if (!timedOut) {
          try {
            await client.query('ROLLBACK');
          } catch (error) {
            cleanupFailed = true;
            throw error;
          }
        }
      }
    })();
    try {
      return { stall: await Promise.race([probe, deadline]), discardClient: false };
    } catch (error) {
      return { error, discardClient: timedOut || cleanupFailed };
    } finally {
      clearTimeout(timer);
    }
  }

  private warnSnapshotStall(stall: ReportingSnapshotStallV1): void {
    const ageMilliseconds = (stall.holding_transaction_age_seconds ?? stall.oldest_withheld_age_seconds ?? 0) * 1_000;
    const now = Date.now();
    if (
      ageMilliseconds < this.snapshotStallThresholdMilliseconds ||
      now - this.lastSnapshotStallWarningAt < Math.max(this.snapshotStallThresholdMilliseconds, 60_000)
    )
      return;
    this.lastSnapshotStallWarningAt = now;
    this.emitSnapshotWarning({ event: 'reporting_change_feed_snapshot_stalled', ...stall });
    this.emitSnapshotStallMetric('reporting_change_feed_snapshot_stalled');
  }

  private emitSnapshotStallMetric(
    name: 'reporting_change_feed_snapshot_stalled' | 'reporting_change_feed_snapshot_scope_untracked'
  ): void {
    try {
      const metric = this.onSnapshotStallMetric?.({ name });
      if (metric) void Promise.resolve(metric).catch(() => undefined);
    } catch {
      return;
    }
  }

  private emitSnapshotWarning(event: Record<string, unknown>): void {
    try {
      console.warn(JSON.stringify(event));
    } catch {
      return;
    }
  }

  /**
   * Maps an account cursor issued before account feeds carried an `xid` to a transaction id that
   * cannot skip a change. Every change after the cursor's `seq` has an `xid` at or above both the
   * oldest such change that is visible now and the reading snapshot's `xmin` (a change that is not
   * visible yet belongs to a transaction that was in flight or started after the snapshot, whose id is at or above `xmin`),
   * so a position `(xid, seq)` below the smaller of the two hands them all out.
   */
  private async legacyAccountCursorXid(account: string, seq: string): Promise<string> {
    const result = await this.query<{ xid: string }>(
      `SELECT LEAST(
                pg_snapshot_xmin(pg_current_snapshot()),
                COALESCE(
                  (SELECT change.xid FROM adcp_reporting_changes change
                    WHERE change.account_id = $1 AND change.seq > $2::bigint
                    ORDER BY change.xid LIMIT 1),
                  pg_snapshot_xmin(pg_current_snapshot()))
              )::text AS xid`,
      [account, seq]
    );
    return result.rows[0]!.xid;
  }

  /**
   * Record a named durable consumer's position. Registered consumers hold
   * back change-table pruning until `maxFeedHoldDays` after their last update.
   *
   * Checkpoints are forward-only within a feed scope: a cursor behind the
   * saved one is ignored, so a delayed or stale acknowledgment cannot pull the
   * retention hold back. Resolves `true` when the checkpoint was written and
   * `false` when it was ignored (behind the saved position, or equal with
   * `refreshUnchanged: false`). To rewind a consumer deliberately, for example
   * to replay changes, pass `rewind: true`; the saved position and retention
   * hold then move to `cursor` and the write always applies, even with
   * `refreshUnchanged: false`. The cursor is not checked against the
   * retention horizon: it must still be inside the retained history or the
   * next read throws `ReportingChangeCursorExpiredError`. Any change of
   * `account_id` (account to deployment, deployment to account, or between
   * accounts) always replaces the position. The feed scope is read from the
   * cursor itself, so only pass cursors your own code obtained from
   * `changesAfter`, never ones supplied by an untrusted caller.
   *
   * Set `refreshUnchanged: false` to recover an acknowledgment without
   * renewing the retention hold when its position has not advanced.
   */
  async saveFeedConsumerCursor(
    name: string,
    cursor: string,
    options: { refreshUnchanged?: boolean; rewind?: boolean } = {}
  ): Promise<boolean> {
    if (!this.changeFeed) throw new Error('saveFeedConsumerCursor requires the store changeFeed option');
    let account: string | null;
    try {
      const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { account?: unknown };
      account = typeof parsed.account === 'string' ? parsed.account : null;
    } catch {
      throw new RangeError('feed consumer cursor is invalid');
    }
    const decoded = decodeReportingChangeCursorV1(cursor, account);
    // A legacy account cursor has no xid: hold from the position `changesAfter` would map it to.
    const xid = decoded.xid ?? (await this.legacyAccountCursorXid(account!, decoded.seq));
    // Forward-only in (xid, seq) order for every scope. A row saved before account feeds carried
    // an xid (NULL cursor_xid) has only a seq to compare: a cursor in the new format replaces it
    // unless its seq is behind.
    const result = await this.query(
      `INSERT INTO adcp_reporting_feed_consumers (consumer_name, account_id, cursor_xid, cursor_seq)
       VALUES ($1, $2, $3::text::xid8, $4::bigint)
       ON CONFLICT (consumer_name) DO UPDATE
          SET account_id = EXCLUDED.account_id, cursor_xid = EXCLUDED.cursor_xid,
              cursor_seq = EXCLUDED.cursor_seq, updated_at = clock_timestamp()
        WHERE $6::boolean
           OR adcp_reporting_feed_consumers.account_id IS DISTINCT FROM EXCLUDED.account_id
           OR (adcp_reporting_feed_consumers.cursor_xid IS NULL
               AND adcp_reporting_feed_consumers.cursor_seq <= EXCLUDED.cursor_seq)
           OR (adcp_reporting_feed_consumers.cursor_xid, adcp_reporting_feed_consumers.cursor_seq)
                < (EXCLUDED.cursor_xid, EXCLUDED.cursor_seq)
           OR ($5::boolean AND (adcp_reporting_feed_consumers.cursor_xid, adcp_reporting_feed_consumers.cursor_seq)
                = (EXCLUDED.cursor_xid, EXCLUDED.cursor_seq))
       RETURNING consumer_name`,
      [name, account, xid, decoded.seq, options.refreshUnchanged !== false, options.rewind === true]
    );
    return result.rows.length > 0;
  }

  /**
   * Unregister a durable consumer so it stops holding back change-table
   * pruning and period retention. Resolves `true` when a registration was
   * removed. Saving a cursor under the same name registers it again.
   */
  async removeFeedConsumer(name: string): Promise<boolean> {
    if (!this.changeFeed) throw new Error('removeFeedConsumer requires the store changeFeed option');
    const result = await this.query(
      `DELETE FROM adcp_reporting_feed_consumers WHERE consumer_name = $1 RETURNING consumer_name`,
      [name]
    );
    return result.rows.length > 0;
  }

  /**
   * Delete change rows older than `changeRetentionDays` that every consumer
   * updated within `maxFeedHoldDays` has passed, and advance the expiry
   * horizon so older cursors fail closed.
   */
  async pruneChanges(
    input: { changeRetentionDays?: number; maxFeedHoldDays?: number; limit?: number } = {}
  ): Promise<{ deleted: number }> {
    if (!this.changeFeed) return { deleted: 0 };
    const retentionDays = input.changeRetentionDays ?? 30;
    const holdDays = input.maxFeedHoldDays ?? 7;
    positiveInteger(retentionDays, 'changeRetentionDays');
    positiveInteger(holdDays, 'maxFeedHoldDays');
    const limit = input.limit ?? 10_000;
    positiveInteger(limit, 'limit');
    // A change is pruned only once every live consumer has passed it in that
    // consumer's own feed order. Horizons advance in the same transaction,
    // so a cursor that missed a pruned change always fails closed.
    const deleted = await this.transaction(async client => {
      const victims = await client.query<{ seq: string; xid: string; account_id: string }>(
        `WITH victims AS (
           SELECT change.seq FROM adcp_reporting_changes change
            WHERE change.recorded_at < clock_timestamp() - ($1::integer * INTERVAL '1 day')
              AND NOT EXISTS (
                SELECT 1 FROM adcp_reporting_feed_consumers consumer
                 WHERE consumer.updated_at > clock_timestamp() - ($2::integer * INTERVAL '1 day')
                   AND ${feedConsumerBehindChange('consumer', 'change')}
              )
            ORDER BY change.xid, change.seq LIMIT $3
         )
         DELETE FROM adcp_reporting_changes change USING victims
          WHERE change.seq = victims.seq
         RETURNING change.seq::text AS seq, change.xid::text AS xid, change.account_id`,
        [retentionDays, holdDays, limit]
      );
      if (victims.rows.length === 0) return 0;
      const highest = victims.rows.reduce((max, row) =>
        BigInt(row.xid) > BigInt(max.xid) || (row.xid === max.xid && BigInt(row.seq) > BigInt(max.seq)) ? row : max
      );
      await client.query(
        `UPDATE adcp_reporting_change_horizon
            SET (pruned_through_xid, pruned_through_seq) = ($1::text::xid8, $2::bigint)
          WHERE singleton AND ($1::text::xid8, $2::bigint) > (pruned_through_xid, pruned_through_seq)`,
        [highest.xid, highest.seq]
      );
      // Per account: the highest (xid, seq) pruned, which a cursor is compared with, and the highest
      // seq pruned whatever its xid, which is the exact check for an account cursor that predates
      // the (xid, seq) order.
      const perAccount = new Map<string, { xid: bigint; xidSeq: bigint; maxSeq: bigint }>();
      for (const row of victims.rows) {
        const xid = BigInt(row.xid);
        const seq = BigInt(row.seq);
        const current = perAccount.get(row.account_id);
        if (!current) {
          perAccount.set(row.account_id, { xid, xidSeq: seq, maxSeq: seq });
          continue;
        }
        if (xid > current.xid || (xid === current.xid && seq > current.xidSeq)) {
          current.xid = xid;
          current.xidSeq = seq;
        }
        if (seq > current.maxSeq) current.maxSeq = seq;
      }
      for (const [accountId, pruned] of perAccount) {
        await client.query(
          `INSERT INTO adcp_reporting_change_account_horizon AS horizon
             (account_id, pruned_through_seq, pruned_through_xid, pruned_through_xid_seq)
           VALUES ($1, $2::bigint, $3::text::xid8, $4::bigint)
           ON CONFLICT (account_id) DO UPDATE
              SET pruned_through_seq = GREATEST(horizon.pruned_through_seq, EXCLUDED.pruned_through_seq),
                  pruned_through_xid = CASE
                    WHEN (EXCLUDED.pruned_through_xid, EXCLUDED.pruned_through_xid_seq)
                         > (horizon.pruned_through_xid, horizon.pruned_through_xid_seq)
                    THEN EXCLUDED.pruned_through_xid ELSE horizon.pruned_through_xid END,
                  pruned_through_xid_seq = CASE
                    WHEN (EXCLUDED.pruned_through_xid, EXCLUDED.pruned_through_xid_seq)
                         > (horizon.pruned_through_xid, horizon.pruned_through_xid_seq)
                    THEN EXCLUDED.pruned_through_xid_seq ELSE horizon.pruned_through_xid_seq END`,
          [accountId, pruned.maxSeq.toString(), pruned.xid.toString(), pruned.xidSeq.toString()]
        );
      }
      return victims.rows.length;
    });
    return { deleted };
  }

  /**
   * Retire whole reporting periods whose retention has elapsed (shared SDK
   * persistence spec §4). A period is eligible once both its end and its
   * latest publication are older than `max(statusRetentionDays,
   * recordRetentionDays)`, no worker holds its lease, and no Managed Delivery
   * materialization still references it. Retirement is period-aligned and
   * resumable:
   *
   * 1. under the account lock, record a `retiring` tombstone and mark the
   *    period's row sets `pruning`, so exact reads answer as expired;
   * 2. delete the period's external row objects at their recorded versions;
   * 3. under the account lock, delete the period's ledger records (rows,
   *    revisions, adjustments, consumer statuses, issues, transitions,
   *    lifecycle state, obligation) and mark the tombstone `retired`.
   *
   * Planners skip retired periods, and `ledger_retained_from` advances past
   * them because their obligations no longer exist.
   *
   * When the change-feed tables exist, a period that is not yet retiring is
   * also held while any live registered feed consumer (updated within
   * `maxFeedHoldDays`, default 7) has not passed that period's change rows in
   * the consumer's own feed order, the same rule `pruneChanges` applies. A
   * held period is simply not a candidate this pass. A consumer that stays
   * silent past `maxFeedHoldDays` stops holding, so retention is never
   * blocked forever; it then falls behind retention and a sink sees the
   * retired revisions as missing.
   */
  async retireExpiredPeriods(input: {
    statusRetentionDays: number;
    recordRetentionDays?: number;
    maxFeedHoldDays?: number;
    limit?: number;
    account_id?: string;
    signal?: AbortSignal;
  }): Promise<{
    retired: number;
    failed: string[];
    /** Secret-free cause per period that failed this pass: a row-store code or the error class name. */
    failures: { reporting_obligation_id: string; cause: string }[];
    /** Retiring periods currently backing off after a failure; they are not attempted this pass. */
    deferred: number;
    /**
     * Periods that have failed at least five attempts and
     * are still retiring (at most 20, worst first). They need operator attention, for example a
     * removed binding or a permanent provider error.
     */
    stuck: { reporting_obligation_id: string; attempts: number; cause: string }[];
  }> {
    if (!Number.isSafeInteger(input.statusRetentionDays) || input.statusRetentionDays < 1) {
      throw new RangeError('statusRetentionDays must be a positive integer');
    }
    const recordDays = input.recordRetentionDays ?? input.statusRetentionDays;
    if (!Number.isSafeInteger(recordDays) || recordDays < input.statusRetentionDays) {
      throw new RangeError('recordRetentionDays must be an integer no shorter than statusRetentionDays');
    }
    const limit = input.limit ?? 100;
    positiveInteger(limit, 'limit');
    const holdDays = input.maxFeedHoldDays ?? 7;
    positiveInteger(holdDays, 'maxFeedHoldDays');
    const tables = await this.optionalTables();
    const materializationHold = tables.has('adcp_reporting_materializations')
      ? `AND NOT EXISTS (SELECT 1 FROM adcp_reporting_materializations hold WHERE hold.obligation_id = obligation.obligation_id)`
      : '';
    const feedHold =
      tables.has('adcp_reporting_changes') && tables.has('adcp_reporting_feed_consumers')
        ? `AND NOT EXISTS (
                  SELECT 1 FROM adcp_reporting_changes change
                    JOIN adcp_reporting_feed_consumers consumer
                      ON consumer.updated_at > clock_timestamp() - ($4::integer * INTERVAL '1 day')
                   WHERE change.obligation_id = obligation.obligation_id
                     AND ${feedConsumerBehindChange('consumer', 'change')})`
        : '';
    // Resumes (tombstoned, interrupted or failed periods) are guaranteed at most half
    // the pass, rounded up, ahead of fresh periods; a resume beyond that only fills
    // slots fresh periods leave empty. A resume that failed is excluded until its
    // backoff elapses, so a period that fails on every pass cannot hold a slot at the
    // head of the queue.
    const candidates = await this.query<{ obligation_id: string; account_id: string }>(
      `SELECT obligation_id, account_id FROM (
         SELECT tombstone.obligation_id, tombstone.account_id, 0 AS resume, tombstone.attempts, tombstone.period_end,
                CASE WHEN row_number() OVER (ORDER BY tombstone.attempts, tombstone.period_end, tombstone.obligation_id)
                          <= (($1::integer + 1) / 2) THEN 0 ELSE 1 END AS tier
           FROM adcp_reporting_obligation_tombstones tombstone
          WHERE tombstone.state = 'retiring' AND ($2::text IS NULL OR tombstone.account_id = $2)
            AND (tombstone.next_attempt_at IS NULL OR tombstone.next_attempt_at <= clock_timestamp())
         UNION ALL
         (SELECT obligation.obligation_id, obligation.account_id, 1, 0, obligation.period_end, 0
           FROM adcp_reporting_obligations obligation
          WHERE ($2::text IS NULL OR obligation.account_id = $2)
            AND obligation.period_end + ($3::integer * INTERVAL '1 day') <= clock_timestamp()
            AND (obligation.lease_expires_at IS NULL OR obligation.lease_expires_at <= clock_timestamp())
            AND COALESCE((SELECT MAX(revision.recorded_at) FROM adcp_reporting_revisions revision
                           WHERE revision.obligation_id = obligation.obligation_id), obligation.created_at)
                + ($3::integer * INTERVAL '1 day') <= clock_timestamp()
            AND COALESCE((SELECT MAX(adjustment.recorded_at) FROM adcp_reporting_adjustments adjustment
                           WHERE adjustment.obligation_id = obligation.obligation_id), '-infinity'::timestamptz)
                + ($3::integer * INTERVAL '1 day') <= clock_timestamp()
            AND NOT EXISTS (SELECT 1 FROM adcp_reporting_obligation_tombstones tombstone
                             WHERE tombstone.obligation_id = obligation.obligation_id)
            ${materializationHold}
            ${feedHold}
          ORDER BY obligation.period_end, obligation.obligation_id
          LIMIT $1)
       ) candidate
       ORDER BY tier, resume, attempts, period_end, obligation_id
       LIMIT $1`,
      feedHold ? [limit, input.account_id ?? null, recordDays, holdDays] : [limit, input.account_id ?? null, recordDays]
    );
    let retired = 0;
    const failed: string[] = [];
    const failures: { reporting_obligation_id: string; cause: string }[] = [];
    for (const candidate of candidates.rows) {
      input.signal?.throwIfAborted();
      try {
        await this.retirePeriod(candidate.obligation_id, candidate.account_id, tables, input.signal);
        retired += 1;
      } catch (error) {
        if (error instanceof ReportingLedgerPeriodRetiredError) continue;
        const cause = isReportingRowStoreError(error) ? error.code : error instanceof Error ? error.name : 'Error';
        failed.push(candidate.obligation_id);
        failures.push({ reporting_obligation_id: candidate.obligation_id, cause });
        // An abort is shutdown, not a fault: it must not push the period into backoff.
        if (!input.signal?.aborted) await this.recordRetirementFailure(candidate.obligation_id, cause);
      }
    }
    const scope = input.account_id ?? null;
    const deferred = Number(
      (
        await this.query<{ n: string }>(
          `SELECT count(*) AS n FROM adcp_reporting_obligation_tombstones
            WHERE state = 'retiring' AND next_attempt_at > clock_timestamp()
              AND ($1::text IS NULL OR account_id = $1)`,
          [scope]
        )
      ).rows[0]!.n
    );
    const stuck = (
      await this.query<{ obligation_id: string; attempts: number; last_failure: string | null }>(
        `SELECT obligation_id, attempts, last_failure FROM adcp_reporting_obligation_tombstones
          WHERE state = 'retiring' AND attempts >= $2 AND ($1::text IS NULL OR account_id = $1)
          ORDER BY attempts DESC, retiring_at, obligation_id LIMIT 20`,
        [scope, REPORTING_PERSISTENT_FAILURE_ATTEMPTS]
      )
    ).rows.map(row => ({
      reporting_obligation_id: row.obligation_id,
      attempts: row.attempts,
      cause: row.last_failure ?? 'Error',
    }));
    return { retired, failed, failures, deferred, stuck };
  }

  /**
   * Record a failed retirement attempt on the period's tombstone and push its next
   * attempt out by an exponential backoff. Best effort: a failure to record only
   * means the period is retried on the next pass.
   */
  private async recordRetirementFailure(obligationId: string, cause: string): Promise<void> {
    try {
      await this.query(
        `UPDATE adcp_reporting_obligation_tombstones
            SET attempts = attempts + 1, last_failure = $2,
                next_attempt_at = clock_timestamp() + ${backoffIntervalSql('attempts + 1')}
          WHERE obligation_id = $1 AND state = 'retiring'`,
        [obligationId, cause]
      );
    } catch {
      // Retried on the next pass without backoff.
    }
  }

  private async retirePeriod(
    obligationId: string,
    accountId: string,
    tables: ReadonlySet<string>,
    signal?: AbortSignal
  ): Promise<void> {
    const rowStorage = tables.has('adcp_reporting_row_sets');
    // Phase 1: tombstone first, so expired rows read as expired from here on.
    await this.transaction(
      async client => {
        await client.query(
          `INSERT INTO adcp_reporting_obligation_tombstones
             (obligation_id, account_id, configuration_id, period_ordinal, period_start, period_end, state,
              final_revision_id, final_content_sha256, revision_count, adjustment_count)
           SELECT obligation.obligation_id, obligation.account_id, obligation.configuration_id,
                  obligation.period_ordinal, obligation.period_start, obligation.period_end, 'retiring',
                  latest.revision_id, latest.content_sha256,
                  (SELECT count(*) FROM adcp_reporting_revisions revision WHERE revision.obligation_id = obligation.obligation_id),
                  (SELECT count(*) FROM adcp_reporting_adjustments adjustment WHERE adjustment.obligation_id = obligation.obligation_id)
             FROM adcp_reporting_obligations obligation
             LEFT JOIN LATERAL (
               SELECT revision.revision_id, revision.content_sha256 FROM adcp_reporting_revisions revision
                WHERE revision.obligation_id = obligation.obligation_id
                ORDER BY revision.revision_number DESC LIMIT 1
             ) latest ON TRUE
            WHERE obligation.obligation_id = $1
           ON CONFLICT (obligation_id) DO NOTHING`,
          [obligationId]
        );
        if (rowStorage) {
          await client.query(
            `UPDATE adcp_reporting_row_sets SET rows_state = 'pruning', rows_state_changed_at = clock_timestamp()
              WHERE obligation_id = $1 AND rows_state IN ('live', 'unavailable')`,
            [obligationId]
          );
        }
      },
      { preBeginAdvisoryLock: accountLock(accountId) }
    );
    // Phase 2: external bytes, at their recorded versions. Row sets written under an older
    // template without {revision_key} (readOnly bindings only) can name an object another obligation
    // or account also references, so each delete is skipped while a live row set outside this period
    // still references it. No lock orders that: the `pruning` state committed in phase 1 does (see
    // deleteUnreferencedObjects).
    if (rowStorage) {
      const objects = await this.query<{ row_binding_id: string; object_ref: string; native_version_ref: string }>(
        `SELECT DISTINCT row_set.row_binding_id, chunk.object_ref, chunk.native_version_ref
           FROM adcp_reporting_row_chunks chunk
           JOIN adcp_reporting_row_sets row_set ON row_set.row_set_id = chunk.row_set_id
          WHERE chunk.obligation_id = $1 AND chunk.object_ref IS NOT NULL`,
        [obligationId]
      );
      const byBinding = new Map<string, { objectRef: string; nativeVersionRef: string }[]>();
      for (const row of objects.rows) {
        const list = byBinding.get(row.row_binding_id) ?? [];
        list.push({ objectRef: row.object_ref, nativeVersionRef: row.native_version_ref });
        byBinding.set(row.row_binding_id, list);
      }
      for (const [bindingId, list] of byBinding) {
        await this.deleteUnreferencedObjects(bindingId, list, { obligationId }, signal);
      }
    }
    // Phase 3: the period's ledger records, together.
    await this.transaction(
      async client => {
        const revisionIds = `SELECT revision_id FROM adcp_reporting_revisions WHERE obligation_id = $1`;
        if (rowStorage) {
          await client.query(`DELETE FROM adcp_reporting_row_chunks WHERE obligation_id = $1`, [obligationId]);
          await client.query(`DELETE FROM adcp_reporting_row_sets WHERE obligation_id = $1`, [obligationId]);
          await client.query(`DELETE FROM adcp_reporting_chunk_bodies WHERE account_id = $2 AND obligation_id = $1`, [
            obligationId,
            accountId,
          ]);
        }
        await client.query(
          `DELETE FROM adcp_reporting_consumer_statuses
            WHERE obligation_id = $1 OR revision_id IN (${revisionIds})`,
          [obligationId]
        );
        await client.query(`DELETE FROM adcp_reporting_adjustments WHERE obligation_id = $1`, [obligationId]);
        await client.query(`DELETE FROM adcp_reporting_revisions WHERE obligation_id = $1`, [obligationId]);
        await client.query(`DELETE FROM adcp_reporting_issues WHERE obligation_id = $1`, [obligationId]);
        await client.query(`DELETE FROM adcp_reporting_transitions WHERE obligation_id = $1`, [obligationId]);
        await client.query(`DELETE FROM adcp_reporting_lifecycle_state WHERE obligation_id = $1`, [obligationId]);
        await client.query(`DELETE FROM adcp_reporting_obligations WHERE obligation_id = $1`, [obligationId]);
        // The period's consumer-mismatch occurrences can never resolve or escalate again once their obligation
        // and statements are gone, so resolve them here. Their pending events stay deliverable (`issue: null`,
        // no `principal`), and the whole-occurrence prune collects them once delivered.
        if (await this.issueEventsOn(client)) {
          await settleIssueObligationOn(client, obligationId, await databaseInstantOn(client));
        }
        const retiredNow = await client.query(
          `UPDATE adcp_reporting_obligation_tombstones SET state = 'retired', retired_at = clock_timestamp()
            WHERE obligation_id = $1 AND state = 'retiring'`,
          [obligationId]
        );
        if (retiredNow.rowCount === 1) {
          await this.appendChange(client, 'retirement', accountId, obligationId, obligationId);
        }
      },
      { preBeginAdvisoryLock: accountLock(accountId) }
    );
  }

  /**
   * Compact superseded snapshot revisions to metadata only, as adcontextprotocol/adcp#8100
   * permits (`reporting-revision.json` `content_retention`). Opt-in: nothing calls this
   * unless the host enables `compaction` in maintenance, and it must not be enabled in
   * production before the AdCP release that takes compaction into effect (the next
   * eligible minor after November 20, 2026).
   *
   * A snapshot revision is compacted only when every one of these holds:
   *
   * - it is superseded: a later revision names it in `supersedes_reporting_revision_id`
   *   (so a current revision, and every official revision, is never compacted);
   * - it is not the revision the current, unsuperseded revision names;
   * - its recovery grace has passed: `max(automatedRecoveryWindowSeconds, 3600)` seconds
   *   since its successor's `created_at`;
   * - while its window is open (`statusRetentionDays` since its successor's `created_at`),
   *   no caller's reporting receipt (any status) names it and no caller's current consumer
   *   status statement of `received`, `unreadable` or `content_mismatch` names it. The
   *   check spans every caller, so content any caller is entitled to is kept;
   * - it has rows (nothing to reclaim otherwise, and an empty exact read is still correct);
   * - no live obligation lease, no pending materialization of it, and no live change-feed
   *   consumer that has not yet passed its change row (the holds retirement applies,
   *   narrowed to this revision).
   *
   * Only row content is dropped: the revision header, its manifest and every metadata
   * listing stay. The row set is marked `pruned`, so an exact read answers
   * `ROWS_EXPIRED`, which the handlers surface as the same nondisclosing
   * `REFERENCE_NOT_FOUND` as an unknown ID. No change-feed row is recorded: the revision's
   * metadata is unchanged, and a sink still catching up holds compaction back.
   *
   * Compaction is resumable and runs in the same three phases as retirement, under the
   * account lock where eligibility is decided:
   *
   * 1. re-check eligibility and mark the row set `pruning`, so reads answer as expired and
   *    no new revision can share its chunks;
   * 2. delete external objects at their recorded versions, skipping any object another
   *    row set that is not being pruned still references (chunk sharing);
   * 3. delete the chunk manifest rows and any PostgreSQL chunk body nothing else
   *    references, and mark the row set `pruned`.
   *
   * A crash after phase 1 leaves a `pruning` row set that the next pass resumes.
   */
  async compactSupersededSnapshots(input: {
    statusRetentionDays: number;
    automatedRecoveryWindowSeconds: number;
    maxFeedHoldDays?: number;
    limit?: number;
    account_id?: string;
    signal?: AbortSignal;
  }): Promise<{
    compacted: number;
    failed: string[];
    /** Secret-free cause per failed revision: a row-store code or the error class name. */
    failures: { reporting_obligation_id: string; reporting_revision_id: string; cause: string }[];
  }> {
    this.assertCompactionSafeRowBindings();
    positiveInteger(input.statusRetentionDays, 'statusRetentionDays');
    positiveInteger(input.automatedRecoveryWindowSeconds, 'automatedRecoveryWindowSeconds');
    const limit = input.limit ?? 100;
    positiveInteger(limit, 'limit');
    const holdDays = input.maxFeedHoldDays ?? 7;
    positiveInteger(holdDays, 'maxFeedHoldDays');
    const tables = await this.optionalTables();
    if (!tables.has('adcp_reporting_row_sets')) return { compacted: 0, failed: [], failures: [] };
    // A recovery grace is never shorter than one hour, per the protocol.
    const graceSeconds = Math.max(input.automatedRecoveryWindowSeconds, 3600);
    const eligible = `
      FROM adcp_reporting_revisions revision
      JOIN adcp_reporting_obligations obligation ON obligation.obligation_id = revision.obligation_id
      JOIN adcp_reporting_row_sets row_set
        ON row_set.row_set_id = revision.revision_id AND row_set.row_set_kind = 'revision'
      JOIN LATERAL (
        SELECT MAX(later.created_at) AS created_at FROM adcp_reporting_revisions later
         WHERE later.supersedes_revision_id = revision.revision_id
      ) successor ON successor.created_at IS NOT NULL
      WHERE revision.finality = 'snapshot' AND revision.kind = 'snapshot'
        AND ($4::text IS NULL OR obligation.account_id = $4)
        AND ($5::text IS NULL OR revision.revision_id = $5)
        AND $3::integer > 0
        AND row_set.row_count > 0
        AND row_set.rows_state IN ('live', 'unavailable')
        AND successor.created_at + ($2::bigint * INTERVAL '1 second') <= clock_timestamp()
        AND NOT EXISTS (
          SELECT 1 FROM adcp_reporting_revisions current_revision
           WHERE current_revision.supersedes_revision_id = revision.revision_id
             AND NOT EXISTS (
               SELECT 1 FROM adcp_reporting_revisions next_revision
                WHERE next_revision.supersedes_revision_id = current_revision.revision_id
             )
        )
        AND (obligation.lease_expires_at IS NULL OR obligation.lease_expires_at <= clock_timestamp())
        AND NOT EXISTS (SELECT 1 FROM adcp_reporting_obligation_tombstones tombstone
                         WHERE tombstone.obligation_id = obligation.obligation_id)
        AND (
          successor.created_at + ($1::integer * INTERVAL '1 day') <= clock_timestamp()
          OR (
            NOT EXISTS (
              SELECT 1 FROM adcp_reporting_consumer_statuses statement
               WHERE statement.revision_id = revision.revision_id AND statement.is_current
                 AND COALESCE(statement.data->>'consumer_status', statement.data->'status'->>'consumer_status')
                     IN ('received', 'unreadable', 'content_mismatch')
            )
            ${
              tables.has('adcp_reporting_receipts')
                ? `AND NOT EXISTS (
                     SELECT 1 FROM adcp_reporting_receipts receipt
                      WHERE receipt.receipt_kind = 'revision' AND receipt.subject_id = revision.revision_id
                   )`
                : ''
            }
          )
        )
        ${
          tables.has('adcp_reporting_materializations')
            ? `AND NOT EXISTS (
                 SELECT 1 FROM adcp_reporting_materializations hold
                  WHERE hold.revision_id = revision.revision_id AND hold.status = 'pending'
               )`
            : ''
        }
        ${
          tables.has('adcp_reporting_changes') && tables.has('adcp_reporting_feed_consumers')
            ? `AND NOT EXISTS (
                 SELECT 1 FROM adcp_reporting_changes change
                   JOIN adcp_reporting_feed_consumers consumer
                     ON consumer.updated_at > clock_timestamp() - ($3::integer * INTERVAL '1 day')
                  WHERE change.record_kind = 'revision' AND change.record_id = revision.revision_id
                    AND ${feedConsumerBehindChange('consumer', 'change')})`
            : ''
        }`;
    const baseValues = [input.statusRetentionDays, graceSeconds, holdDays, input.account_id ?? null];
    const candidates = await this.query<{ revision_id: string; obligation_id: string; account_id: string }>(
      `SELECT revision_id, obligation_id, account_id FROM (
         SELECT row_set.row_set_id AS revision_id, row_set.obligation_id, row_set.account_id, 0 AS resume,
                row_set.recorded_at
           FROM adcp_reporting_row_sets row_set
          WHERE row_set.row_set_kind = 'revision' AND row_set.rows_state = 'pruning'
            AND ($4::text IS NULL OR row_set.account_id = $4)
            AND EXISTS (SELECT 1 FROM adcp_reporting_revisions revision
                         WHERE revision.revision_id = row_set.row_set_id)
            AND NOT EXISTS (SELECT 1 FROM adcp_reporting_obligation_tombstones tombstone
                             WHERE tombstone.obligation_id = row_set.obligation_id)
         UNION ALL
         SELECT revision.revision_id, revision.obligation_id, obligation.account_id, 1, row_set.recorded_at
           ${eligible}
       ) candidate
       ORDER BY resume, recorded_at, revision_id
       LIMIT $6`,
      [...baseValues, null, limit]
    );
    let compacted = 0;
    const failed: string[] = [];
    const failures: { reporting_obligation_id: string; reporting_revision_id: string; cause: string }[] = [];
    for (const candidate of candidates.rows) {
      input.signal?.throwIfAborted();
      try {
        const done = await this.compactSnapshot(
          candidate.revision_id,
          candidate.obligation_id,
          candidate.account_id,
          eligible,
          baseValues,
          input.signal
        );
        if (done) compacted += 1;
      } catch (error) {
        failed.push(candidate.revision_id);
        failures.push({
          reporting_obligation_id: candidate.obligation_id,
          reporting_revision_id: candidate.revision_id,
          cause: isReportingRowStoreError(error) ? error.code : error instanceof Error ? error.name : 'Error',
        });
      }
    }
    return { compacted, failed, failures };
  }

  private async compactSnapshot(
    revisionId: string,
    obligationId: string,
    accountId: string,
    eligible: string,
    baseValues: readonly unknown[],
    signal?: AbortSignal
  ): Promise<boolean> {
    // Phase 1: under the account lock, decide eligibility again and mark the row
    // set `pruning` in the same statement. A row set already `pruning` is a
    // compaction a crashed pass left behind; it resumes at phase 2.
    const claimed = await this.transaction(
      async client => {
        const marked = await client.query(
          `UPDATE adcp_reporting_row_sets SET rows_state = 'pruning', rows_state_changed_at = clock_timestamp()
            WHERE row_set_id = $5 AND rows_state IN ('live', 'unavailable')
              AND row_set_id IN (SELECT revision.revision_id ${eligible})`,
          [...baseValues, revisionId]
        );
        if (marked.rowCount === 1) return true;
        const resumed = await client.query(
          `SELECT 1 FROM adcp_reporting_row_sets row_set
            WHERE row_set.row_set_id = $1 AND row_set.rows_state = 'pruning'
              AND NOT EXISTS (SELECT 1 FROM adcp_reporting_obligation_tombstones tombstone
                               WHERE tombstone.obligation_id = row_set.obligation_id)`,
          [revisionId]
        );
        return resumed.rows.length === 1;
      },
      { preBeginAdvisoryLock: accountLock(accountId) }
    );
    if (!claimed) return false;
    // Phase 2: external bytes at their recorded versions, except any object a
    // row set that is not being pruned still references (chunk sharing).
    const binding = await this.query<{ row_binding_id: string }>(
      `SELECT row_binding_id FROM adcp_reporting_row_sets WHERE row_set_id = $1`,
      [revisionId]
    );
    // Retirement of the whole period can finish first and delete the row set.
    if (binding.rows.length === 0) return false;
    const objects = await this.query<{ object_ref: string; native_version_ref: string }>(
      `SELECT DISTINCT chunk.object_ref, chunk.native_version_ref
         FROM adcp_reporting_row_chunks chunk
        WHERE chunk.row_set_id = $1 AND chunk.object_ref IS NOT NULL`,
      [revisionId]
    );
    if (objects.rows.length > 0) {
      await this.deleteUnreferencedObjects(
        binding.rows[0]!.row_binding_id,
        objects.rows.map(row => ({ objectRef: row.object_ref, nativeVersionRef: row.native_version_ref })),
        { rowSetId: revisionId },
        signal
      );
    }
    // Phase 3: the chunk manifest and any PostgreSQL body nothing else uses.
    await this.transaction(
      async client => {
        const dropped = await client.query<{ sha256: string; object_ref: string | null }>(
          `DELETE FROM adcp_reporting_row_chunks WHERE row_set_id = $1 RETURNING sha256, object_ref`,
          [revisionId]
        );
        const bodies = [...new Set(dropped.rows.filter(row => row.object_ref === null).map(row => row.sha256))];
        if (bodies.length > 0) {
          await client.query(
            `DELETE FROM adcp_reporting_chunk_bodies body
              WHERE body.account_id = $1 AND body.obligation_id = $2 AND body.sha256 = ANY($3::text[])
                AND NOT EXISTS (
                  SELECT 1 FROM adcp_reporting_row_chunks other
                   WHERE other.account_id = body.account_id AND other.obligation_id = body.obligation_id
                     AND other.sha256 = body.sha256 AND other.object_ref IS NULL
                )`,
            [accountId, obligationId, bodies]
          );
        }
        await client.query(
          `UPDATE adcp_reporting_row_sets SET rows_state = 'pruned', rows_state_changed_at = clock_timestamp()
            WHERE row_set_id = $1 AND rows_state = 'pruning'`,
          [revisionId]
        );
      },
      { preBeginAdvisoryLock: accountLock(accountId) }
    );
    return true;
  }

  /**
   * Resolve abandoned object uploads (spec §4.3). An expired `open` write
   * intent whose ledger commit never happened is moved to `sweeping` under
   * the account lock, so no writer can commit against it, then only the
   * objects that upload created — never adopted ones, never any object a
   * committed chunk references — are deleted at their recorded versions.
   * Interrupted sweeps resume.
   */
  async sweepRowWriteIntents(
    input: { limit?: number; account_id?: string; overdueAfterSeconds?: number; signal?: AbortSignal } = {}
  ): Promise<{
    swept: number;
    objectsDeleted: number;
    /** Intents whose sweep failed this pass. Each backs off before its next attempt. */
    failed: number;
    /**
     * Expired intents with objects to delete through a binding this host does not configure. They
     * are left untouched for a host that configures it; they are not failures of this host.
     */
    skippedUnconfigured: number;
    /** Expired intents backing off after a failed sweep, not attempted this pass. */
    deferred: number;
    /**
     * Intents expired for longer than `overdueAfterSeconds` (default 24 hours) and still not swept,
     * including ones backing off. Their objects are leaking: check that a host configures their
     * binding and that provider deletes succeed.
     */
    overdue: number;
  }> {
    const limit = input.limit ?? 100;
    positiveInteger(limit, 'limit');
    const overdueAfter = input.overdueAfterSeconds ?? 24 * 3600;
    positiveInteger(overdueAfter, 'overdueAfterSeconds');
    const tables = await this.optionalTables();
    if (!tables.has('adcp_reporting_row_write_intents')) {
      return { swept: 0, objectsDeleted: 0, failed: 0, skippedUnconfigured: 0, deferred: 0, overdue: 0 };
    }
    const configured = this.rowStorage.objectBindingIds();
    const due = `($1::text IS NULL OR account_id = $1) AND (state = 'sweeping' OR expires_at <= clock_timestamp())`;
    // An intent with no recorded objects needs no binding to sweep. One with objects is skipped
    // unless this host configures its binding. Intents that failed before back off, and fresh
    // intents are taken ahead of retries, so a failing intent cannot hold the head of every pass.
    const expired = await this.query<{
      row_binding_id: string;
      account_id: string;
      row_set_id: string;
      content_sha256: string;
    }>(
      `SELECT row_binding_id, account_id, row_set_id, content_sha256 FROM adcp_reporting_row_write_intents
        WHERE ${due}
          AND (next_sweep_at IS NULL OR next_sweep_at <= clock_timestamp())
          AND (row_binding_id = ANY($2::text[]) OR created_objects = '[]'::jsonb)
        ORDER BY sweep_attempts, expires_at LIMIT $3`,
      [input.account_id ?? null, configured, limit]
    );
    let swept = 0;
    let objectsDeleted = 0;
    let failed = 0;
    for (const intent of expired.rows) {
      input.signal?.throwIfAborted();
      const key = [intent.row_binding_id, intent.row_set_id, intent.content_sha256];
      try {
        const claimed = await this.transaction(
          async client => {
            // An older writer still running during a rolling upgrade may append the pre-alignment keys
            // (`objectKey`, `nativeVersion`); read both so its objects are still swept.
            const updated = await client.query<{ created_objects: RecordedIntentObject[] }>(
              `UPDATE adcp_reporting_row_write_intents SET state = 'sweeping'
                WHERE row_binding_id = $1 AND row_set_id = $2 AND content_sha256 = $3
                  AND (state = 'sweeping' OR expires_at <= clock_timestamp())
                RETURNING created_objects`,
              key
            );
            return updated.rows[0] ? recordedIntentObjects(updated.rows[0].created_objects) : undefined;
          },
          { preBeginAdvisoryLock: accountLock(intent.account_id) }
        );
        if (!claimed) continue;
        // Only objects no committed chunk and no other open upload references are removed.
        const deleted = await this.deleteUnreferencedObjects(intent.row_binding_id, claimed, {}, input.signal);
        await this.query(
          `DELETE FROM adcp_reporting_row_write_intents
            WHERE row_binding_id = $1 AND row_set_id = $2 AND content_sha256 = $3 AND state = 'sweeping'`,
          key
        );
        swept += 1;
        objectsDeleted += deleted;
      } catch {
        failed += 1;
        // An abort is shutdown, not a fault: it must not push the intent into backoff.
        if (!input.signal?.aborted) {
          await this.query(
            `UPDATE adcp_reporting_row_write_intents
                SET sweep_attempts = sweep_attempts + 1,
                    next_sweep_at = clock_timestamp() + ${backoffIntervalSql('sweep_attempts + 1')}
              WHERE row_binding_id = $1 AND row_set_id = $2 AND content_sha256 = $3`,
            key
          ).catch(() => undefined);
        }
      }
    }
    // What is still waiting after this pass, so a host can see work no pass is reaching.
    const backlog = (
      await this.query<{ skipped: string; deferred: string; overdue: string }>(
        `SELECT count(*) FILTER (WHERE row_binding_id <> ALL($2::text[]) AND created_objects <> '[]'::jsonb) AS skipped,
                count(*) FILTER (WHERE (row_binding_id = ANY($2::text[]) OR created_objects = '[]'::jsonb)
                                   AND next_sweep_at > clock_timestamp()) AS deferred,
                count(*) FILTER (WHERE expires_at <= clock_timestamp() - ($3::integer * INTERVAL '1 second')) AS overdue
           FROM adcp_reporting_row_write_intents
          WHERE ${due}`,
        [input.account_id ?? null, configured, overdueAfter]
      )
    ).rows[0]!;
    return {
      swept,
      objectsDeleted,
      failed,
      skippedUnconfigured: Number(backlog.skipped),
      deferred: Number(backlog.deferred),
      overdue: Number(backlog.overdue),
    };
  }

  /**
   * Delete row objects that no ledger record or open upload names (adcontextprotocol/adcp#7996 §4.2).
   * Opt-in, listing-based and read-only unless it deletes; see `docs/guides/REPORTING-OPERATIONS.md`.
   *
   * The write-intent sweep deletes only what an intent lists. It cannot see an object whose `PUT`
   * succeeded before the intent recorded it, an intent for a binding no running host configures, or
   * an intent lost to a database restore. This lists each configured object binding under its owned
   * prefix, `{prefix}/{namespace_key}/`, and deletes an object only when all of these hold:
   *
   * - its key is a well-formed row object (`.jsonl` or `.jsonl.gz`) under that prefix;
   * - it was written more than `minAgeSeconds` ago (default 7 days, at least 1 day), so no writer
   *   that still holds a lease can be mid-upload;
   * - no row set that is not already `pruned` has a chunk at its key, and no write intent lists it,
   *   at any version and under any binding (a pre-check that errs towards leaking, because two
   *   bindings can share a bucket and prefix);
   * - under the per-object advisory lock of every binding (taken only here and by a commit that adopts
   *   an object its own intent did not record), no `live` or `unavailable` row set under any binding
   *   references that exact version and no open intent created it (the check every other delete makes,
   *   widened to every binding), and the provider deletes that exact version.
   *
   * `readOnly` bindings are skipped unless `includeReadOnly`. A binding whose provider has no `list`
   * is reported in `unsupported`. `dryRun` deletes nothing and reports what would go in `candidates`.
   * `limit` bounds the objects examined per binding per pass; pass `result.cursors` back as `cursors`
   * to resume where the last pass stopped (a binding absent from `cursors` starts from the beginning,
   * which is also where a binding that finished its listing starts next time).
   *
   * Deleting needs `acknowledgeExclusiveNamespace: true`: enable it only on the ledger database that
   * owns the namespace. A clone or restore of that database that still points at the same bucket
   * shares its `namespace_key`, and would delete the objects of every row set the original wrote after
   * the clone was taken. That flag is copied with the configuration, so it is backed by a fence: a real
   * pass first claims the namespace (a create-only object under `{prefix}/{namespace_key}/_collector-fence/`
   * and a row in `adcp_reporting_orphan_collector_fences`) and deletes only while the object store's
   * highest claim is exactly the one this database recorded. A database copied before the original's last
   * pass sees a newer claim and refuses: its binding is reported `fenced` with a `cause`, in `fenced`, and
   * in the maintenance warnings, and nothing more is deleted (a fence that advances mid-pass stops the pass
   * at the next check, within 25 deletes, and `deleted` keeps what went before). A `dryRun` checks the fence without claiming it
   * and reports fenced bindings the same way. After a restore, or when the original is gone, take the
   * namespace over deliberately with `takeOverOrphanCollectorFence`. Everything the listing finds under
   * the owned prefix with a row-object key is treated as written by this SDK, so do not store other
   * `.jsonl` files there. `deleted` counts delete requests that found nothing referenced; an object
   * another host removed first still counts.
   */
  async collectOrphanedRowObjects(
    input: {
      minAgeSeconds?: number;
      limit?: number;
      pageSize?: number;
      dryRun?: boolean;
      includeReadOnly?: boolean;
      /** Restrict the pass to these binding IDs. Defaults to every configured object binding. */
      bindings?: readonly string[];
      /** Resume listings by binding ID, from a previous result's `cursors`. */
      cursors?: Readonly<Record<string, string>>;
      /**
       * Bindings whose listing already finished in the current cycle (earlier results' `completed`). They
       * are not listed again, so a cycle that spans several passes does not rescan them every pass.
       */
      skipBindings?: readonly string[];
      /**
       * Required to delete anything (not for `dryRun`): the caller's statement that this ledger database
       * is the only one that owns this namespace, and not a clone or restore pointed at the same bucket.
       */
      acknowledgeExclusiveNamespace?: boolean;
      /** Override the clock the age threshold uses. For tests only; never set it in production. */
      now?: Date;
      signal?: AbortSignal;
    } = {}
  ): Promise<ReportingOrphanCollectionResultV1> {
    const minAgeSeconds = input.minAgeSeconds ?? DEFAULT_ORPHAN_MIN_AGE_SECONDS;
    if (!Number.isSafeInteger(minAgeSeconds) || minAgeSeconds < MIN_ORPHAN_MIN_AGE_SECONDS) {
      throw new RangeError(
        `minAgeSeconds must be an integer of at least ${MIN_ORPHAN_MIN_AGE_SECONDS} (1 day): an object younger than ` +
          'the longest write deadline plus intent expiry may belong to an upload still in flight'
      );
    }
    const limit = input.limit ?? 1_000;
    positiveInteger(limit, 'limit');
    const pageSize = input.pageSize ?? Math.min(limit, 500);
    positiveInteger(pageSize, 'pageSize');
    const dryRun = input.dryRun === true;
    if (!dryRun && input.acknowledgeExclusiveNamespace !== true) {
      throw new TypeError(
        'collectOrphanedRowObjects deletes objects: pass acknowledgeExclusiveNamespace: true to confirm this ' +
          'ledger database is the only one that owns the namespace (not a clone or restore pointed at the same ' +
          'bucket), or pass dryRun: true'
      );
    }
    const clock = input.now ?? new Date();
    if (!(clock instanceof Date) || !Number.isFinite(clock.getTime())) {
      throw new RangeError('now must be a valid Date');
    }
    const summaries = this.rowStorage.objectBindingSummaries();
    for (const id of input.bindings ?? []) {
      if (!summaries.some(summary => summary.id === id)) {
        throw new RangeError(`bindings names ${id}, which is not a configured object binding`);
      }
    }
    const result: ReportingOrphanCollectionResultV1 = {
      dryRun,
      listed: 0,
      referenced: 0,
      tooYoung: 0,
      foreign: 0,
      deleted: 0,
      wouldDelete: 0,
      failed: 0,
      unsupported: [],
      skippedReadOnly: [],
      fenced: [],
      candidates: [],
      cursors: {},
      completed: [],
      bindings: [],
    };
    const tables = await this.optionalTables();
    if (!tables.has('adcp_reporting_row_sets') || !tables.has('adcp_reporting_row_write_intents')) return result;
    const hasFenceTable = tables.has('adcp_reporting_orphan_collector_fences');
    // One fence check or claim per physical fence per pass: bindings that share a bucket and prefix share it.
    const gates = new Map<string, { ok: true } | { ok: false; refusal: ReportingOrphanFenceRefusalV1 }>();
    const gate = async (bindingId: string, mode: 'claim' | 'check') => {
      const { scope } = await this.rowStorage.collectorFenceLocation(bindingId);
      if (mode === 'claim') {
        const known = gates.get(scope);
        if (known) return known;
      }
      const outcome = await this.orphanFenceGate(
        bindingId,
        scope,
        mode === 'claim' && dryRun ? 'check' : mode,
        hasFenceTable,
        input.signal
      );
      if (mode === 'claim') gates.set(scope, outcome);
      return outcome;
    };
    const cutoff = clock.getTime() - minAgeSeconds * 1000;
    for (const summary of summaries) {
      if (input.bindings && !input.bindings.includes(summary.id)) continue;
      if (input.skipBindings?.includes(summary.id)) continue;
      input.signal?.throwIfAborted();
      const outcome: ReportingOrphanBindingResultV1 = {
        bindingId: summary.id,
        status: 'complete',
        listed: 0,
        referenced: 0,
        tooYoung: 0,
        foreign: 0,
        deleted: 0,
        wouldDelete: 0,
        failed: 0,
      };
      result.bindings.push(outcome);
      if (summary.readOnly && input.includeReadOnly !== true) {
        outcome.status = 'read_only';
        result.skippedReadOnly.push(summary.id);
        continue;
      }
      if (!summary.listable) {
        outcome.status = 'unsupported';
        result.unsupported.push(summary.id);
        continue;
      }
      let token = input.cursors?.[summary.id];
      // The ownership fence comes before any listing: a clone or restore must not even enumerate for deletion.
      try {
        const claim = await gate(summary.id, 'claim');
        if (!claim.ok) {
          outcome.status = 'fenced';
          outcome.fence = claim.refusal;
          result.fenced.push(summary.id);
          continue;
        }
      } catch (error) {
        input.signal?.throwIfAborted();
        outcome.status = 'failed';
        outcome.error = isReportingRowStoreError(error) ? error.code : 'INTERNAL_ERROR';
        outcome.failed += 1;
        // The listing never started, so the position it had stays where it was.
        if (token !== undefined) result.cursors[summary.id] = token;
        continue;
      }
      // A failure on the first page of a resumed listing drops the cursor: a stale or invalid token must
      // not wedge the binding, and restarting from the beginning is always safe.
      let resumed = token !== undefined;
      let dropCursor = false;
      let examined = 0;
      let pages = 0;
      // Pages that carry no objects (S3 delete markers, unversioned entries) do not move `examined`, so
      // the pass also stops after a bounded number of requests.
      const maxPages = Math.ceil(limit / pageSize) * 4;
      try {
        for (;;) {
          input.signal?.throwIfAborted();
          const page = await this.rowStorage.listObjects(summary.id, {
            pageSize: Math.min(pageSize, limit - examined),
            ...(token !== undefined ? { pageToken: token } : {}),
            ...(input.signal ? { signal: input.signal } : {}),
          });
          resumed = false;
          pages += 1;
          examined += page.objects.length + page.foreign;
          outcome.listed += page.objects.length + page.foreign;
          outcome.foreign += page.foreign;
          const old: ReportingRowObjectListEntryV1[] = [];
          for (const entry of page.objects) {
            if (!ROW_OBJECT_KEY_SUFFIX.test(entry.objectRef)) {
              outcome.foreign += 1;
              continue;
            }
            const written = Date.parse(entry.createdAt);
            // An unreadable write time is treated as young: never delete on a guess.
            if (!Number.isFinite(written) || written > cutoff) {
              outcome.tooYoung += 1;
              continue;
            }
            old.push(entry);
          }
          const named = await this.rowObjectKeysNamedByRecords(old.map(entry => entry.objectRef));
          // Another database may claim the namespace while this pass runs: read the fence again before the
          // first delete of every page and then every ORPHAN_FENCE_RECHECK_DELETES deletes after it.
          let sinceFenceCheck = ORPHAN_FENCE_RECHECK_DELETES;
          let fencedMidPass = false;
          for (const entry of old) {
            input.signal?.throwIfAborted();
            if (named.has(entry.objectRef)) {
              outcome.referenced += 1;
              continue;
            }
            if (dryRun) {
              outcome.wouldDelete += 1;
              if (result.candidates.length < MAX_ORPHAN_CANDIDATES) {
                result.candidates.push({
                  bindingId: summary.id,
                  objectRef: entry.objectRef,
                  nativeVersionRef: entry.nativeVersionRef,
                  sizeBytes: entry.sizeBytes,
                  createdAt: entry.createdAt,
                });
              }
              continue;
            }
            if (sinceFenceCheck >= ORPHAN_FENCE_RECHECK_DELETES) {
              const again = await gate(summary.id, 'check');
              if (!again.ok) {
                outcome.status = 'fenced';
                outcome.fence = again.refusal;
                result.fenced.push(summary.id);
                fencedMidPass = true;
                break;
              }
              sinceFenceCheck = 0;
            }
            sinceFenceCheck += 1;
            try {
              // The only delete that takes the per-object lock: no record names this object, so a commit may be
              // adopting it unrecorded. The exact-version reference check runs under that lock.
              const removed = await this.deleteOrphanedObject(
                summary.id,
                { objectRef: entry.objectRef, nativeVersionRef: entry.nativeVersionRef },
                input.signal
              );
              if (removed) outcome.deleted += 1;
              else outcome.referenced += 1;
            } catch {
              input.signal?.throwIfAborted();
              outcome.failed += 1;
            }
          }
          if (fencedMidPass) break;
          if (page.nextPageToken !== undefined && page.nextPageToken === token) {
            dropCursor = true;
            throw new ReportingRowStoreError('PROVIDER_UNAVAILABLE', 'provider returned the same page token twice');
          }
          token = page.nextPageToken;
          if (token === undefined) {
            result.completed.push(summary.id);
            break;
          }
          if (examined >= limit || pages >= maxPages) {
            outcome.status = 'partial';
            result.cursors[summary.id] = token;
            break;
          }
        }
      } catch (error) {
        input.signal?.throwIfAborted();
        outcome.status = 'failed';
        outcome.error = isReportingRowStoreError(error) ? error.code : 'INTERNAL_ERROR';
        outcome.failed += 1;
        // A listing failure retries the same page next pass. (A delete that fails is counted and the pass
        // moves on, so one stuck object cannot hold up the rest; it is retried on the next full listing.)
        if (token !== undefined && !resumed && !dropCursor) result.cursors[summary.id] = token;
      }
    }
    for (const outcome of result.bindings) {
      result.listed += outcome.listed;
      result.referenced += outcome.referenced;
      result.tooYoung += outcome.tooYoung;
      result.foreign += outcome.foreign;
      result.deleted += outcome.deleted;
      result.wouldDelete += outcome.wouldDelete;
      result.failed += outcome.failed;
    }
    return result;
  }

  /**
   * Whether this database may collect orphans under a binding's namespace, and for a real pass the claim that
   * makes it so (see `orphan-fence.ts`). `check` only reads: it is what `dryRun` and the per-page recheck use.
   * `claim` runs under a per-fence advisory lock: it verifies the object store's highest epoch is exactly the
   * claim this database recorded, records the next epoch and a fresh token in the database, and only then
   * writes that epoch's object create-only. The intent is committed before the object is written, so a crash
   * between the two is finished by the next pass instead of looking like another database's claim.
   *
   * Each real pass claims a new epoch (the `gates` cache is per call), so a cycle spread over many partial passes
   * writes and prunes one tiny object per pass. The claim holds a pool connection and the advisory lock across the
   * object-store listing and read, so a slow bucket pins one connection for up to the read deadline.
   */
  private async orphanFenceGate(
    bindingId: string,
    scope: string,
    mode: 'claim' | 'check',
    fencesTable: boolean,
    signal?: AbortSignal
  ): Promise<{ ok: true } | { ok: false; refusal: ReportingOrphanFenceRefusalV1 }> {
    if (!fencesTable) {
      return {
        ok: false,
        refusal: {
          cause: 'migration_required',
          detail:
            'the orphan collector fence table does not exist: apply the pending reporting-storage migration ' +
            '(npx adcp-reporting-storage migrate), then orphan collection can claim its namespace',
        },
      };
    }
    try {
      if (mode === 'check') {
        // The bucket first, then the row. A claim commits its intent to the row before it writes the object, so
        // a row read after the bucket is never behind a claim of this database that the bucket already shows
        // (a sibling host claiming between the two reads would otherwise look like another database's claim).
        const { latest } = await this.latestOrphanFence(bindingId, signal);
        const row = await this.orphanFenceRow(scope);
        const decision = decideOrphanFence(row?.row ?? null, latest);
        return decision.action === 'fenced' ? { ok: false, refusal: decision.refusal } : { ok: true };
      }
      const claimed = await this.claimOrphanFence(bindingId, scope, signal, true, async stored => {
        const { entries, latest } = await this.latestOrphanFence(bindingId, signal);
        const decision = decideOrphanFence(stored?.row ?? null, latest);
        if (decision.action === 'fenced') return { refusal: decision.refusal };
        // An unfinished claim is finished under a fresh token, never the recorded one: a copy of this database
        // taken while the claim was unfinished carries the same token, and both could then "adopt" the same
        // object. With distinct tokens, create-only leaves exactly one of them the owner.
        return {
          record: {
            epoch: decision.action === 'complete' ? stored!.row.epoch : decision.epoch,
            token: randomUUID(),
            previousToken: decision.action === 'complete' ? stored!.row.previousToken : decision.previousToken,
            claimedAt: new Date().toISOString(),
          },
          entries,
          previousEpoch: latest?.epoch ?? null,
        };
      });
      if (claimed.kind === 'fenced') return { ok: false, refusal: claimed.refusal };
      if (claimed.kind === 'lost') {
        return {
          ok: false,
          refusal: {
            cause: 'claim_lost',
            detail:
              `another database claimed epoch ${claimed.record.epoch} first. If this database is the only one that ` +
              'owns this namespace, call takeOverOrphanCollectorFence({ acknowledgePreviousOwnerGone: true }); ' +
              'otherwise leave orphan collection off on this copy.',
            fenceEpoch: claimed.found.epoch,
            recordedEpoch: claimed.record.epoch,
          },
        };
      }
      return { ok: true };
    } catch (error) {
      // Fence objects that are not exactly what this collector writes fail closed.
      if (isReportingRowStoreError(error) && error.code === 'ROWS_INTEGRITY_FAILED') {
        return {
          ok: false,
          refusal: {
            cause: 'fence_unreadable',
            detail:
              'the collector fence objects under this namespace are malformed, oversized, duplicated or name ' +
              'another namespace. Inspect them; once the namespace is known to be owned by this database alone, ' +
              'call takeOverOrphanCollectorFence({ acknowledgePreviousOwnerGone: true }).',
          },
        };
      }
      throw error;
    }
  }

  /**
   * Claim one fence epoch for this database, under a session-level advisory lock held from the decision to the
   * object write. `plan` runs inside the transaction with the stored row, reads the bucket and returns either a
   * refusal or the claim to make (and the entries it supersedes). The claim's intent (epoch, token) is committed
   * before the object is written, so a crash between the two is finished by the next pass instead of looking like
   * another database's claim; holding the lock through the write keeps a sibling host of this database from
   * finishing that claim under another token while the first write is still in flight. A clone has its own
   * database and its own lock, which is exactly why the object store's create-only write decides between them.
   */
  private async claimOrphanFence(
    bindingId: string,
    scope: string,
    signal: AbortSignal | undefined,
    keepPredecessor: boolean,
    plan: (
      stored: { row: OrphanFenceRow; claimedAt: string } | null
    ) => Promise<
      | { refusal: ReportingOrphanFenceRefusalV1 }
      | { record: OrphanFenceRecord; entries: OrphanFenceEntry[]; previousEpoch: number | null }
    >
  ): Promise<
    | { kind: 'fenced'; refusal: ReportingOrphanFenceRefusalV1 }
    | { kind: 'lost'; record: OrphanFenceRecord; found: OrphanFenceRecord }
    | { kind: 'claimed'; record: OrphanFenceRecord; previousEpoch: number | null }
  > {
    let client: ReportingPgClient;
    try {
      client = await this.pool.connect();
    } catch (cause) {
      throw new Error('PostgresReportingLedgerStore database connection failed', { cause });
    }
    let locked = false;
    let timeoutSet = false;
    let releaseError: Error | undefined;
    try {
      // A sibling holds the lock across its object-store write, which has its own deadline.
      await client.query("SET lock_timeout = '120s'");
      timeoutSet = true;
      await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`adcp.orphan_fence:${scope}`]);
      locked = true;
      await client.query('RESET lock_timeout');
      timeoutSet = false;
      await client.query('BEGIN');
      let planned: Awaited<ReturnType<typeof plan>>;
      try {
        planned = await plan(await this.orphanFenceRow(scope, client));
        if ('record' in planned) {
          await client.query(
            `INSERT INTO adcp_reporting_orphan_collector_fences (fence_scope, epoch, token, previous_token, claimed_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (fence_scope) DO UPDATE
               SET epoch = EXCLUDED.epoch, token = EXCLUDED.token,
                   previous_token = EXCLUDED.previous_token, claimed_at = EXCLUDED.claimed_at`,
            [scope, planned.record.epoch, planned.record.token, planned.record.previousToken, planned.record.claimedAt]
          );
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      if ('refusal' in planned) return { kind: 'fenced', refusal: planned.refusal };
      const written = await this.rowStorage.putCollectorFence(bindingId, planned.record, signal);
      if (written.record.token !== planned.record.token) {
        return { kind: 'lost', record: planned.record, found: written.record };
      }
      // A claim keeps its predecessor (an unfinished claim is recognised by it) and prunes everything older. A
      // takeover has just written and confirmed its object, so it supersedes every object and version it saw.
      await this.rowStorage.deleteCollectorFence(
        bindingId,
        planned.entries.filter(entry => entry.epoch < planned.record.epoch - (keepPredecessor ? 1 : 0)),
        signal
      );
      return { kind: 'claimed', record: planned.record, previousEpoch: planned.previousEpoch };
    } finally {
      try {
        if (timeoutSet) await client.query('RESET lock_timeout');
        if (locked)
          await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [`adcp.orphan_fence:${scope}`]);
      } catch (cleanupCause) {
        releaseError = cleanupCause instanceof Error ? cleanupCause : new Error('Orphan fence lock release failed');
      }
      client.release(releaseError);
    }
  }

  private async orphanFenceRow(
    scope: string,
    client?: ReportingPgClient
  ): Promise<{ row: OrphanFenceRow; claimedAt: string } | null> {
    const sql = `SELECT epoch::text AS epoch, token, previous_token, claimed_at
                   FROM adcp_reporting_orphan_collector_fences WHERE fence_scope = $1`;
    const result = client
      ? await client.query<{ epoch: string; token: string; previous_token: string | null; claimed_at: Date }>(sql, [
          scope,
        ])
      : await this.query<{ epoch: string; token: string; previous_token: string | null; claimed_at: Date }>(sql, [
          scope,
        ]);
    const found = result.rows[0];
    if (!found) return null;
    return {
      row: { epoch: Number(found.epoch), token: found.token, previousToken: found.previous_token },
      claimedAt: new Date(found.claimed_at).toISOString(),
    };
  }

  /** The object store's current claim: the highest epoch listed, read and verified. */
  private async latestOrphanFence(
    bindingId: string,
    signal?: AbortSignal
  ): Promise<{ entries: OrphanFenceEntry[]; latest: { epoch: number; token: string } | null }> {
    const entries = await this.rowStorage.listCollectorFence(bindingId, signal);
    const newest = entries[entries.length - 1];
    if (!newest) return { entries, latest: null };
    const record = await this.rowStorage.readCollectorFence(bindingId, newest, signal);
    return { entries, latest: { epoch: record.epoch, token: record.token } };
  }

  /**
   * Take over the orphan collector's namespace fence: the deliberate step after a restore, or when the database
   * that held the fence is gone for good. It claims the next epoch for this database, so the previous holder
   * (and every other copy of its state) is fenced out, and this database's collector can delete again.
   *
   * Do this only when this database is the one that should own the namespace. If the original is still running,
   * taking over from a clone fences the original and lets the clone delete its objects: the acknowledgement
   * exists because nothing else can tell them apart. `acknowledgePreviousOwnerGone: true` is required.
   *
   * A takeover does not stop a collector that is already mid-pass: that pass notices the new epoch at its next
   * fence check, which is at most 25 deletes later. Stop the previous owner's collector before you take over.
   *
   * Takes over every writable (or, with `includeReadOnly`, every) object binding whose provider can list, or
   * only the `bindings` named; bindings that share a bucket, prefix and installation share one fence and are
   * reported together. Requires the `0009` migration.
   */
  async takeOverOrphanCollectorFence(input: {
    acknowledgePreviousOwnerGone: boolean;
    bindings?: readonly string[];
    includeReadOnly?: boolean;
    signal?: AbortSignal;
  }): Promise<ReportingOrphanFenceTakeoverV1[]> {
    if (input?.acknowledgePreviousOwnerGone !== true) {
      throw new TypeError(
        'takeOverOrphanCollectorFence fences out the namespace’s current owner: pass acknowledgePreviousOwnerGone: ' +
          'true to confirm that database is gone or must never collect again'
      );
    }
    const summaries = this.rowStorage.objectBindingSummaries();
    for (const id of input.bindings ?? []) {
      const summary = summaries.find(item => item.id === id);
      if (!summary) throw new RangeError(`bindings names ${id}, which is not a configured object binding`);
      if (!summary.listable) throw new RangeError(`bindings names ${id}, whose provider cannot list objects`);
    }
    const tables = await this.query<{ present: boolean }>(
      `SELECT to_regclass('adcp_reporting_orphan_collector_fences') IS NOT NULL AS present`
    );
    if (!tables.rows[0]?.present) {
      throw new Error('the orphan collector fence table does not exist: run npx adcp-reporting-storage migrate');
    }
    const selected = summaries.filter(
      summary =>
        summary.listable &&
        (input.bindings ? input.bindings.includes(summary.id) : input.includeReadOnly === true || !summary.readOnly)
    );
    const byScope = new Map<string, string[]>();
    for (const summary of selected) {
      const { scope } = await this.rowStorage.collectorFenceLocation(summary.id);
      byScope.set(scope, [...(byScope.get(scope) ?? []), summary.id]);
    }
    const taken: ReportingOrphanFenceTakeoverV1[] = [];
    for (const [scope, bindingIds] of byScope) {
      input.signal?.throwIfAborted();
      const bindingId = bindingIds[0]!;
      const claimed = await this.claimOrphanFence(bindingId, scope, input.signal, false, async stored => {
        const entries = await this.rowStorage.listCollectorFence(bindingId, input.signal, { tolerant: true });
        const newest = entries[entries.length - 1];
        // A malformed newest object is exactly what a takeover is for: its key still gives the epoch to supersede.
        // Several versions of the newest epoch are ambiguous, so none of them names the previous token.
        const previous =
          newest && entries.filter(entry => entry.epoch === newest.epoch).length === 1
            ? await this.rowStorage.readCollectorFence(bindingId, newest, input.signal).catch(error => {
                if (isReportingRowStoreError(error) && error.code === 'ROWS_INTEGRITY_FAILED') return null;
                throw error;
              })
            : null;
        return {
          record: {
            epoch: Math.max(newest?.epoch ?? 0, stored?.row.epoch ?? 0) + 1,
            token: randomUUID(),
            previousToken: previous?.token ?? null,
            claimedAt: new Date().toISOString(),
          },
          entries,
          previousEpoch: newest?.epoch ?? null,
        };
      });
      if (claimed.kind !== 'claimed') {
        throw new ReportingRowStoreError(
          'STATE_UNAVAILABLE',
          claimed.kind === 'lost'
            ? `another database claimed epoch ${claimed.record.epoch} while this takeover ran; run it again`
            : 'the takeover was refused'
        );
      }
      taken.push({ bindingIds, epoch: claimed.record.epoch, previousEpoch: claimed.previousEpoch });
    }
    return taken;
  }

  /**
   * Of these object keys, the ones a ledger record names at any version, under any binding: a chunk of a row
   * set that is not yet `pruned`, or an object any write intent lists. Version- and binding-blind on purpose:
   * two bindings can share a bucket and prefix (a retired binding kept `readOnly` next to its successor), and
   * the orphan collector would rather leak than delete near a record.
   */
  private async rowObjectKeysNamedByRecords(keys: readonly string[]): Promise<Set<string>> {
    if (keys.length === 0) return new Set();
    const rows = await this.query<{ object_ref: string }>(
      `SELECT chunk.object_ref FROM adcp_reporting_row_chunks chunk
         JOIN adcp_reporting_row_sets row_set ON row_set.row_set_id = chunk.row_set_id
        WHERE chunk.object_ref = ANY($1::text[]) AND row_set.rows_state <> 'pruned'
       UNION
       SELECT COALESCE(object->>'object_ref', object->>'objectKey') AS object_ref
         FROM adcp_reporting_row_write_intents intent, jsonb_array_elements(intent.created_objects) object
        WHERE COALESCE(object->>'object_ref', object->>'objectKey') = ANY($1::text[])`,
      [keys]
    );
    return new Set(rows.rows.map(row => row.object_ref));
  }

  /**
   * Delete external row objects, skipping any object another row set still references. Takes no
   * advisory lock and holds no transaction (or pooled connection) across the provider delete.
   *
   * An object is deleted only when no chunk of a live (or unavailable) row set outside this
   * operation references the same binding, key and native version, and no other open write intent
   * created it. Row sets already `pruning` or `pruned` do not count: their own operation deletes
   * the object, and counting them would let two concurrent retirements each skip the object and
   * leak it. `scope` names what this operation is deleting: an obligation (retirement) or a row set
   * (compaction); the intent sweep passes neither.
   *
   * Why the check needs no lock against a committing writer (the proof, case by case):
   *
   * - Every writable template includes `{revision_key}` (a SHA-256 of the row set ID) and
   *   `{content_sha256}`, so only one row set can ever name a given key through a writable binding.
   *   Whatever deletes an object named by a committed chunk row or an open intent is deleting an object
   *   only that row set could commit. A committed row set is replayed: a late writer that passed the
   *   replay check can still adopt its just-committed object, but its commit inserts nothing (the row set
   *   exists), so it cannot reference an object a retirement or compaction then deletes. A `readOnly`
   *   binding's old template can map several row sets to one object, but nothing adopts through it; there
   *   the reference check and the `pruning` order below are the whole argument (and no lock ever covered
   *   more). Bindings that share one bucket and prefix must route a row set to one binding across
   *   attempts: the reference check is per binding outside the orphan collector.
   * - Header-only revisions share chunks within an obligation. The sharing commit holds the account
   *   lock and `FOR SHARE`-locks a predecessor that must still be `live`; retirement and compaction
   *   move a row set to `pruning` under the same account lock before they delete anything. So a
   *   sharer either commits first (its chunk rows are then visible to the check, which skips the
   *   delete) or fails with `STATE_UNAVAILABLE`.
   * - The intent sweep moves an expired `open` intent to `sweeping` under the account lock, and the
   *   writer closes that intent, still `open`, in the commit transaction that inserts its chunk
   *   rows. Exactly one wins; a writer past its lease cannot commit objects the sweep deletes.
   * - Concurrent retirements and compactions are ordered by the state each commits before its check.
   * - Deletes are pinned to an exact native version, so one cannot remove a re-created object.
   *
   * The one delete that still needs a lock is of an object no record names
   * (`collectOrphanedRowObjects`): `deleteOrphanedObject` takes the per-object lock that a commit
   * adopting an unrecorded object also takes (`writePreparedRowSet`).
   *
   * A skipped object stays for the row set that owns it: that row set's own retirement,
   * compaction or sweep deletes it, because by then nothing else references it.
   */
  private async deleteUnreferencedObjects(
    bindingId: string,
    objects: readonly { objectRef: string; nativeVersionRef: string }[],
    scope: { obligationId?: string; rowSetId?: string },
    signal?: AbortSignal
  ): Promise<number> {
    let deleted = 0;
    const pool: RowObjectQueryable = { query: (text, values) => this.query(text, values) };
    for (const object of objects) {
      signal?.throwIfAborted();
      if (await this.isRowObjectReferenced(pool, bindingId, object, scope)) continue;
      await this.rowStorage.deleteObjects(bindingId, [object], signal);
      deleted += 1;
    }
    return deleted;
  }

  /**
   * Delete one object that no ledger record named when `collectOrphanedRowObjects` listed it, under the
   * advisory lock `adcp-reporting-object:{binding}:{objectRef}` of every binding that can name it. This is
   * the only delete that takes the lock: an object no record names can be adopted, unrecorded, by a
   * writer's commit (a retry that finds an object an earlier attempt created but never recorded), and that
   * commit takes the same lock before it proves the object and inserts its chunk rows. So either this
   * delete wins and the commit's version-pinned `stat` fails it cleanly, or the commit wins and this
   * check sees its chunk rows and skips.
   *
   * A writer takes the lock of its own binding only, so every binding (those this host configures and
   * those the database has registered, which can share a bucket and prefix) is locked here, in a fixed
   * order. Writers hold one such lock, so no cycle forms. A commit takes the account lock, then object
   * locks; this delete never waits on the account lock while holding an object lock.
   */
  private async deleteOrphanedObject(
    bindingId: string,
    object: { objectRef: string; nativeVersionRef: string },
    signal?: AbortSignal
  ): Promise<boolean> {
    return this.transaction(async client => {
      const lockBindings = [
        ...new Set([
          bindingId,
          ...this.rowStorage.objectBindingIds(),
          ...(
            await client.query<{ row_binding_id: string }>(`SELECT row_binding_id FROM adcp_reporting_row_bindings`)
          ).rows.map(row => row.row_binding_id),
        ]),
      ].sort();
      for (const lockBinding of lockBindings) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          objectLock(lockBinding, object.objectRef),
        ]);
      }
      if (await this.isRowObjectReferenced(client, bindingId, object, { anyBinding: true })) return false;
      await this.rowStorage.deleteObjects(bindingId, [object], signal);
      return true;
    });
  }

  /**
   * Whether a live or unavailable row set outside `scope`, or an open write intent, still names this
   * exact object version. `anyBinding` widens the check to every binding (the orphan collector's).
   */
  private async isRowObjectReferenced(
    queryable: RowObjectQueryable,
    bindingId: string,
    object: { objectRef: string; nativeVersionRef: string },
    scope: { obligationId?: string; rowSetId?: string; anyBinding?: boolean }
  ): Promise<boolean> {
    const referenced = await queryable.query(
      `(SELECT 1 FROM adcp_reporting_row_chunks chunk
          JOIN adcp_reporting_row_sets row_set ON row_set.row_set_id = chunk.row_set_id
         WHERE ($8::boolean OR row_set.row_binding_id = $1) AND chunk.object_ref = $2
           AND chunk.native_version_ref = $3
           AND row_set.rows_state IN ('live', 'unavailable')
           AND ($4::text IS NULL OR chunk.obligation_id <> $4)
           AND ($5::text IS NULL OR chunk.row_set_id <> $5)
         LIMIT 1)
       UNION ALL
       (SELECT 1 FROM adcp_reporting_row_write_intents intent
         WHERE ($8::boolean OR intent.row_binding_id = $1) AND intent.state = 'open'
           AND (intent.created_objects @> $6::jsonb OR intent.created_objects @> $7::jsonb)
         LIMIT 1)`,
      [
        bindingId,
        object.objectRef,
        object.nativeVersionRef,
        scope.obligationId ?? null,
        scope.rowSetId ?? null,
        JSON.stringify([{ object_ref: object.objectRef, native_version_ref: object.nativeVersionRef }]),
        // An older writer still running during a rolling upgrade records the pre-alignment keys.
        JSON.stringify([{ objectKey: object.objectRef, nativeVersion: object.nativeVersionRef }]),
        scope.anyBinding === true,
      ]
    );
    return referenced.rows.length > 0;
  }

  private async optionalTables(): Promise<ReadonlySet<string>> {
    const result = await this.query<{ name: string }>(
      `SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = current_schema()
          AND table_name IN ('adcp_reporting_row_sets', 'adcp_reporting_row_write_intents',
                             'adcp_reporting_materializations', 'adcp_reporting_changes',
                             'adcp_reporting_feed_consumers', 'adcp_reporting_receipts',
                             'adcp_reporting_orphan_collector_fences')`
    );
    return new Set(result.rows.map(row => row.name));
  }

  /**
   * Upload an object-kind row set before its ledger commit (spec §3.5):
   * skip when the document already exists (replay), refuse unless the lease
   * still covers the upload deadline, open or take over an expired write
   * intent under the account lock, then write every chunk create-only,
   * recording each object this upload created in the intent first.
   */
  private async uploadRowSetUnlessCommitted(
    prepared: ReportingPreparedRowSetV1,
    lease: ReportingLedgerLeaseV1,
    table: 'adcp_reporting_revisions' | 'adcp_reporting_adjustments',
    idColumn: 'revision_id' | 'adjustment_id'
  ): Promise<RowSetUploadV1 | undefined> {
    const { input } = prepared;
    const committed = await this.query(`SELECT 1 FROM ${table} WHERE ${idColumn} = $1`, [input.rowSetId]);
    if (committed.rows.length > 0) return undefined;
    // A header-only revision: identical rows already stored for this
    // obligation are referenced instead of uploaded again.
    const shared = await this.rowStorage.findShareable(this.pool, prepared);
    if (shared) return { locators: shared.locators, sharedFrom: shared.rowSetId };
    const ownerToken = reportingRowWriteIntentIdV1();
    const budget = this.rowStorage.writeDeadlineMilliseconds;
    const intentKey = [prepared.bindingId, input.rowSetId, input.binding.sha256];
    await this.transaction(
      async client => {
        const opened = await client.query(
          `INSERT INTO adcp_reporting_row_write_intents
             (row_binding_id, account_id, row_set_id, content_sha256, state, owner_token, expires_at)
           SELECT $1, $2, $3, $4, 'open', $5, obligation.lease_expires_at + ($6::bigint * INTERVAL '1 millisecond')
             FROM adcp_reporting_obligations obligation
            WHERE obligation.obligation_id = $7 AND obligation.lease_owner = $8
              AND obligation.lease_generation = $9
              AND obligation.lease_expires_at - clock_timestamp() >= (($6::bigint + 5000) * INTERVAL '1 millisecond')
           ON CONFLICT (row_binding_id, row_set_id, content_sha256) DO UPDATE
              SET owner_token = EXCLUDED.owner_token, expires_at = EXCLUDED.expires_at
            WHERE adcp_reporting_row_write_intents.state = 'open'
              AND adcp_reporting_row_write_intents.expires_at <= clock_timestamp()
           RETURNING owner_token`,
          [
            prepared.bindingId,
            input.accountId,
            input.rowSetId,
            input.binding.sha256,
            ownerToken,
            budget,
            input.obligationId,
            lease.owner,
            lease.generation,
          ]
        );
        if (opened.rows.length === 1) return;
        const held = await client.query(
          `SELECT lease_expires_at - clock_timestamp() >= (($4::bigint + 5000) * INTERVAL '1 millisecond') AS budget
             FROM adcp_reporting_obligations
            WHERE obligation_id = $1 AND lease_owner = $2 AND lease_generation = $3
              AND lease_expires_at > clock_timestamp()`,
          [input.obligationId, lease.owner, lease.generation, budget]
        );
        if (held.rows.length === 0) throw new ReportingLedgerLeaseLostError();
        if (!held.rows[0]!.budget) {
          throw new ReportingRowStoreError('DEADLINE_EXCEEDED', 'the lease does not cover the row upload deadline');
        }
        throw new ReportingRowStoreError('STATE_UNAVAILABLE', 'another writer holds this row upload');
      },
      { preBeginAdvisoryLock: accountLock(input.accountId) }
    );
    const locators = await this.rowStorage.upload(prepared, ownerToken, async object => {
      const recorded = await this.query(
        `UPDATE adcp_reporting_row_write_intents
            SET created_objects = created_objects || $5::jsonb
          WHERE row_binding_id = $1 AND row_set_id = $2 AND content_sha256 = $3
            AND owner_token = $4 AND state = 'open'`,
        [
          ...intentKey,
          ownerToken,
          JSON.stringify([{ object_ref: object.objectRef, native_version_ref: object.nativeVersionRef }]),
        ]
      );
      if (recorded.rowCount !== 1) {
        throw new ReportingRowStoreError('STATE_UNAVAILABLE', 'the row upload intent was taken over or swept');
      }
    });
    return { locators, ownerToken };
  }

  /** Persist a prepared row set and close its upload intent in the ledger commit transaction. */
  private async writePreparedRowSet(
    client: ReportingLedgerTransactionV1,
    prepared: ReportingPreparedRowSetV1,
    upload: RowSetUploadV1 | undefined
  ): Promise<void> {
    if (prepared.binding.kind === 'postgres') {
      const shared = await this.rowStorage.findShareable(client, prepared);
      await this.rowStorage.writeInTransaction(client, prepared, undefined, shared?.rowSetId);
      return;
    }
    if (!upload) throw new ReportingRowStoreError('STATE_UNAVAILABLE', 'object rows were not uploaded');
    if (upload.sharedFrom) {
      // The shared row set must still be live when this commit lands; retention
      // cannot race it because this writer holds the obligation lease.
      const live = await client.query(
        `SELECT 1 FROM adcp_reporting_row_sets WHERE row_set_id = $1 AND rows_state = 'live' FOR SHARE`,
        [upload.sharedFrom]
      );
      if (live.rows.length !== 1) {
        throw new ReportingRowStoreError('STATE_UNAVAILABLE', 'the shared row set is no longer live');
      }
    } else {
      // Closing the intent and inserting the chunk rows are one transaction, so a reader of the ledger sees
      // an object named by this open intent or by committed chunk rows, never neither.
      const closed = await client.query<{ created_objects: RecordedIntentObject[] }>(
        `DELETE FROM adcp_reporting_row_write_intents
          WHERE row_binding_id = $1 AND row_set_id = $2 AND content_sha256 = $3
            AND owner_token = $4 AND state = 'open'
        RETURNING created_objects`,
        [prepared.bindingId, prepared.input.rowSetId, prepared.input.binding.sha256, upload.ownerToken]
      );
      if (closed.rowCount !== 1) {
        throw new ReportingRowStoreError('STATE_UNAVAILABLE', 'the row upload intent was taken over or swept');
      }
      // A create-only write that found an object already there adopted it. Prove each adopted object is
      // still there at its recorded version (a version-pinned `stat`, no download).
      //
      // An object this writer's own intent recorded as created (an earlier attempt at this row set that
      // was taken over) needs no lock: until this transaction commits the open intent names it, so no
      // delete skips the reference check, the intent sweep cannot claim an intent this commit just closed
      // or one a takeover renewed, and the object's key is unique to this row set, so no other row set's
      // retirement or compaction names it.
      //
      // An adopted object the intent does not record (an earlier attempt's PUT that landed before it was
      // recorded, or one the writer created after a takeover) is named by no record. Only the orphan
      // collector deletes such an object, and it deletes under the per-object lock: take it, in key
      // order, until this transaction ends. A delete that held it finished first and the `stat` below
      // fails this commit, and any later delete sees the chunk rows inserted below and skips.
      const adopted = upload.locators
        .filter(locator => !locator.created)
        .sort((left, right) => (left.objectRef < right.objectRef ? -1 : left.objectRef > right.objectRef ? 1 : 0));
      const recorded = new Set(
        recordedIntentObjects(closed.rows[0]?.created_objects).map(
          object => `${object.objectRef}\u0000${object.nativeVersionRef}`
        )
      );
      for (const locator of adopted) {
        if (recorded.has(`${locator.objectRef}\u0000${locator.nativeVersionRef}`)) continue;
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          objectLock(prepared.bindingId, locator.objectRef),
        ]);
      }
      if (adopted.length > 0) await this.rowStorage.assertObjectsPresent(prepared.bindingId, adopted);
    }
    await this.rowStorage.writeInTransaction(client, prepared, upload.locators, upload.sharedFrom);
  }

  /** Attach verified rows to a revision document whose rows live in row storage. */
  private async hydrateRevision(
    revision: ReportingLedgerRevisionV1,
    accountId: string
  ): Promise<ReportingLedgerRevisionV1> {
    if (Array.isArray(revision.rows)) return revision;
    const handle = await this.rowStorage.find(revision.reporting_revision_id, accountId);
    if (!handle) throw new ReportingRowStoreError('ROWS_INTEGRITY_FAILED', 'revision rows are not recorded');
    if (handle.contentSha256 !== revision.binding.sha256 || handle.rowCount !== revision.binding.rowCount) {
      throw new ReportingRowStoreError('ROWS_INTEGRITY_FAILED', 'row set does not match the revision binding');
    }
    return { ...revision, rows: await this.rowStorage.readAll(handle, revision.wireRevision.control_totals) };
  }

  async listAdjustmentMetadata(obligationId: string): Promise<ReportingLedgerAdjustmentMetadataV1[]> {
    const result = await this.query<JsonRow<ReportingLedgerAdjustmentMetadataV1>>(
      `SELECT data - 'rows' AS data FROM adcp_reporting_adjustments WHERE obligation_id = $1
        ORDER BY adjustment_number, adjustment_id`,
      [obligationId]
    );
    return result.rows.map(row => clone(row.data));
  }

  async putConsumerStatus(status: ReportingLedgerConsumerStatusV1) {
    const obligation = await this.getObligation(status.reporting_obligation_id);
    if (!obligation) throw new Error('Reporting consumer status obligation is unavailable');
    return this.putImmutable(
      `INSERT INTO adcp_reporting_consumer_statuses
         (account_id, consumer_id, consumer_status_id, chain_key, revision_id, obligation_id,
          supersedes_consumer_status_id, is_current, semantic_fingerprint, data, created_at)
       SELECT $1, '__legacy_unscoped_consumer__', $2, $3, $4, $5, $6, true, $7, $8::jsonb, $9
       WHERE NOT EXISTS (
         SELECT 1 FROM adcp_reporting_consumer_statuses
          WHERE consumer_id = '__legacy_unscoped_consumer__' AND consumer_status_id = $2
       )
       ON CONFLICT DO NOTHING RETURNING data`,
      [
        obligation.account.account_id,
        status.consumerStatusId,
        `legacy:${status.consumerStatusId}`,
        status.reporting_revision_id,
        status.reporting_obligation_id,
        status.supersedesConsumerStatusId ?? null,
        digest(status),
        JSON.stringify(status),
        status.createdAt,
      ],
      `SELECT data FROM adcp_reporting_consumer_statuses
        WHERE consumer_id = '__legacy_unscoped_consumer__' AND consumer_status_id = $1
        ORDER BY created_at LIMIT 1`,
      [status.consumerStatusId],
      status,
      value => digest(value),
      `adcp-reporting-legacy-consumer-status:${status.consumerStatusId}`
    );
  }

  async getConsumerStatusBatchReplay(
    input: ReportingConsumerStatusReplayInputV1
  ): Promise<ReportingConsumerStatusBatchResultV1[] | null> {
    const batch = await this.query<
      QueryResultRow & {
        request_fingerprint: string;
        results: Array<{
          kind: 'recorded' | 'unchanged' | 'failed';
          id: string;
          errorCode?: string;
          recovery?: ErrorRecovery;
          retryAfterSeconds?: number;
          safeMessage?: string;
          errorField?: string;
          errorKeyword?: string;
        }>;
      }
    >(
      `SELECT request_fingerprint, results FROM adcp_reporting_consumer_status_batches
       WHERE account_id = $1 AND consumer_id = $2 AND idempotency_key = $3`,
      [input.account_id, input.consumerId, input.idempotencyKey]
    );
    if (!batch.rows[0]) return null;
    if (batch.rows[0].request_fingerprint !== input.requestFingerprint) {
      throw new ReportingConsumerStatusConflictError('Reporting status idempotency key was reused');
    }
    const replay: ReportingConsumerStatusBatchResultV1[] = [];
    for (const result of batch.rows[0].results) {
      if (result.kind === 'failed') {
        replay.push({
          inserted: false,
          reporting_status_id: result.id,
          errorCode: result.errorCode ?? 'VALIDATION_ERROR',
          recovery: result.recovery,
          retryAfterSeconds: result.retryAfterSeconds,
          safeMessage: boundedConsumerStatusSafeMessage(result.safeMessage ?? 'Reporting consumer status was rejected'),
          ...boundedConsumerStatusErrorField(result.errorField),
          ...boundedConsumerStatusErrorKeyword(result.errorKeyword),
        });
        continue;
      }
      const row = await this.query<JsonRow<ReportingLedgerConsumerStatementV1>>(
        `SELECT data FROM adcp_reporting_consumer_statuses
         WHERE consumer_status_id = $1 AND account_id = $2 AND consumer_id = $3`,
        [result.id, input.account_id, input.consumerId]
      );
      if (!row.rows[0]) throw new ReportingConsumerStatusConflictError('Reporting status replay is unavailable');
      replay.push({ inserted: result.kind === 'recorded', value: clone(row.rows[0].data) });
    }
    return replay;
  }

  async syncConsumerStatusBatch(
    input: ReportingConsumerStatusBatchInputV1
  ): Promise<ReportingConsumerStatusBatchResultV1[]> {
    return this.transaction(
      async client => {
        const priorBatch = await client.query<
          QueryResultRow & { request_fingerprint: string; results: StoredConsumerStatusBatchResult[] }
        >(
          `SELECT request_fingerprint, results FROM adcp_reporting_consumer_status_batches
           WHERE account_id = $1 AND consumer_id = $2 AND idempotency_key = $3`,
          [input.account_id, input.consumerId, input.idempotencyKey]
        );
        if (priorBatch.rows[0]) {
          if (priorBatch.rows[0].request_fingerprint !== input.requestFingerprint) {
            throw new ReportingConsumerStatusConflictError('Reporting status idempotency key was reused');
          }
          const replay: ReportingConsumerStatusBatchResultV1[] = [];
          for (const result of priorBatch.rows[0].results) {
            if (result.kind === 'failed') {
              replay.push({
                inserted: false,
                reporting_status_id: result.id,
                errorCode: result.errorCode ?? 'VALIDATION_ERROR',
                recovery: result.recovery,
                retryAfterSeconds: result.retryAfterSeconds,
                safeMessage: boundedConsumerStatusSafeMessage(
                  result.safeMessage ?? 'Reporting consumer status was rejected'
                ),
                ...boundedConsumerStatusErrorField(result.errorField),
                ...boundedConsumerStatusErrorKeyword(result.errorKeyword),
              });
              continue;
            }
            const row = await client.query<JsonRow<ReportingLedgerConsumerStatementV1>>(
              `SELECT data FROM adcp_reporting_consumer_statuses
               WHERE consumer_status_id = $1 AND account_id = $2 AND consumer_id = $3`,
              [result.id, input.account_id, input.consumerId]
            );
            if (!row.rows[0]) throw new ReportingConsumerStatusConflictError('Reporting status replay is unavailable');
            replay.push({
              inserted: input.replayOriginalResults !== false && result.kind === 'recorded',
              value: clone(row.rows[0].data),
            });
          }
          return replay;
        }

        const normalizedIds = normalizeReportingConsumerStatusIdsV1(input.entries);
        const chainKeys = input.entries.map(entry =>
          'status' in entry
            ? reportingConsumerStatusChainKeyV1(entry.status)
            : entry.chainIdentity
              ? reportingConsumerStatusChainKeyFromIdentityV1(entry.chainIdentity)
              : null
        );
        const duplicateChains = new Set(
          chainKeys.filter(
            (value, index): value is string =>
              value !== null && (chainKeys.indexOf(value) !== index || chainKeys.lastIndexOf(value) !== index)
          )
        );
        const duplicateStatusIds = new Set(
          normalizedIds.values
            .filter((_, index) => !normalizedIds.invalidIndexes.has(index))
            .filter((value, index, values) => values.indexOf(value) !== index || values.lastIndexOf(value) !== index)
        );
        const capacity = await client.query<QueryResultRow & { batches: string; statuses: string }>(
          `SELECT
             (SELECT COUNT(*) FROM adcp_reporting_consumer_status_batches
               WHERE account_id = $1 AND consumer_id = $2)::text AS batches,
             (SELECT COUNT(*) FROM adcp_reporting_consumer_statuses
               WHERE account_id = $1 AND consumer_id = $2)::text AS statuses`,
          [input.account_id, input.consumerId]
        );
        const batchCapacityExhausted = Number(capacity.rows[0]?.batches ?? 0) >= MAX_CONSUMER_STATUS_BATCHES;
        let remainingStatements = MAX_CONSUMER_STATUS_STATEMENTS - Number(capacity.rows[0]?.statuses ?? 0);
        const results: ReportingConsumerStatusBatchResultV1[] = [];
        const storedResults: StoredConsumerStatusBatchResult[] = [];
        const fail = (
          statusId: string,
          errorCode: string,
          safeMessage: string,
          errorField?: string,
          recovery: ErrorRecovery = getErrorRecovery(errorCode) ?? DEFAULT_UNKNOWN_ERROR_RECOVERY,
          errorKeyword?: string,
          retryAfterSeconds?: number
        ) => {
          const boundedErrorField = boundedConsumerStatusErrorField(errorField);
          const boundedErrorKeyword = boundedConsumerStatusErrorKeyword(errorKeyword);
          const boundedSafeMessage = boundedConsumerStatusSafeMessage(safeMessage);
          results.push({
            inserted: false,
            reporting_status_id: statusId,
            errorCode,
            recovery,
            retryAfterSeconds,
            safeMessage: boundedSafeMessage,
            ...boundedErrorField,
            ...boundedErrorKeyword,
          });
          storedResults.push({
            kind: 'failed',
            id: statusId,
            errorCode,
            recovery,
            retryAfterSeconds,
            safeMessage: boundedSafeMessage,
            ...boundedErrorField,
            ...boundedErrorKeyword,
          });
        };
        for (const [index, entry] of input.entries.entries()) {
          const statusId = normalizedIds.values[index]!;
          if (normalizedIds.invalidIndexes.has(index)) {
            fail(statusId, 'VALIDATION_ERROR', 'reporting_status_id is invalid', undefined, 'correctable', 'pattern');
            continue;
          }
          if (duplicateStatusIds.has(statusId)) {
            fail(statusId, 'VALIDATION_ERROR', 'reporting_status_id must be unique in a batch');
            continue;
          }
          if (!('status' in entry)) {
            fail(
              statusId,
              'VALIDATION_ERROR',
              entry.validationError,
              entry.validationField,
              'correctable',
              entry.validationKeyword
            );
            continue;
          }
          const status = entry.status;
          if (duplicateChains.has(chainKeys[index]!)) {
            fail(status.reporting_status_id, 'VALIDATION_ERROR', 'A batch may update each status chain only once');
            continue;
          }
          if (status.account_id !== input.account_id || status.consumerId !== input.consumerId) {
            fail(status.reporting_status_id, 'PERMISSION_DENIED', 'Reporting status scope is unavailable');
            continue;
          }
          const fingerprint = reportingConsumerStatusFingerprintV1(status);
          const existing = await client.query<
            JsonRow<ReportingLedgerConsumerStatementV1> & {
              semantic_fingerprint: string;
              account_id: string;
              consumer_id: string;
            }
          >(
            `SELECT data, semantic_fingerprint, account_id, consumer_id FROM adcp_reporting_consumer_statuses
             WHERE consumer_status_id = $1 AND account_id = $2 AND consumer_id = $3 FOR UPDATE`,
            [status.reporting_status_id, input.account_id, input.consumerId]
          );
          if (existing.rows[0]) {
            if (existing.rows[0].semantic_fingerprint !== fingerprint) {
              fail(status.reporting_status_id, 'IDEMPOTENCY_CONFLICT', 'reporting_status_id is unavailable');
              continue;
            }
            results.push({ inserted: false, value: clone(existing.rows[0].data) });
            storedResults.push({ kind: 'unchanged', id: status.reporting_status_id });
            continue;
          }
          const prevalidation = entry.validationError;
          if (prevalidation) {
            fail(
              status.reporting_status_id,
              'VALIDATION_ERROR',
              prevalidation,
              entry.validationField,
              'correctable',
              entry.validationKeyword
            );
            continue;
          }
          if (Buffer.byteLength(JSON.stringify(status), 'utf8') > REPORTING_CONSUMER_STATUS_MAX_BYTES) {
            fail(
              status.reporting_status_id,
              'REPORTING_STATUS_TOO_LARGE',
              'Reporting consumer status exceeds 64 KiB',
              undefined,
              'correctable'
            );
            continue;
          }
          if (batchCapacityExhausted || remainingStatements <= 0) {
            fail(
              status.reporting_status_id,
              'REPORTING_STATUS_CAPACITY_EXHAUSTED',
              'Reporting consumer status capacity is exhausted',
              undefined,
              'terminal'
            );
            continue;
          }
          const chainKey = chainKeys[index]!;
          const current = await client.query<JsonRow<ReportingLedgerConsumerStatementV1>>(
            `SELECT data FROM adcp_reporting_consumer_statuses
             WHERE account_id = $1 AND consumer_id = $2 AND chain_key = $3 AND is_current
             FOR UPDATE`,
            [input.account_id, input.consumerId, chainKey]
          );
          const leaf = current.rows[0]?.data;
          if ((leaf?.reporting_status_id ?? undefined) !== status.supersedes_reporting_status_id) {
            fail(status.reporting_status_id, 'IDEMPOTENCY_CONFLICT', 'Status must supersede the exact current leaf');
            continue;
          }
          if (leaf && compareReportingInstants(status.status_as_of, leaf.status_as_of) < 0) {
            fail(status.reporting_status_id, 'VALIDATION_ERROR', 'Status time cannot regress');
            continue;
          }
          if (leaf) {
            await client.query(
              `UPDATE adcp_reporting_consumer_statuses SET is_current = false
               WHERE consumer_status_id = $1 AND account_id = $2 AND consumer_id = $3`,
              [leaf.reporting_status_id, input.account_id, input.consumerId]
            );
          }
          const recorded = await client.query<QueryResultRow & { recorded_at: Date }>(
            `SELECT GREATEST(
               clock_timestamp(),
               COALESCE((
                 SELECT MAX(ledger_as_of) + INTERVAL '1 millisecond'
                 FROM adcp_reporting_checkpoints
                 WHERE account_id = $1
               ), '-infinity'::timestamptz)
             ) AS recorded_at`,
            [input.account_id]
          );
          const value: ReportingLedgerConsumerStatementV1 = {
            ...status,
            recorded_at: recorded.rows[0]!.recorded_at.toISOString(),
          };
          await client.query(
            `INSERT INTO adcp_reporting_consumer_statuses
             (consumer_status_id, account_id, consumer_id, chain_key, revision_id, obligation_id,
              supersedes_consumer_status_id, is_current, semantic_fingerprint, data, created_at, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8, $9::jsonb, $10, $10)`,
            [
              status.reporting_status_id,
              input.account_id,
              input.consumerId,
              chainKey,
              status.reporting_revision_id ?? null,
              status.reporting_obligation_id ?? null,
              status.supersedes_reporting_status_id ?? null,
              fingerprint,
              JSON.stringify(value),
              value.recorded_at,
            ]
          );
          // The new leaf may open a mismatch, and the leaf it superseded resolves.
          if (await this.issueEventsOn(client)) await settleIssueChainOn(client, value, chainKey);
          results.push({ inserted: true, value: clone(value) });
          storedResults.push({ kind: 'recorded', id: status.reporting_status_id });
          remainingStatements -= 1;
        }
        boundStoredConsumerStatusResults(storedResults, results);
        if (!batchCapacityExhausted) {
          await client.query(
            `INSERT INTO adcp_reporting_consumer_status_batches
           (account_id, consumer_id, idempotency_key, request_fingerprint, status_ids, results)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
            [
              input.account_id,
              input.consumerId,
              input.idempotencyKey,
              input.requestFingerprint,
              JSON.stringify(
                results.map(value => ('value' in value ? value.value.reporting_status_id : value.reporting_status_id))
              ),
              JSON.stringify(storedResults),
            ]
          );
        }
        return results;
      },
      { preBeginAdvisoryLock: accountLock(input.account_id) }
    );
  }

  async listConsumerStatuses(revisionId: string): Promise<ReportingLedgerConsumerStatusV1[]> {
    const result = await this.query<JsonRow<ReportingLedgerConsumerStatusV1>>(
      `SELECT data FROM adcp_reporting_consumer_statuses WHERE revision_id = $1
        AND consumer_id = '__legacy_unscoped_consumer__'
        ORDER BY recorded_at, consumer_status_id`,
      [revisionId]
    );
    return result.rows.map(row => clone(row.data));
  }

  async putIssue(value: ReportingLedgerIssueV1): Promise<void> {
    const lock = await this.accountLockForObligation(value.reporting_obligation_id);
    await this.transaction(
      async client => {
        const issue = await this.normalizeUnreadableMarkOn(client, value);
        const result = await client.query(
          `INSERT INTO adcp_reporting_issues (issue_id, obligation_id, data, observed_at, resolved_at)
       VALUES ($1, $2, $3::jsonb, $4, $5)
       -- opened_at is fixed at first emission; see recordIssue.
       ON CONFLICT (issue_id) DO UPDATE SET
         data = jsonb_set(EXCLUDED.data, '{openedAt}', COALESCE(adcp_reporting_issues.data -> 'openedAt', EXCLUDED.data -> 'openedAt')),
         observed_at = EXCLUDED.observed_at,
         resolved_at = EXCLUDED.resolved_at,
         changed_at = clock_timestamp()
       WHERE adcp_reporting_issues.obligation_id = EXCLUDED.obligation_id`,
          [
            issue.issueId,
            issue.reporting_obligation_id,
            JSON.stringify(issue),
            issue.observedAt,
            issue.resolvedAt ?? null,
          ]
        );
        if (result.rowCount !== 1) throw new Error('Reporting issue identity belongs to another obligation');
        await this.settleUnreadableMarkOn(client, issue);
      },
      { preBeginAdvisoryLock: lock }
    );
  }

  async resolveIssue(issueId: string, resolvedAt: string): Promise<void> {
    const lock = await this.accountLockForIssue(issueId);
    if (!lock) return;
    await this.transaction(
      async client => {
        const current = (
          await client.query<JsonRow<ReportingLedgerIssueV1>>(
            `SELECT data FROM adcp_reporting_issues WHERE issue_id = $1 FOR UPDATE`,
            [issueId]
          )
        ).rows[0]?.data;
        if (current?.code === 'REVISION_UNREADABLE') {
          // A seller mark's end dates a mismatch recurrence; see normalizeReportingUnreadableMarkWriteV1.
          if (current.resolvedAt !== undefined) return;
          const mark = normalizeReportingUnreadableMarkWriteV1(
            { ...current, resolvedAt },
            current,
            await databaseInstantOn(client)
          );
          await client.query(
            `UPDATE adcp_reporting_issues
                SET data = $2::jsonb, resolved_at = $3::text::timestamptz, observed_at = $4,
                    changed_at = clock_timestamp()
              WHERE issue_id = $1`,
            [issueId, JSON.stringify(mark), mark.resolvedAt, mark.observedAt]
          );
          await this.settleUnreadableMarkOn(client, mark);
          return;
        }
        await client.query(
          `UPDATE adcp_reporting_issues
          SET resolved_at = $2::text::timestamptz,
              data = data || jsonb_build_object('resolvedAt', $2::text),
              changed_at = clock_timestamp()
        WHERE issue_id = $1 AND resolved_at IS NULL`,
          [issueId, resolvedAt]
        );
      },
      { preBeginAdvisoryLock: lock }
    );
  }

  /**
   * A seller `REVISION_UNREADABLE` mark agrees with an `unreadable` consumer statement, so writing or
   * retiring one can resolve or reopen a consumer-mismatch occurrence (adcp-client#3653). Runs under the
   * account lock the write holds.
   */
  private async settleUnreadableMarkOn(client: ReportingLedgerTransactionV1, issue: ReportingLedgerIssueV1) {
    if (issue.code !== 'REVISION_UNREADABLE' || !(await this.issueEventsOn(client))) return;
    await settleIssueObligationOn(client, issue.reporting_obligation_id, await databaseInstantOn(client));
  }

  /**
   * Record a seller `REVISION_UNREADABLE` mark's start and end as ledger facts before writing it
   * (adcp-client#3653): see `normalizeReportingUnreadableMarkWriteV1`. Reads the stored row under the
   * write's account lock, so a retried write keeps the end already recorded.
   */
  private async normalizeUnreadableMarkOn(
    client: ReportingLedgerTransactionV1,
    issue: ReportingLedgerIssueV1
  ): Promise<ReportingLedgerIssueV1> {
    if (issue.code !== 'REVISION_UNREADABLE') return issue;
    const prior = (
      await client.query<JsonRow<ReportingLedgerIssueV1>>(
        `SELECT data FROM adcp_reporting_issues WHERE issue_id = $1 FOR UPDATE`,
        [issue.issueId]
      )
    ).rows[0]?.data;
    return normalizeReportingUnreadableMarkWriteV1(issue, prior, await databaseInstantOn(client));
  }

  async listIssues(obligationId: string): Promise<ReportingLedgerIssueV1[]> {
    const result = await this.query<JsonRow<ReportingLedgerIssueV1>>(
      `SELECT data FROM adcp_reporting_issues WHERE obligation_id = $1
        ORDER BY observed_at, issue_id`,
      [obligationId]
    );
    return result.rows.map(row => clone(row.data));
  }

  // -- issue events (adcp-client#3648) -----------------------------------------
  //
  // A transactional outbox of issue-lifecycle transitions for the seller's issue observer: see
  // `./issue-events` and `@adcp/sdk/reporting/ledger`'s `ReportingIssueEventStoreV1`.

  private async issueEventsOn(client: ReportingLedgerTransactionV1): Promise<boolean> {
    if (!this.issueEventsInstalled) this.issueEventsInstalled = await issueEventStorageOn(client);
    return this.issueEventsInstalled;
  }

  /** Whether migration `0012` installed the issue-event outbox. Install it with `npx adcp-reporting-storage migrate`. */
  async issueEventsReady(): Promise<boolean> {
    if (!this.issueEventsInstalled) this.issueEventsInstalled = await issueEventStorageOn(this.pool);
    return this.issueEventsInstalled;
  }

  async sweepIssueEscalations(input: {
    escalationSeconds: number;
    accountId?: string;
    limit?: number;
  }): Promise<number> {
    const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(input.escalationSeconds) || input.escalationSeconds < 0) {
      throw new RangeError('escalationSeconds must be a non-negative integer');
    }
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer');
    if (!(await this.issueEventsReady())) return 0;
    const candidates = await escalationCandidatesOn(this.pool, {
      escalationSeconds: input.escalationSeconds,
      ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
      limit,
    });
    let recorded = 0;
    for (const candidate of candidates) {
      // Each candidate in its own transaction under its account lock, like the writes that record events.
      recorded += await this.transaction(
        client => escalateObligationOn(client, candidate.obligationId, input.escalationSeconds),
        { preBeginAdvisoryLock: accountLock(candidate.accountId) }
      );
    }
    return recorded;
  }

  async claimIssueEvents(input: {
    leaseMilliseconds: number;
    limit: number;
    accountId?: string;
  }): Promise<ReportingIssueEventLeaseV1[]> {
    if (!Number.isSafeInteger(input.leaseMilliseconds) || input.leaseMilliseconds < 1) {
      throw new RangeError('leaseMilliseconds must be a positive integer');
    }
    if (!Number.isSafeInteger(input.limit) || input.limit < 1) throw new RangeError('limit must be a positive integer');
    if (!(await this.issueEventsReady())) return [];
    return this.transaction(client =>
      claimOn(client, {
        leaseMilliseconds: input.leaseMilliseconds,
        limit: input.limit,
        leaseToken: randomUUID(),
        ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
      })
    );
  }

  async completeIssueEvent(lease: ReportingIssueEventLeaseV1): Promise<boolean> {
    return completeOn(this.queryable(), lease);
  }

  async releaseIssueEvent(
    lease: ReportingIssueEventLeaseV1,
    input: { retryAfterMilliseconds: number }
  ): Promise<boolean> {
    return releaseOn(this.queryable(), lease, input.retryAfterMilliseconds);
  }

  async pruneIssueEvents(input: { olderThanMilliseconds: number; limit?: number }): Promise<number> {
    const limit = input.limit ?? 1_000;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer');
    if (!(await this.issueEventsReady())) return 0;
    return pruneOn(this.queryable(), { olderThanMilliseconds: input.olderThanMilliseconds, limit });
  }

  /** The pool, with database failures wrapped the way every other store read wraps them. */
  private queryable(): Pick<ReportingLedgerTransactionV1, 'query'> {
    return { query: (sql, params) => this.query(sql, params) };
  }

  /**
   * Resolves — and for pre-SDK-14 rows persists — the observed finality baseline
   * of the obligation's latest transition, so the lifecycle decision and this
   * store's compare-and-set read one committed value.
   */
  async resolveTransitionFinalityBaseline(obligationId: string): Promise<ReportingObservedFinalityV1> {
    const lock = await this.accountLockForObligation(obligationId);
    return this.transaction(client => resolveStoredFinalityBaseline(client, obligationId), {
      preBeginAdvisoryLock: lock,
    });
  }

  async appendTransition(transition: ReportingLedgerStatusTransitionV1): Promise<{ inserted: boolean }> {
    const lock = await this.accountLockForObligation(transition.reporting_obligation_id);
    return assertFinalityWriterFence(() => this.appendTransitionWithinLock(transition, lock));
  }

  private async appendTransitionWithinLock(
    transition: ReportingLedgerStatusTransitionV1,
    lock: string
  ): Promise<{ inserted: boolean }> {
    return this.transaction(
      async client => {
        if (this.notificationActivityPort) {
          await assertNoLegacyPendingTransitions(client, transition.reporting_obligation_id);
        }
        const previousFinality = await resolveStoredFinalityBaseline(client, transition.reporting_obligation_id);
        const latest = await client.query<QueryResultRow & { health: string }>(
          `SELECT data->>'health' AS health FROM adcp_reporting_transitions
            WHERE obligation_id = $1 ORDER BY transition_sequence DESC LIMIT 1`,
          [transition.reporting_obligation_id]
        );
        if (
          (latest.rows[0]?.health ?? 'waiting') !== transition.previousHealth ||
          (transition.previousFinality !== undefined && previousFinality !== transition.previousFinality)
        ) {
          return { inserted: false };
        }
        const storedTransition = this.notificationActivityPort
          ? { ...transition, notifiedAt: transition.occurredAt }
          : transition;
        const result = await client.query(
          `INSERT INTO adcp_reporting_transitions (transition_id, obligation_id, data, occurred_at)
           VALUES ($1, $2, $3::jsonb, $4)
           ON CONFLICT DO NOTHING RETURNING transition_id`,
          [
            transition.transitionId,
            transition.reporting_obligation_id,
            JSON.stringify(storedTransition),
            transition.occurredAt,
          ]
        );
        if (result.rowCount === 1 && this.notificationActivityPort) {
          const obligation = await client.query<JsonRow<ReportingLedgerObligationV1>>(
            'SELECT data FROM adcp_reporting_obligations WHERE obligation_id = $1',
            [transition.reporting_obligation_id]
          );
          if (!obligation.rows[0]) throw new Error('Reporting obligation is unavailable');
          await this.notificationActivityPort.recordTransition(
            { transition, obligation: obligation.rows[0].data },
            client
          );
        }
        return { inserted: result.rowCount === 1 };
      },
      { preBeginAdvisoryLock: lock }
    );
  }

  async applyLifecycleProjection(input: {
    reporting_obligation_id: string;
    expectedRevisionIds: string[];
    expectedPreviousHealth: ReportingHealthV1;
    expectedPreviousFinality?: ReportingObservedFinalityV1;
    expectedObligationState: ReportingLedgerObligationV1['state'];
    expectedAttemptCount: number;
    projectedIssues: ReportingLedgerIssueV1[];
    ledgerAsOf: string;
    transition?: ReportingLedgerStatusTransitionV1;
    expectedManagedStateVersion?: string;
    processedManagedStateVersion?: string;
    processedObligatedConsumerRosterVersion?: string;
    expectedObligatedConsumerRosterVersion?: string;
  }): Promise<{ applied: boolean; transitionInserted: boolean }> {
    const lock = await this.accountLockForObligation(input.reporting_obligation_id);
    return assertFinalityWriterFence(() => this.applyLifecycleProjectionWithinLock(input, lock));
  }

  private async applyLifecycleProjectionWithinLock(
    input: {
      reporting_obligation_id: string;
      expectedRevisionIds: string[];
      expectedPreviousHealth: ReportingHealthV1;
      expectedPreviousFinality?: ReportingObservedFinalityV1;
      expectedObligationState: ReportingLedgerObligationV1['state'];
      expectedAttemptCount: number;
      projectedIssues: ReportingLedgerIssueV1[];
      ledgerAsOf: string;
      transition?: ReportingLedgerStatusTransitionV1;
      expectedManagedStateVersion?: string;
      processedManagedStateVersion?: string;
      processedObligatedConsumerRosterVersion?: string;
      expectedObligatedConsumerRosterVersion?: string;
    },
    lock: string
  ): Promise<{ applied: boolean; transitionInserted: boolean }> {
    return this.transaction(
      async client => {
        const obligations = await client.query<JsonRow<ReportingLedgerObligationV1>>(
          `SELECT data FROM adcp_reporting_obligations WHERE obligation_id = $1 FOR UPDATE`,
          [input.reporting_obligation_id]
        );
        if (this.notificationActivityPort) {
          await assertNoLegacyPendingTransitions(client, input.reporting_obligation_id);
        }
        const previousFinality = await resolveStoredFinalityBaseline(client, input.reporting_obligation_id);
        const revisions = await client.query<QueryResultRow & { revision_id: string }>(
          `SELECT revision_id FROM adcp_reporting_revisions
            WHERE obligation_id = $1 ORDER BY revision_number, revision_id`,
          [input.reporting_obligation_id]
        );
        const latest = await client.query<QueryResultRow & { health: string }>(
          `SELECT data->>'health' AS health FROM adcp_reporting_transitions
            WHERE obligation_id = $1 ORDER BY transition_sequence DESC LIMIT 1`,
          [input.reporting_obligation_id]
        );
        const revisionIds = revisions.rows.map(value => value.revision_id);
        const previousHealth = latest.rows[0]?.health ?? 'waiting';
        const obligation = obligations.rows[0]?.data;
        if (
          !obligation ||
          obligation.state !== input.expectedObligationState ||
          obligation.attemptCount !== input.expectedAttemptCount ||
          canonicalJsonV1(revisionIds) !== canonicalJsonV1(input.expectedRevisionIds) ||
          previousHealth !== input.expectedPreviousHealth ||
          (input.expectedPreviousFinality !== undefined && previousFinality !== input.expectedPreviousFinality)
        ) {
          return { applied: false, transitionInserted: false };
        }
        // Extend the CAS over managed state. The projection reads managed rows
        // in a separate transaction, so without this a revocation, receipt,
        // adjustment or settled materialization landing in between would be
        // overwritten by a health computed before it existed — most visibly as
        // a `complete` persisted and webhooked over a receipt that had just
        // arrived. The caller retries on a false return.
        if (
          input.expectedManagedStateVersion !== undefined &&
          (await this.readManagedStateVersion(client, input.reporting_obligation_id)) !==
            input.expectedManagedStateVersion
        ) {
          return { applied: false, transitionInserted: false };
        }
        // The roster is external, so the caller re-reads it immediately
        // before this apply and publishes what it saw. That leaves a window:
        // a refresh publishing a newer version between the re-read and this
        // commit was then overwritten below with the version this projection
        // used, and because the due query compares the current version with
        // the processed one, the change had nothing left to re-arm from and
        // was lost. Locking the row here closes the window; refusing on a
        // difference keeps a projection taken against a superseded roster
        // from being persisted at all. The caller retries.
        if (input.expectedObligatedConsumerRosterVersion !== undefined) {
          const state = await client.query<QueryResultRow & { current_roster_version: string | null }>(
            `SELECT current_roster_version FROM adcp_reporting_lifecycle_state
              WHERE obligation_id = $1 FOR UPDATE`,
            [input.reporting_obligation_id]
          );
          const observed = state.rows[0]?.current_roster_version;
          if (observed !== undefined && observed !== input.expectedObligatedConsumerRosterVersion) {
            return { applied: false, transitionInserted: false };
          }
        }
        let transitionInserted = false;
        if (input.transition) {
          const storedTransition = this.notificationActivityPort
            ? { ...input.transition, notifiedAt: input.ledgerAsOf }
            : input.transition;
          const inserted = await client.query(
            `INSERT INTO adcp_reporting_transitions (transition_id, obligation_id, data, occurred_at)
             VALUES ($1, $2, $3::jsonb, $4)
             ON CONFLICT DO NOTHING RETURNING transition_id`,
            [
              input.transition.transitionId,
              input.reporting_obligation_id,
              JSON.stringify(storedTransition),
              input.transition.occurredAt,
            ]
          );
          if (inserted.rowCount !== 1) return { applied: false, transitionInserted: false };
          transitionInserted = true;
          if (this.notificationActivityPort) {
            await this.notificationActivityPort.recordTransition({ transition: input.transition, obligation }, client);
          }
        }
        // Record the watermark inside the same fenced transaction as the
        // projection it describes, so it can only advance for state that was
        // actually applied.
        {
          await client.query(
            `INSERT INTO adcp_reporting_lifecycle_state
               (obligation_id, processed_state_version, processed_roster_version,
                current_roster_version, processed_at)
             VALUES ($1, $2, $3, $3, LEAST($4::timestamptz, clock_timestamp()))
             ON CONFLICT (obligation_id) DO UPDATE SET
               processed_state_version = EXCLUDED.processed_state_version,
               processed_roster_version = EXCLUDED.processed_roster_version,
               -- Reconciling also observes the roster, so the current version
               -- moves with the processed one. A later external change
               -- publishes a different current version and re-arms; without
               -- this the two never matched and the obligation stayed due.
               -- Never over a version this reconcile did not observe: if the
               -- row was created or advanced after the check above, that
               -- newer observation is what has to survive, or its re-arm is
               -- silently dropped.
               current_roster_version = CASE
                 WHEN $5::text IS NOT NULL
                  AND adcp_reporting_lifecycle_state.current_roster_version IS DISTINCT FROM $5::text
                 THEN adcp_reporting_lifecycle_state.current_roster_version
                 ELSE EXCLUDED.processed_roster_version END,
               processed_at = EXCLUDED.processed_at,
               failure_count = 0,
               next_attempt_at = NULL`,
            [
              input.reporting_obligation_id,
              input.processedManagedStateVersion ?? null,
              // Empty string, not null: null means "never reconciled", which
              // is a due condition. A deployment with no roster source would
              // otherwise stay due forever.
              input.processedObligatedConsumerRosterVersion ?? '',
              // The cutoff the projection actually read at, never the commit
              // instant. Watermarking at commit time swallowed everything
              // that landed between the two: excluded from the projection,
              // and then behind the watermark forever, so it never became
              // due again. It is clamped to this database's clock in SQL
              // below, because a cutoff ahead of the ledger buries
              // database-timestamped work the same way for the opposite
              // reason.
              input.ledgerAsOf,
              input.expectedObligatedConsumerRosterVersion ?? null,
            ]
          );
        }
        const projectedIds = input.projectedIssues.map(issue => issue.issueId);
        for (const issue of input.projectedIssues) {
          await client.query(
            `INSERT INTO adcp_reporting_issues (issue_id, obligation_id, data, observed_at, resolved_at)
             VALUES ($1, $2, $3::jsonb, $4, NULL)
             -- opened_at is fixed at first emission; see recordIssue. A reopened
             -- issue keeps the anchor because it is the same issue_id.
             ON CONFLICT (issue_id) DO UPDATE SET
               data = jsonb_set(EXCLUDED.data, '{openedAt}', COALESCE(adcp_reporting_issues.data -> 'openedAt', EXCLUDED.data -> 'openedAt')),
               observed_at = EXCLUDED.observed_at,
               resolved_at = NULL, changed_at = clock_timestamp()
             WHERE adcp_reporting_issues.obligation_id = EXCLUDED.obligation_id`,
            [issue.issueId, input.reporting_obligation_id, JSON.stringify(issue), issue.observedAt]
          );
        }
        await client.query(
          `UPDATE adcp_reporting_issues
              SET resolved_at = $2::timestamptz,
                  data = data || jsonb_build_object('resolvedAt', $2::text),
                  changed_at = clock_timestamp()
            WHERE obligation_id = $1 AND resolved_at IS NULL
              -- Every code this projection can emit, not only the Core two.
              -- A managed DELIVERY_FAILED persisted by an earlier reconcile
              -- was never cleared, so after a successful redelivery the
              -- status kept publishing a stale delivery failure for as long
              -- as Core stayed degraded for some unrelated reason.
              AND data->>'code' IN (
                'REPORT_OVERDUE', 'REPORTING_COVERAGE_INCOMPLETE',
                'DELIVERY_FAILED', 'RESOURCE_EXPIRED',
                'RECEIPT_REQUIRED', 'RECEIPT_REJECTED',
                'ADJUSTMENT_RECEIPT_REQUIRED', 'ADJUSTMENT_RECEIPT_REJECTED'
              )
              AND NOT (issue_id = ANY($3::text[]))`,
          [input.reporting_obligation_id, input.ledgerAsOf, projectedIds]
        );
        return { applied: true, transitionInserted };
      },
      { preBeginAdvisoryLock: lock }
    );
  }

  async markTransitionNotified(transitionId: string, notifiedAt: string): Promise<void> {
    const lock = await this.accountLockForTransition(transitionId);
    if (!lock) return;
    await this.transaction(
      async client => {
        // Also commit the `none` baseline when the row predates SDK 14: the
        // writer fence rejects any new row version without a recorded finality,
        // and `none` is the same value the baseline resolver would commit.
        await client.query(
          `UPDATE adcp_reporting_transitions
          SET data = data || jsonb_build_object('notifiedAt', $2::text)
              || CASE WHEN data ? 'finality' THEN '{}'::jsonb ELSE jsonb_build_object('finality', 'none') END
        WHERE transition_id = $1 AND NOT (data ? 'notifiedAt')`,
          [transitionId, notifiedAt]
        );
      },
      { preBeginAdvisoryLock: lock }
    );
  }

  async listTransitions(obligationId: string): Promise<ReportingLedgerStatusTransitionV1[]> {
    const result = await this.query<JsonRow<ReportingLedgerStatusTransitionV1>>(
      `SELECT data FROM adcp_reporting_transitions WHERE obligation_id = $1
        ORDER BY transition_sequence`,
      [obligationId]
    );
    return result.rows.map(row => clone(row.data));
  }

  async listPendingTransitions(
    input: { account_id?: string; limit?: number } = {}
  ): Promise<ReportingLedgerStatusTransitionV1[]> {
    const limit = input.limit ?? 100;
    positiveInteger(limit, 'limit');
    if (limit > 1_000) throw new RangeError('limit must not exceed 1000');
    const result = await this.query<JsonRow<ReportingLedgerStatusTransitionV1>>(
      `SELECT transition.data FROM adcp_reporting_transitions transition
         JOIN adcp_reporting_obligations obligation ON obligation.obligation_id = transition.obligation_id
        WHERE NOT (transition.data ? 'notifiedAt')
          AND ($1::text IS NULL OR obligation.account_id = $1)
        ORDER BY transition.recorded_at, transition.transition_id
        LIMIT $2`,
      [input.account_id ?? null, limit]
    );
    return result.rows.map(row => clone(row.data));
  }

  async createSnapshot(
    query: ReportingLedgerSnapshotQueryV1,
    options?: { signal?: AbortSignal }
  ): Promise<ReportingLedgerSnapshotV1> {
    return snapshotWork.run(() => this.buildSnapshot(query), options?.signal);
  }

  private async buildSnapshot(query: ReportingLedgerSnapshotQueryV1): Promise<ReportingLedgerSnapshotV1> {
    // Period checkpoints must start after every writer that could have recorded
    // evidence at or before their cutoff. The short barrier establishes that
    // cutoff; projection then runs without holding the publication lock.
    const checkpointCutoff =
      query.view === 'periods'
        ? await this.transaction(
            async client => {
              const clock = await client.query<QueryResultRow & { ledger_as_of: string }>(
                `SELECT ${rfc3339Microseconds('statement_timestamp()')} AS ledger_as_of`
              );
              return clock.rows[0]!.ledger_as_of;
            },
            { preBeginAdvisoryLock: accountLock(query.account_id) }
          )
        : undefined;
    const { snapshot, values, retainedBytes } = await this.transaction(
      async client => {
        const clock = checkpointCutoff
          ? undefined
          : await client.query<QueryResultRow & { ledger_as_of: string }>(
              `SELECT ${rfc3339Microseconds('statement_timestamp()')} AS ledger_as_of`
            );
        const ledgerAsOf = checkpointCutoff ?? clock!.rows[0]!.ledger_as_of;
        const changesAfter = query.changes_after
          ? await this.resolveChangesCheckpoint(client, query, query.changes_after)
          : undefined;
        const managedInstalled = this.managedDelivery && (await this.managedTablesInstalled(client));
        const values = new SharedJsonValues();
        const readBudget: SnapshotReadBudget = { bytes: 0, values };
        const configurations = await this.listSnapshotConfigurations(client, query, ledgerAsOf);
        if (configurations.length > MAX_SNAPSHOT_ITEMS) {
          throw new ReportingLedgerCapacityError('Reporting ledger snapshot exceeds the configuration limit');
        }
        let obligations = await this.listSnapshotObligations(client, query, ledgerAsOf, readBudget, changesAfter);
        if (managedInstalled && changesAfter) {
          const managedChangedIds = await this.listManagedChangedObligationIds(client, query, ledgerAsOf, changesAfter);
          if (managedChangedIds.size) {
            const fullScope = await this.listSnapshotObligations(
              client,
              { ...query, changes_after: undefined, health: undefined },
              ledgerAsOf,
              { bytes: 0, values: new SharedJsonValues() }
            );
            const byId = new Map(obligations.map(value => [value.reporting_obligation_id, value]));
            for (const obligation of fullScope) {
              if (managedChangedIds.has(obligation.reporting_obligation_id)) {
                byId.set(obligation.reporting_obligation_id, obligation);
              }
            }
            obligations = [...byId.values()].sort(
              (left, right) =>
                left.period.start.localeCompare(right.period.start) ||
                left.reporting_obligation_id.localeCompare(right.reporting_obligation_id)
            );
          }
        }
        const frozenCalendarProofRequired = configurations.some(configuration => {
          // Owed-set generations never resolve a period grid.
          if (isReportingLedgerOwedSetV1(configuration)) return false;
          try {
            reportingPeriodSchedule(configuration);
            return false;
          } catch (error) {
            if (isFrozenCalendarRulesMismatch(error)) return true;
            throw error;
          }
        });
        const coverageObligations =
          changesAfter || frozenCalendarProofRequired
            ? await this.listSnapshotObligations(
                client,
                {
                  ...query,
                  changes_after: undefined,
                  health: undefined,
                  finality: undefined,
                  ...(frozenCalendarProofRequired
                    ? {
                        // The current host cannot derive the predecessor's edge
                        // ordinals. Fetch its full closed range so coverage can
                        // prove the handoff exclusively from frozen obligations.
                        period: {
                          start: configurations
                            .filter(configuration => !isReportingLedgerOwedSetV1(configuration))
                            .map(configuration => configuration.historyStart ?? configuration.installedAt)
                            .sort(compareReportingInstants)[0],
                          end: ledgerAsOf,
                        },
                      }
                    : {}),
                },
                ledgerAsOf,
                { bytes: 0, values: new SharedJsonValues() }
              )
            : obligations;
        const ledgerCoverage = evaluateReportingLedgerCoverageV1(
          query,
          configurations,
          coverageObligations.map(value => ({
            configurationId: value.configurationId,
            periodOrdinal: value.periodOrdinal,
            period: { start: value.period.start, end: value.period.end },
          })),
          ledgerAsOf
        );
        let consumerStatuses = query.consumer_id
          ? await this.listSnapshotConsumerStatuses(client, query, ledgerAsOf, changesAfter, readBudget)
          : [];
        const consumerStatusProjection =
          query.consumer_id && changesAfter
            ? await this.listSnapshotConsumerStatuses(client, query, ledgerAsOf, undefined, readBudget)
            : consumerStatuses;
        const supersededConsumerStatusIds = new Set(
          consumerStatusProjection
            .map(value => value.supersedes_reporting_status_id)
            .filter((value): value is string => Boolean(value))
        );
        const exposesMissingObligationStatus =
          query.view === 'periods' &&
          consumerStatusProjection.some(
            value =>
              value.consumer_status === 'obligation_missing' &&
              !supersededConsumerStatusIds.has(value.reporting_status_id)
          );
        if (query.view !== 'revision' && !ledgerCoverage.complete && !exposesMissingObligationStatus) {
          throw new ReportingLedgerContinuityError('Reporting ledger is missing an elapsed obligation');
        }
        const obligationIds = obligations.map(value => value.reporting_obligation_id);
        let revisions = await this.listSnapshotRevisions(client, obligationIds, query, ledgerAsOf, readBudget);
        let adjustments = await this.listSnapshotAdjustments(client, obligationIds, ledgerAsOf, readBudget);
        let issues = await this.listSnapshotIssues(client, obligationIds, readBudget);
        const managedBindings = managedInstalled
          ? await this.listSnapshotManagedBindings(
              client,
              configurations.map(value => value.configurationId)
            )
          : [];
        let materializations = managedInstalled
          ? await this.listSnapshotMaterializations(client, obligationIds, ledgerAsOf, changesAfter)
          : [];
        let receipts =
          managedInstalled && query.consumer_id
            ? await this.listSnapshotReceipts(client, query, obligationIds, ledgerAsOf, changesAfter, 'revision')
            : [];
        let adjustmentReceipts =
          managedInstalled && query.consumer_id
            ? await this.listSnapshotReceipts(client, query, obligationIds, ledgerAsOf, changesAfter, 'adjustment')
            : [];
        // Terminal acceptances whose bodies have aged out. The projection
        // needs them or a settled subject reopens the moment retention bites.
        const acceptedTombstones = managedInstalled
          ? await this.listTombstonedAcceptedSubjects(client, query, obligationIds, false, ledgerAsOf)
          : { subjects: [], complete: true };
        if (!acceptedTombstones.complete) {
          throw new ReportingLedgerCapacityError('Reporting ledger snapshot exceeds the accepted subject limit');
        }
        const tombstonedAcceptedSubjects = acceptedTombstones.subjects;
        // Conclusions survive their evidence: a pruned successful
        // materialization must still read as delivered, or the filtered
        // health path recomputes a settled revision as never delivered.
        const tombstonedDeliveredRevisionIds = managedInstalled
          ? (
              await client.query<QueryResultRow & { revision_id: string }>(
                `SELECT revision_id FROM adcp_reporting_materialization_tombstones
                  WHERE obligation_id = ANY($1::text[]) AND reached_success
                    AND COALESCE(reached_success_at, pruned_at) <= $3::timestamptz LIMIT $2`,
                [obligationIds, MAX_SNAPSHOT_ITEMS + 1, ledgerAsOf]
              )
            ).rows.map(row => row.revision_id)
          : [];
        const materializationProjection = managedInstalled
          ? await this.listSnapshotMaterializationProjection(client, obligationIds, ledgerAsOf)
          : [];
        const materializationHistoryProjection =
          managedInstalled && changesAfter
            ? await this.listSnapshotMaterializations(client, obligationIds, ledgerAsOf)
            : materializations;
        const receiptProjection =
          managedInstalled && query.consumer_id && changesAfter
            ? await this.listSnapshotReceipts(client, query, obligationIds, ledgerAsOf, undefined, 'revision')
            : receipts;
        const adjustmentReceiptProjection =
          managedInstalled && query.consumer_id && changesAfter
            ? await this.listSnapshotReceipts(client, query, obligationIds, ledgerAsOf, undefined, 'adjustment')
            : adjustmentReceipts;
        if (
          materializationProjection.length > MAX_SNAPSHOT_ITEMS ||
          materializationHistoryProjection.length > MAX_SNAPSHOT_ITEMS ||
          receiptProjection.length > MAX_SNAPSHOT_ITEMS ||
          adjustmentReceiptProjection.length > MAX_SNAPSHOT_ITEMS
        ) {
          throw new ReportingLedgerCapacityError('Reporting ledger snapshot exceeds the managed projection limit');
        }
        if (
          managedBindings.length > MAX_SNAPSHOT_ITEMS ||
          tombstonedDeliveredRevisionIds.length > MAX_SNAPSHOT_ITEMS ||
          materializations.length > MAX_SNAPSHOT_ITEMS ||
          receipts.length > MAX_SNAPSHOT_ITEMS ||
          adjustmentReceipts.length > MAX_SNAPSHOT_ITEMS
        ) {
          throw new ReportingLedgerCapacityError('Reporting ledger snapshot exceeds the managed item limit');
        }
        // Filter the same composite health that the handler emits so cursor
        // counts and pages remain truthful for both Core and Managed stores.
        if (query.view === 'periods' && query.health) {
          const scopedObligations = obligations;
          const accepted = new Set(
            scopedObligations
              .filter(value => {
                const obligationRevisions = revisions.filter(
                  item => item.reporting_obligation_id === value.reporting_obligation_id
                );
                const coreProjection = projectReportingObligationHealthV1(
                  value,
                  obligationRevisions,
                  ledgerAsOf,
                  reportingLedgerScopeClosed(query, ledgerAsOf, reportingLedgerCoverageClosedV1(ledgerCoverage))
                );
                const sellerHealth = projectReportingUnreadableRevisionHealthV1(
                  value,
                  obligationRevisions,
                  issues,
                  coreProjection.health
                );
                const statuses = consumerStatusProjection.filter(status => statusMatchesObligation(status, value));
                const leaf = currentConsumerStatus(statuses);
                // Must use the same projection the handler emits, not a second
                // copy of the rule. rc.3 made a stale-`received` mismatch
                // `delayed` inside its grace window, so hardcoding
                // `action_required` here made such an obligation unreachable
                // under every health filter: excluded from the snapshot when
                // the caller asks for `delayed`, and dropped by the handler's
                // own filter when the caller asks for `action_required`.
                const mismatch = projectReportingConsumerStatusMismatchV1(
                  value,
                  leaf,
                  obligationRevisions,
                  sellerHealth,
                  ledgerAsOf,
                  this.consumerMismatchEscalation,
                  issues
                );
                const baseProjection = { ...coreProjection, health: sellerHealth };
                const managed = projectManagedDelivery({
                  obligation: value,
                  binding: managedBindings.find(binding => binding.configurationId === value.configurationId),
                  revisions: obligationRevisions,
                  adjustments: adjustments.filter(
                    item => item.reporting_obligation_id === value.reporting_obligation_id
                  ),
                  materializations: materializationProjection.filter(
                    item => item.reporting_obligation_id === value.reporting_obligation_id
                  ),
                  materializationHistory: materializationHistoryProjection.filter(
                    item => item.reporting_obligation_id === value.reporting_obligation_id
                  ),
                  receipts: receiptProjection,
                  adjustmentReceipts: adjustmentReceiptProjection,
                  base: baseProjection,
                  ledgerAsOf,
                  tombstonedAcceptedSubjects,
                  tombstonedDeliveredRevisionIds,
                });
                const health = mismatch
                  ? moreSevereReportingHealthV1(managed?.projection.health ?? sellerHealth, mismatch.health)
                  : (managed?.projection.health ?? sellerHealth);
                return query.health!.includes(health);
              })
              .map(value => value.reporting_obligation_id)
          );
          const obligationsByConsumerStatusChain = new Map(
            scopedObligations.map(value => [consumerStatusChainKeyForObligation(value), value])
          );
          const projectedStatusesByChain = new Map<string, ReportingLedgerConsumerStatementV1[]>();
          for (const status of consumerStatusProjection) {
            const key = reportingConsumerStatusChainKeyV1(status);
            const statuses = projectedStatusesByChain.get(key) ?? [];
            statuses.push(status);
            projectedStatusesByChain.set(key, statuses);
          }
          obligations = obligations.filter(value => accepted.has(value.reporting_obligation_id));
          revisions = revisions.filter(value => accepted.has(value.reporting_obligation_id));
          adjustments = adjustments.filter(value => accepted.has(value.reporting_obligation_id));
          materializations = materializations.filter(value => accepted.has(value.reporting_obligation_id));
          const acceptedRevisionIds = new Set(revisions.map(value => value.reporting_revision_id));
          const acceptedAdjustmentIds = new Set(adjustments.map(value => value.reporting_adjustment_id));
          receipts = receipts.filter(value => acceptedRevisionIds.has(value.reporting_revision_id));
          adjustmentReceipts = adjustmentReceipts.filter(value =>
            acceptedAdjustmentIds.has(value.reporting_adjustment_id)
          );
          consumerStatuses = consumerStatuses.filter(value => {
            const key = reportingConsumerStatusChainKeyV1(value);
            const matchingObligation = obligationsByConsumerStatusChain.get(key);
            if (matchingObligation) return accepted.has(matchingObligation.reporting_obligation_id);
            const leaf = currentConsumerStatus(projectedStatusesByChain.get(key) ?? []);
            return query.health!.includes('action_required') && leaf?.consumer_status === 'obligation_missing';
          });
          issues = issues.filter(value => accepted.has(value.reporting_obligation_id));
        }
        const changesCheckpoint = randomUUID();
        const assembled: ReportingLedgerSnapshotV1 = {
          snapshotId: randomUUID(),
          ledgerAsOf,
          changesCheckpoint,
          queryFingerprint: digest(query),
          query,
          configurations,
          coverageOrdinals: coverageObligations.map(value => ({
            configurationId: value.configurationId,
            periodOrdinal: value.periodOrdinal,
            period: { start: value.period.start, end: value.period.end },
          })),
          obligations,
          revisions,
          adjustments,
          ...(managedInstalled
            ? {
                tombstonedAcceptedSubjects,
                tombstonedDeliveredRevisionIds,
                managedBindings,
                materializations,
                materializationHistoryProjection,
                materializationProjection,
                receipts,
                receiptProjection,
                adjustmentReceipts,
                adjustmentReceiptProjection,
              }
            : {}),
          consumerStatuses,
          consumerStatusProjection,
          issues,
        };
        const snapshot = values.share(assembled);
        if (values.jsonBytes(snapshot) > MAX_EXPANDED_SNAPSHOT_BYTES) {
          throw snapshotTooLarge('Reporting ledger snapshot exceeds the expanded byte limit');
        }
        const retainedBytes = values.retainedBytes;
        values.releaseLookups();
        return { snapshot, values, retainedBytes };
      },
      { isolation: 'REPEATABLE READ', readOnly: true }
    );
    if (query.view === 'summary') return mutableView(snapshot);
    const document = await encodeReportingLedgerSnapshot(snapshot, values);
    if (document.bytes > MAX_ACTIVE_SNAPSHOT_BYTES_PER_ACCOUNT) {
      throw snapshotTooLarge('Reporting ledger snapshot exceeds the stored byte limit');
    }
    await this.transaction(
      async client => {
        await client.query(
          'DELETE FROM adcp_reporting_snapshots WHERE account_id = $1 AND expires_at <= clock_timestamp()',
          [query.account_id]
        );
        if (query.view === 'periods') {
          await client.query(
            'DELETE FROM adcp_reporting_checkpoints WHERE account_id = $1 AND expires_at <= clock_timestamp()',
            [query.account_id]
          );
        }
        const active = await client.query<QueryResultRow & { count: string; bytes: string }>(
          `SELECT COUNT(*)::text AS count, COALESCE(SUM(byte_count), 0)::text AS bytes
             FROM adcp_reporting_snapshots WHERE account_id = $1`,
          [query.account_id]
        );
        if (Number(active.rows[0]?.count ?? 0) >= MAX_ACTIVE_SNAPSHOTS_PER_ACCOUNT) {
          throw new ReportingLedgerCapacityError('Reporting ledger snapshot capacity is exhausted');
        }
        const activeSnapshotBytes = Number(active.rows[0]?.bytes ?? 0);
        if (activeSnapshotBytes + document.bytes > MAX_ACTIVE_SNAPSHOT_BYTES_PER_ACCOUNT) {
          throw new ReportingLedgerCapacityError('Reporting ledger snapshot byte capacity is exhausted');
        }
        await client.query(
          `INSERT INTO adcp_reporting_snapshots
           (snapshot_id, account_id, query_fingerprint, data, byte_count, created_at, expires_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6,
                 $6::timestamptz + ($7::bigint * INTERVAL '1 millisecond'))`,
          [
            snapshot.snapshotId,
            query.account_id,
            snapshot.queryFingerprint,
            document.root,
            document.bytes,
            snapshot.ledgerAsOf,
            SNAPSHOT_RETENTION_MS,
          ]
        );
        for (const [ordinal, shard] of document.shards.entries()) {
          await client.query(
            `INSERT INTO adcp_reporting_snapshot_shards (snapshot_id, ordinal, data, byte_count)
             VALUES ($1, $2, $3::jsonb, $4)`,
            [snapshot.snapshotId, ordinal, shard.data, shard.bytes]
          );
        }
        if (query.view === 'periods') {
          await client.query(
            `INSERT INTO adcp_reporting_checkpoints
           (checkpoint_id, account_id, scope_fingerprint, ledger_as_of, expires_at)
         VALUES ($1, $2, $3, $4,
                 $4::timestamptz + ($5::bigint * INTERVAL '1 millisecond'))`,
            [
              snapshot.changesCheckpoint,
              query.account_id,
              checkpointScopeFingerprint(query),
              snapshot.ledgerAsOf,
              CHECKPOINT_RETENTION_MS,
            ]
          );
        }
      },
      { preBeginAdvisoryLock: `adcp-reporting-snapshot:${query.account_id}` }
    );
    snapshotPages.hold(snapshotPageKey(this.pool, query.account_id, snapshot.snapshotId), { snapshot, retainedBytes });
    return mutableView(snapshot);
  }

  async readSnapshotPage(
    snapshotId: string,
    account_id: string,
    cursor: string | undefined,
    limit: number,
    options?: { signal?: AbortSignal }
  ): Promise<ReportingLedgerPageV1> {
    positiveInteger(limit, 'limit');
    if (limit > 500) throw new RangeError('limit must not exceed 500');
    if (!UUID_PATTERN.test(snapshotId)) throw new ReportingLedgerSnapshotUnavailableError();
    const key = snapshotPageKey(this.pool, account_id, snapshotId);
    const retained = await this.query(
      `SELECT 1 FROM adcp_reporting_snapshots
        WHERE snapshot_id = $1 AND account_id = $2 AND expires_at > clock_timestamp()`,
      [snapshotId, account_id]
    );
    if (!retained.rows.length) {
      snapshotPages.drop(key);
      throw new ReportingLedgerSnapshotUnavailableError();
    }
    const snapshot = await snapshotPages.load(
      key,
      abandoned => snapshotWork.run(() => this.loadSnapshot(snapshotId, account_id), abandoned),
      options?.signal
    );
    const offset = cursor ? decodeCursor(cursor, snapshot) : 0;
    const items = snapshotItems(snapshot);
    const selected = items.slice(offset, offset + limit);
    const obligations = selected
      .filter((value): value is Extract<(typeof items)[number], { kind: 'obligation' }> => value.kind === 'obligation')
      .map(value => value.value);
    const revisions = selected
      .filter((value): value is Extract<(typeof items)[number], { kind: 'revision' }> => value.kind === 'revision')
      .map(value => value.value);
    const adjustments = selected
      .filter((value): value is Extract<(typeof items)[number], { kind: 'adjustment' }> => value.kind === 'adjustment')
      .map(value => value.value);
    const consumerStatuses = selected
      .filter(
        (value): value is Extract<(typeof items)[number], { kind: 'consumer_status' }> =>
          value.kind === 'consumer_status'
      )
      .map(value => value.value);
    const materializations = selected
      .filter(
        (value): value is Extract<(typeof items)[number], { kind: 'materialization' }> =>
          value.kind === 'materialization'
      )
      .map(value => value.value);
    const receipts = selected
      .filter((value): value is Extract<(typeof items)[number], { kind: 'receipt' }> => value.kind === 'receipt')
      .map(value => value.value);
    const adjustmentReceipts = selected
      .filter(
        (value): value is Extract<(typeof items)[number], { kind: 'adjustment_receipt' }> =>
          value.kind === 'adjustment_receipt'
      )
      .map(value => value.value);
    const nextOffset = offset + selected.length;
    const hasMore = nextOffset < items.length;
    return {
      snapshot: mutableView(snapshot),
      obligations,
      revisions,
      adjustments,
      materializations,
      receipts,
      adjustmentReceipts,
      consumerStatuses,
      totalCount: items.length,
      offset,
      limit,
      hasMore,
      ...(hasMore ? { nextCursor: encodeCursor(snapshot, nextOffset) } : {}),
    };
  }

  private async loadSnapshot(snapshotId: string, account_id: string): Promise<HeldSnapshot> {
    const values = new SharedJsonValues();
    const snapshot = await this.transaction(
      async client => {
        const root = await client.query<JsonRow<unknown>>(
          `SELECT CASE WHEN octet_length(data::text) <= $3 THEN data END AS data FROM adcp_reporting_snapshots
            WHERE snapshot_id = $1 AND account_id = $2 AND expires_at > clock_timestamp()`,
          [snapshotId, account_id, MAX_STORED_ROW_TEXT_BYTES]
        );
        const stored = root.rows[0]?.data;
        if (isRecord(stored) && stored.storageFormat === SHARDED_SNAPSHOT_FORMAT) {
          return this.loadShardedSnapshot(
            client,
            snapshotId,
            stored as unknown as ShardedReportingLedgerSnapshotV1,
            values
          );
        }
        const row = await decodeStoredDocument(stored, {
          rowBytes: MAX_SNAPSHOT_BYTES,
          expandedBytes: MAX_SINGLE_ROW_EXPANDED_BYTES,
          values: MAX_SNAPSHOT_JSON_VALUES,
        });
        return expandReportingLedgerSnapshot(
          row.content as StoredReportingLedgerSnapshotV1,
          MAX_SNAPSHOT_JSON_VALUES - row.values
        );
      },
      { isolation: 'REPEATABLE READ', readOnly: true }
    );
    if (!isReadableSnapshot(snapshot, snapshotId)) throw new ReportingLedgerSnapshotUnavailableError();
    return { snapshot: values.share(snapshot), retainedBytes: values.retainedBytes };
  }

  private async loadShardedSnapshot(
    client: ReportingPgClient,
    snapshotId: string,
    root: ShardedReportingLedgerSnapshotV1,
    values: SharedJsonValues
  ): Promise<ReportingLedgerSnapshotV1> {
    const rootJson = Buffer.from(JSON.stringify(root), 'utf8');
    if (rootJson.byteLength > MAX_SNAPSHOT_BYTES) throw new ReportingLedgerSnapshotUnavailableError();
    const assembly = shardedSnapshotAssembly(root);
    let remainingBytes = MAX_EXPANDED_SNAPSHOT_BYTES - rootJson.byteLength;
    let remainingValues = MAX_SNAPSHOT_JSON_VALUES - 1 - countJsonValueMarkers(rootJson);
    let ordinal = 0;
    while (true) {
      const next = await client.query<JsonRow<unknown> & { ordinal: number }>(
        `SELECT ordinal, CASE WHEN octet_length(data::text) <= $3 THEN data END AS data
           FROM adcp_reporting_snapshot_shards
          WHERE snapshot_id = $1 AND ordinal >= $2 ORDER BY ordinal LIMIT 1`,
        [snapshotId, ordinal, MAX_STORED_ROW_TEXT_BYTES]
      );
      const row = next.rows[0];
      if (!row) break;
      if (row.ordinal !== ordinal || ordinal >= root.shardCount) {
        throw new ReportingLedgerSnapshotUnavailableError();
      }
      const shard = await decodeStoredDocument(row.data, {
        rowBytes: MAX_SNAPSHOT_BYTES,
        expandedBytes: Math.min(MAX_SNAPSHOT_BYTES, remainingBytes),
        values: remainingValues,
      });
      remainingBytes -= shard.expandedBytes;
      remainingValues -= shard.values;
      assembly.add(values.share(shard.content as ReportingLedgerSnapshotShardV1));
      ordinal++;
    }
    if (ordinal !== root.shardCount) throw new ReportingLedgerSnapshotUnavailableError();
    return assembly.snapshot;
  }

  private async listSnapshotConsumerStatuses(
    client: ReportingPgClient,
    query: ReportingLedgerSnapshotQueryV1,
    ledgerAsOf: string,
    changesAfter: string | undefined,
    budget: SnapshotReadBudget,
    currentOnly = false
  ): Promise<ReportingLedgerConsumerStatementV1[]> {
    const period = reportingLedgerEffectivePeriod(query, ledgerAsOf);
    // EXISTS rather than a join: one subscription version owns one generation per resolved
    // offering, so several visible generations can share a status's (id, version).
    const scopeSql = `FROM adcp_reporting_consumer_statuses status
       WHERE status.account_id = $1 AND status.consumer_id = $2
         AND status.recorded_at <= $3
         AND ($4::timestamptz IS NULL OR status.recorded_at > $4)
         AND ($5::text[] IS NULL OR status.data->>'delivery_config_id' = ANY($5))
         AND ($10::text IS NOT NULL OR (status.data->'period'->>'end')::timestamptz > $6)
         AND ($10::text IS NOT NULL OR (status.data->'period'->>'start')::timestamptz < $7)
         AND EXISTS (
           SELECT 1 FROM adcp_reporting_configurations configuration
            WHERE configuration.account_id = status.account_id
              AND configuration.delivery_config_id = status.data->>'delivery_config_id'
              AND configuration.delivery_config_version = (status.data->>'delivery_config_version')::integer
              AND (configuration.subscription_key = ''
                OR (configuration.data->'subscription'->>'tenantId' = $13
                  AND configuration.data->'subscription'->>'principalId' = $14))
              AND ($8::text[] IS NULL OR configuration.data->>'feedPurpose' = ANY($8))
              AND ($9::text[] IS NULL OR (CASE WHEN configuration.subscription_key = ''
                THEN configuration.data->'mediaBuyIds'
                ELSE COALESCE(configuration.data->'owedSet'->'mediaBuyIds', '[]'::jsonb) END) ?| $9::text[])
         )
         AND ($10::text IS NULL OR status.data->>'reporting_revision_id' = $10)
         AND (NOT $11::boolean OR status.is_current)`;
    const scopeParams = [
      query.account_id,
      query.consumer_id,
      ledgerAsOf,
      changesAfter ?? null,
      query.delivery_config_ids ?? null,
      period.start,
      period.end,
      query.feed_purposes ?? null,
      query.media_buy_ids ?? null,
      query.reporting_revision_id ?? null,
      currentOnly,
      SNAPSHOT_FETCH_MAX_ROWS,
      query.subscription_principal?.tenantId ?? null,
      query.subscription_principal?.principalId ?? null,
    ];
    return collectSnapshotRows<
      ReportingLedgerConsumerStatementV1,
      SnapshotRowKey & { consumer_status_id: string; recorded_at: string }
    >(
      async cursor => {
        const result = await client.query<SnapshotRowKey & { consumer_status_id: string; recorded_at: string }>(
          `WITH keys AS MATERIALIZED (
              SELECT status.consumer_status_id, status.recorded_at
                ${scopeSql}
                AND (status.recorded_at, status.consumer_status_id) > ($15::timestamptz, $16::text)
              ORDER BY status.recorded_at, status.consumer_status_id
              LIMIT $12
            )
            SELECT keys.consumer_status_id, keys.recorded_at::text AS recorded_at,
                   octet_length(status.data::text) AS byte_count
              FROM keys
              JOIN adcp_reporting_consumer_statuses status
                ON status.account_id = $1 AND status.consumer_id = $2
               AND status.consumer_status_id = keys.consumer_status_id
             ORDER BY keys.recorded_at, keys.consumer_status_id`,
          [...scopeParams, cursor?.recorded_at ?? '-infinity', cursor?.consumer_status_id ?? '']
        );
        return result.rows;
      },
      async keys => {
        const result = await client.query<JsonRow<ReportingLedgerConsumerStatementV1>>(
          `SELECT data FROM adcp_reporting_consumer_statuses
            WHERE account_id = $1 AND consumer_id = $2 AND consumer_status_id = ANY($3::text[])
            ORDER BY recorded_at, consumer_status_id`,
          [query.account_id, query.consumer_id, keys.map(key => key.consumer_status_id)]
        );
        return result.rows.map(row => row.data);
      },
      budget
    );
  }

  private async listSnapshotObligations(
    client: ReportingPgClient,
    query: ReportingLedgerSnapshotQueryV1,
    ledgerAsOf: string,
    budget: SnapshotReadBudget,
    changesAfter?: string
  ): Promise<ReportingLedgerObligationV1[]> {
    const defaultPeriod =
      query.view === 'revision'
        ? { start: null, end: null }
        : {
            start: new Date(Date.parse(ledgerAsOf) - 24 * 60 * 60 * 1_000).toISOString(),
            end: ledgerAsOf,
          };
    const scopeSql = `FROM adcp_reporting_obligations
        WHERE account_id = $1 AND created_at <= $2
          AND ($3::timestamptz IS NULL OR changed_at > $3 OR EXISTS (
            SELECT 1 FROM adcp_reporting_revisions revision
             WHERE revision.obligation_id = adcp_reporting_obligations.obligation_id
               AND revision.recorded_at > $3 AND revision.recorded_at <= $2
          ) OR EXISTS (
            SELECT 1 FROM adcp_reporting_adjustments adjustment
             WHERE adjustment.obligation_id = adcp_reporting_obligations.obligation_id
               AND adjustment.recorded_at > $3 AND adjustment.recorded_at <= $2
          ) OR EXISTS (
            SELECT 1 FROM adcp_reporting_consumer_statuses status
             WHERE status.account_id = $1
               AND status.consumer_id = $10
               AND (
                 status.obligation_id = adcp_reporting_obligations.obligation_id
                 OR (
                   status.data->>'delivery_config_id' = adcp_reporting_obligations.data->>'delivery_config_id'
                   AND (status.data->>'delivery_config_version')::bigint =
                     (adcp_reporting_obligations.data->>'delivery_config_version')::bigint
                   AND status.data->>'report_definition_id' = adcp_reporting_obligations.data->>'report_definition_id'
                   AND (status.data->'period'->>'start')::timestamptz = period_start
                   AND (status.data->'period'->>'end')::timestamptz = period_end
                   AND status.data->'period'->>'source_timezone' =
                     adcp_reporting_obligations.data->'period'->>'sourceTimezone'
                 )
               )
               AND status.recorded_at > $3 AND status.recorded_at <= $2
          ) OR EXISTS (
            SELECT 1 FROM adcp_reporting_issues issue
             WHERE issue.obligation_id = adcp_reporting_obligations.obligation_id
               AND issue.changed_at > $3 AND issue.changed_at <= $2
          ) OR EXISTS (
            SELECT 1 FROM adcp_reporting_transitions transition
             WHERE transition.obligation_id = adcp_reporting_obligations.obligation_id
               AND transition.recorded_at > $3 AND transition.recorded_at <= $2
          ) OR ((data->>'expectedAt')::timestamptz > $3 AND (data->>'expectedAt')::timestamptz <= $2)
            OR ((data->>'recoveryDeadlineAt')::timestamptz > $3
              AND (data->>'recoveryDeadlineAt')::timestamptz <= $2)
          )
          AND ($4::text[] IS NULL OR data->>'delivery_config_id' = ANY($4))
          AND ($5::text[] IS NULL OR data->>'feedPurpose' = ANY($5))
          AND ($6::text[] IS NULL OR EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(data->'mediaBuyIds') value WHERE value = ANY($6)
          ))
          AND ($7::timestamptz IS NULL OR period_end > $7)
          AND ($8::timestamptz IS NULL OR period_start < $8)
          AND ($9::text IS NOT NULL OR period_end <= $2)
          AND ($9::text IS NULL OR EXISTS (
            SELECT 1 FROM adcp_reporting_revisions exact_revision
             WHERE exact_revision.obligation_id = adcp_reporting_obligations.obligation_id
               AND exact_revision.revision_id = $9 AND exact_revision.recorded_at <= $2
          ))
          AND (NOT (data ? 'subscription')
            OR (data->'subscription'->>'tenantId' = $11 AND data->'subscription'->>'principalId' = $12))`;
    const scopeParams = [
      query.account_id,
      ledgerAsOf,
      changesAfter ?? null,
      query.delivery_config_ids ?? null,
      query.feed_purposes ?? null,
      query.media_buy_ids ?? null,
      query.period?.start ?? defaultPeriod.start,
      query.period?.end ?? defaultPeriod.end,
      query.reporting_revision_id ?? null,
      query.consumer_id ?? null,
      query.subscription_principal?.tenantId ?? null,
      query.subscription_principal?.principalId ?? null,
    ];
    return collectSnapshotRows<
      ReportingLedgerObligationV1,
      SnapshotRowKey & {
        obligation_id: string;
        period_start: string;
      }
    >(
      async cursor => {
        const result = await client.query<SnapshotRowKey & { obligation_id: string; period_start: string }>(
          `WITH keys AS MATERIALIZED (
              SELECT obligation_id, period_start
                ${scopeSql}
                AND (period_start, obligation_id) > ($13::timestamptz, $14::text)
              ORDER BY period_start, obligation_id
              LIMIT $15
            )
            SELECT keys.obligation_id, keys.period_start::text AS period_start,
                   octet_length(obligation.data::text) AS byte_count
              FROM keys
              JOIN adcp_reporting_obligations obligation USING (obligation_id)
             ORDER BY keys.period_start, keys.obligation_id`,
          [...scopeParams, cursor?.period_start ?? '-infinity', cursor?.obligation_id ?? '', SNAPSHOT_FETCH_MAX_ROWS]
        );
        return result.rows;
      },
      async keys => {
        const result = await client.query<JsonRow<ReportingLedgerObligationV1>>(
          `SELECT data FROM adcp_reporting_obligations
            WHERE obligation_id = ANY($1::text[])
            ORDER BY period_start, obligation_id`,
          [keys.map(key => key.obligation_id)]
        );
        return result.rows.map(row => row.data);
      },
      budget
    );
  }

  private async listSnapshotConfigurations(
    client: ReportingPgClient,
    query: ReportingLedgerSnapshotQueryV1,
    ledgerAsOf: string
  ): Promise<ReportingLedgerConfigurationV1[]> {
    const result = await client.query<JsonRow<ReportingLedgerConfigurationV1>>(
      `SELECT data FROM adcp_reporting_configurations
        WHERE account_id = $1 AND created_at <= $2
          AND ($3::text[] IS NULL OR delivery_config_id = ANY($3))
          AND (subscription_key = ''
            OR (data->'subscription'->>'tenantId' = $5 AND data->'subscription'->>'principalId' = $6))
        ORDER BY delivery_config_id, delivery_config_version, subscription_key
        LIMIT $4`,
      [
        query.account_id,
        ledgerAsOf,
        query.delivery_config_ids ?? null,
        MAX_SNAPSHOT_ITEMS + 1,
        query.subscription_principal?.tenantId ?? null,
        query.subscription_principal?.principalId ?? null,
      ]
    );
    return result.rows.map(row => row.data);
  }

  private async resolveChangesCheckpoint(
    client: ReportingPgClient,
    query: ReportingLedgerSnapshotQueryV1,
    checkpointId: string
  ): Promise<string> {
    if (!UUID_PATTERN.test(checkpointId)) throw new ReportingLedgerSnapshotUnavailableError();
    const result = await client.query<QueryResultRow & { ledger_as_of: string }>(
      `SELECT ${rfc3339Microseconds('ledger_as_of')} AS ledger_as_of FROM adcp_reporting_checkpoints
        WHERE checkpoint_id = $1 AND account_id = $2 AND scope_fingerprint = $3
          AND expires_at > clock_timestamp()`,
      [checkpointId, query.account_id, checkpointScopeFingerprint(query)]
    );
    const value = result.rows[0]?.ledger_as_of;
    if (!value) throw new ReportingLedgerSnapshotUnavailableError();
    return value;
  }

  private async listSnapshotRevisions(
    client: ReportingPgClient,
    obligationIds: string[],
    query: ReportingLedgerSnapshotQueryV1,
    ledgerAsOf: string,
    budget: SnapshotReadBudget
  ): Promise<ReportingLedgerRevisionSnapshotV1[]> {
    if (!obligationIds.length) return [];
    return collectSnapshotRows<
      ReportingLedgerRevisionSnapshotV1,
      SnapshotRowKey & { revision_id: string; obligation_id: string; revision_number: number }
    >(
      async cursor => {
        const result = await client.query<
          SnapshotRowKey & { revision_id: string; obligation_id: string; revision_number: number }
        >(
          `WITH keys AS MATERIALIZED (
              SELECT revision_id, obligation_id, revision_number
                FROM adcp_reporting_revisions
               WHERE obligation_id = ANY($1::text[]) AND recorded_at <= $2
                 AND ($3::text IS NULL OR revision_id = $3)
                 AND (obligation_id, revision_number, revision_id) > ($4::text, $5::integer, $6::text)
               ORDER BY obligation_id, revision_number, revision_id
               LIMIT $7
            )
            SELECT keys.revision_id, keys.obligation_id, keys.revision_number,
                   octet_length((revision.data - 'rows')::text) AS byte_count
              FROM keys
              JOIN adcp_reporting_revisions revision USING (revision_id)
             ORDER BY keys.obligation_id, keys.revision_number, keys.revision_id`,
          [
            obligationIds,
            ledgerAsOf,
            query.reporting_revision_id ?? null,
            cursor?.obligation_id ?? '',
            cursor?.revision_number ?? -1,
            cursor?.revision_id ?? '',
            SNAPSHOT_FETCH_MAX_ROWS,
          ]
        );
        return result.rows;
      },
      async keys => {
        const result = await client.query<JsonRow<ReportingLedgerRevisionSnapshotV1>>(
          `SELECT data - 'rows' AS data FROM adcp_reporting_revisions
            WHERE revision_id = ANY($1::text[])
            ORDER BY obligation_id, revision_number, revision_id`,
          [keys.map(key => key.revision_id)]
        );
        return result.rows.map(row => row.data);
      },
      budget
    );
  }

  private async listSnapshotIssues(
    client: ReportingPgClient,
    obligationIds: string[],
    budget: SnapshotReadBudget
  ): Promise<ReportingLedgerIssueV1[]> {
    if (!obligationIds.length) return [];
    const issues: ReportingLedgerIssueV1[] = [];
    const orderedIds = (
      await client.query<{ obligation_id: string }>(
        'SELECT obligation_id FROM unnest($1::text[]) AS ids(obligation_id) ORDER BY obligation_id',
        [obligationIds]
      )
    ).rows.map(row => row.obligation_id);
    for (let start = 0; start < orderedIds.length; start += SNAPSHOT_FETCH_MAX_ROWS) {
      const scopedIds = orderedIds.slice(start, start + SNAPSHOT_FETCH_MAX_ROWS);
      const rows = await collectSnapshotRows<
        ReportingLedgerIssueV1,
        SnapshotRowKey & {
          issue_id: string;
          obligation_id: string;
          observed_at: string;
        }
      >(
        async cursor => {
          const result = await client.query<
            SnapshotRowKey & {
              issue_id: string;
              obligation_id: string;
              observed_at: string;
            }
          >(
            `WITH keys AS MATERIALIZED (
              SELECT issue_id, obligation_id, observed_at
                FROM adcp_reporting_issues
               WHERE obligation_id = ANY($1::text[])
                 AND (obligation_id, observed_at, issue_id) > ($2::text, $3::timestamptz, $4::text)
               ORDER BY obligation_id, observed_at, issue_id
               LIMIT $5
            )
            SELECT keys.issue_id, keys.obligation_id, keys.observed_at::text AS observed_at,
                   octet_length(issue.data::text) AS byte_count
              FROM keys
              JOIN adcp_reporting_issues issue USING (issue_id)
             ORDER BY keys.obligation_id, keys.observed_at, keys.issue_id`,
            [
              scopedIds,
              cursor?.obligation_id ?? '',
              cursor?.observed_at ?? '-infinity',
              cursor?.issue_id ?? '',
              SNAPSHOT_FETCH_MAX_ROWS,
            ]
          );
          return result.rows;
        },
        async keys => {
          const result = await client.query<JsonRow<ReportingLedgerIssueV1>>(
            `SELECT data FROM adcp_reporting_issues
            WHERE issue_id = ANY($1::text[])
            ORDER BY obligation_id, observed_at, issue_id`,
            [keys.map(key => key.issue_id)]
          );
          return result.rows.map(row => row.data);
        },
        budget
      );
      for (const row of rows) issues.push(row);
    }
    return issues;
  }

  private async listSnapshotAdjustments(
    client: ReportingPgClient,
    obligationIds: string[],
    ledgerAsOf: string,
    budget: SnapshotReadBudget
  ): Promise<ReportingLedgerAdjustmentSnapshotV1[]> {
    if (!obligationIds.length) return [];
    return collectSnapshotRows<
      ReportingLedgerAdjustmentSnapshotV1,
      SnapshotRowKey & { adjustment_id: string; obligation_id: string; adjustment_number: number }
    >(
      async cursor => {
        const result = await client.query<
          SnapshotRowKey & { adjustment_id: string; obligation_id: string; adjustment_number: number }
        >(
          `WITH keys AS MATERIALIZED (
              SELECT adjustment_id, obligation_id, adjustment_number
                FROM adcp_reporting_adjustments
               WHERE obligation_id = ANY($1::text[]) AND recorded_at <= $2
                 AND (obligation_id, adjustment_number, adjustment_id) > ($3::text, $4::integer, $5::text)
               ORDER BY obligation_id, adjustment_number, adjustment_id
               LIMIT $6
            )
            SELECT keys.adjustment_id, keys.obligation_id, keys.adjustment_number,
                   octet_length((adjustment.data - 'rows')::text) AS byte_count
              FROM keys
              JOIN adcp_reporting_adjustments adjustment USING (adjustment_id)
             ORDER BY keys.obligation_id, keys.adjustment_number, keys.adjustment_id`,
          [
            obligationIds,
            ledgerAsOf,
            cursor?.obligation_id ?? '',
            cursor?.adjustment_number ?? -1,
            cursor?.adjustment_id ?? '',
            SNAPSHOT_FETCH_MAX_ROWS,
          ]
        );
        return result.rows;
      },
      async keys => {
        const result = await client.query<JsonRow<ReportingLedgerAdjustmentSnapshotV1>>(
          `SELECT data - 'rows' AS data FROM adcp_reporting_adjustments
            WHERE adjustment_id = ANY($1::text[])
            ORDER BY obligation_id, adjustment_number, adjustment_id`,
          [keys.map(key => key.adjustment_id)]
        );
        return result.rows.map(row => row.data);
      },
      budget
    );
  }

  /**
   * Managed Delivery projection inputs for one obligation, grouped per consumer.
   *
   * The lifecycle reconciler folds these through the same
   * `projectManagedDelivery` the read path uses, so a persisted transition and
   * its webhook report the health a read of the same obligation would return.
   * Returns `null` when Managed Delivery is not installed or the obligation's
   * configuration has no binding, which keeps a Core-only ledger unchanged.
   */
  async getManagedLifecycleProjection(input: {
    reporting_obligation_id: string;
    ledgerAsOf?: string;
  }): Promise<ReportingManagedLifecycleProjectionV1 | null> {
    if (!this.managedDelivery) return null;
    const base = await this.transaction(
      async client => {
        if (!(await this.managedTablesInstalled(client))) return null;
        const obligation = await client.query<QueryResultRow & { configuration_id: string }>(
          'SELECT configuration_id FROM adcp_reporting_obligations WHERE obligation_id = $1',
          [input.reporting_obligation_id]
        );
        const configurationId = obligation.rows[0]?.configuration_id;
        if (!configurationId) return null;
        const [binding] = await this.listSnapshotManagedBindings(client, [configurationId]);
        if (!binding) return null;
        // Read the mutable rows once, with the columns needed to place them at
        // `ledgerAsOf` rather than at now. `status` lives in a row that is
        // updated in place, so a materialization recorded before the cutoff but
        // settled after it must project as it stood at the cutoff — otherwise a
        // later settlement is backdated into an earlier transition. `changed_at`
        // is when the row left `pending`, so `changed_at > ledgerAsOf` means it
        // was still pending then; the same applies to a revocation, which only
        // counts once `revoked_at` is at or before the cutoff.
        // Resolve the cutoff inside the snapshot when the caller did not pin
        // one, and keep every comparison against it in SQL.
        //
        // A caller's `new Date().toISOString()` is millisecond-truncated while
        // these columns are microsecond timestamps, so a cutoff taken in the
        // same millisecond as an insert sorts before it and the row silently
        // disappears — and comparing in JS re-truncates even a microsecond
        // cutoff. The placement predicates and the digest below therefore run
        // in SQL against one value, inside one REPEATABLE READ snapshot.
        const resolvedLedgerAsOf = (
          await client.query<QueryResultRow & { instant: string }>(
            // RFC 3339 with microseconds. PostgreSQL's own ::text rendering
            // uses a space separator and a two-digit offset, which the SDK's
            // instant parser rejects, and round-tripping through a JS Date
            // would truncate the microseconds this exists to preserve.
            `SELECT ${rfc3339Microseconds('COALESCE($1::timestamptz, clock_timestamp())')} AS instant`,
            [input.ledgerAsOf ?? null]
          )
        ).rows[0]!.instant;
        const rows = await client.query<
          JsonRow<ReportingMaterialization> & { settled_after_cutoff: boolean; revoked_at: Date | null }
        >(
          `SELECT materialization.data,
                  materialization.changed_at > $2::timestamptz AS settled_after_cutoff,
                  CASE WHEN authz.revoked_at <= $2::timestamptz THEN authz.revoked_at END AS revoked_at
             FROM adcp_reporting_materializations materialization
             JOIN adcp_reporting_destination_authorizations authz
               ON authz.account_id = materialization.account_id
              AND authz.destination_ref = materialization.destination_ref
              AND authz.generation = materialization.authorization_generation
            WHERE materialization.obligation_id = $1
              AND materialization.recorded_at <= $2::timestamptz
            ORDER BY materialization.attempt, materialization.materialization_id
            LIMIT $3`,
          [input.reporting_obligation_id, resolvedLedgerAsOf, MAX_SNAPSHOT_ITEMS + 1]
        );
        if (rows.rows.length > MAX_SNAPSHOT_ITEMS) {
          throw new Error('Reporting lifecycle projection exceeds the managed materialization limit');
        }
        const placed = rows.rows.map(row => ({
          atAsOf: row.settled_after_cutoff ? pendingAtCutoff(row.data) : clone(row.data),
          revokedAt: row.revoked_at,
        }));
        const materializationHistory = placed.map(value => value.atAsOf);
        const materializations = placed.map(({ atAsOf, revokedAt }) =>
          revokedAt && (atAsOf.status === 'available' || atAsOf.status === 'delivered')
            ? {
                ...atAsOf,
                status: 'failed' as const,
                failed_at: revokedAt.toISOString(),
                failure_code: 'AUTHORIZATION_REVOKED',
              }
            : atAsOf
        );
        // Every consumer, not just one authenticated caller: a persisted
        // transition is account-level, so the reconciler needs each consumer's
        // own receipt chain to fold the most severe outcome.
        const receipts = await client.query<
          JsonRow<ReportingReceipt | ReportingAdjustmentReceipt> & { consumer_id: string; receipt_kind: string }
        >(
          `WITH subject AS (
             -- Drive from this obligation's own subjects. Asking the global
             -- receipt table "which of your rows belong to this obligation"
             -- matched no index — they lead with account and consumer, and
             -- this question supplies neither — so every due obligation
             -- re-scanned the whole receipt history.
             SELECT revision_id AS subject_id, 'revision' AS receipt_kind
               FROM adcp_reporting_revisions WHERE obligation_id = $1
             UNION ALL
             SELECT adjustment_id, 'adjustment'
               FROM adcp_reporting_adjustments WHERE obligation_id = $1
           )
           SELECT receipt.consumer_id, receipt.receipt_kind, receipt.data
           FROM subject
           JOIN adcp_reporting_receipts receipt
             ON receipt.subject_id = subject.subject_id
            AND receipt.receipt_kind = subject.receipt_kind
          -- Ordered and cut off by the database clock, exactly as every other
          -- receipt read path is, so a skewed host cannot make the lifecycle
          -- projection see a different receipt set than get_reporting_status.
          --
          -- One leaf per chain, resolved AS OF the cutoff. The fold reads
          -- exactly one thing from each chain, and walking the whole history
          -- to find it pushed this read past its bound for a subject repaired
          -- often enough. But is_current is today's answer: at a cutoff
          -- before an acceptance superseded a rejection, the rejection was no
          -- longer current and the acceptance was not yet in scope, so the
          -- projection saw neither and persisted RECEIPT_REQUIRED over a
          -- rejection the buyer had already filed. The leaf at the cutoff is
          -- the receipt that nothing recorded by then supersedes. Wire
          -- counters are computed on the read path, which still sees every
          -- row.
          WHERE receipt.recorded_at <= $2
            AND NOT EXISTS (
              SELECT 1 FROM adcp_reporting_receipts successor
               WHERE successor.account_id = receipt.account_id
                 AND successor.consumer_id = receipt.consumer_id
                 AND successor.supersedes_receipt_id = receipt.reporting_receipt_id
                 AND successor.recorded_at <= $2
            )
            -- A successor whose body has been pruned still superseded this
            -- row. Counting only live successors let retention resurrect the
            -- rejected predecessor of a pruned acceptance as the live leaf,
            -- which overrode that acceptance's own tombstone and reopened a
            -- settled subject the write path then refused to repair.
            AND NOT EXISTS (
              SELECT 1 FROM adcp_reporting_receipt_tombstones gone
               WHERE gone.account_id = receipt.account_id
                 AND gone.consumer_id = receipt.consumer_id
                 AND gone.supersedes_receipt_id = receipt.reporting_receipt_id
                 AND COALESCE(gone.subject_recorded_at, gone.pruned_at) <= $2
            )
          ORDER BY receipt.consumer_id, receipt.subject_id, receipt.recorded_at, receipt.reporting_receipt_id
          LIMIT $3`,
          [input.reporting_obligation_id, resolvedLedgerAsOf, MAX_LIFECYCLE_RECEIPT_LEAVES + 1]
        );
        // Crossing the ceiling is not an error: it is a tenant this process
        // cannot hold in memory at once. Drop whole consumers from the end of
        // a deterministic order — never half of one, which would read as a
        // consumer who filed less than they did — and say the evidence is
        // incomplete so the fold refuses to call the obligation reconciled.
        let receiptEvidenceComplete = true;
        let leaves = receipts.rows;
        if (leaves.length > MAX_LIFECYCLE_RECEIPT_LEAVES) {
          receiptEvidenceComplete = false;
          const partial = leaves[MAX_LIFECYCLE_RECEIPT_LEAVES]!.consumer_id;
          leaves = leaves.slice(0, MAX_LIFECYCLE_RECEIPT_LEAVES).filter(row => row.consumer_id !== partial);
        }
        const byConsumer = new Map<string, ReportingManagedLifecycleProjectionV1['consumers'][number]>();
        for (const row of leaves) {
          const consumer = byConsumer.get(row.consumer_id) ?? {
            consumer_id: row.consumer_id,
            receipts: [],
            adjustmentReceipts: [],
          };
          if (row.receipt_kind === 'revision') consumer.receipts.push(clone(row.data) as ReportingReceipt);
          else consumer.adjustmentReceipts.push(clone(row.data) as ReportingAdjustmentReceipt);
          byConsumer.set(row.consumer_id, consumer);
        }
        // Widen the roster past "who has already submitted a receipt" with every
        // consumer that has engaged with this obligation at all. It is still not
        // provably complete: destination authorizations and managed bindings are
        // keyed by (account_id, destination_ref, generation) with no consumer
        // dimension, so nothing durable here enumerates who owes a receipt. Say
        // so, and let the reconciler stay conservative.
        const engaged = await client.query<QueryResultRow & { consumer_id: string }>(
          `SELECT DISTINCT consumer_id FROM adcp_reporting_consumer_statuses
          WHERE obligation_id = $1 AND consumer_id <> '__legacy_unscoped_consumer__'
          ORDER BY consumer_id LIMIT $2`,
          [input.reporting_obligation_id, MAX_SNAPSHOT_ITEMS + 1]
        );
        // Same rule as the leaves above: a roster this process cannot hold is
        // truncated and declared incomplete, not thrown. Throwing wedged the
        // obligation forever, because nothing about a retry makes the roster
        // smaller.
        if (engaged.rows.length > MAX_SNAPSHOT_ITEMS) {
          receiptEvidenceComplete = false;
          engaged.rows = engaged.rows.slice(0, MAX_SNAPSHOT_ITEMS);
        }
        const observed = [...new Set([...byConsumer.keys(), ...engaged.rows.map(row => row.consumer_id)])].sort();
        // Conclusions that outlived their evidence. Pruning removes bodies
        // and attempt rows, so without these the lifecycle would recompute an
        // accepted subject as outstanding and a delivered revision as never
        // delivered — retention would silently reopen settled work.
        const tombstoned = await this.listTombstonedAcceptedSubjects(
          client,
          { account_id: binding.account_id, consumer_id: undefined, view: 'periods' } as ReportingLedgerSnapshotQueryV1,
          [input.reporting_obligation_id],
          true,
          resolvedLedgerAsOf
        );
        if (!tombstoned.complete) receiptEvidenceComplete = false;
        // Which corrections this obligation had by the cutoff, judged by the
        // column the cutoff itself is compared against. The caller-authored
        // `createdAt` on an adjustment body is a producer host clock: one
        // running fast wrote a body dated after a cutoff its own committed row
        // was already inside, so the fold dropped the correction while the
        // watermark advanced past its `recorded_at` — never due again, while
        // the public status, which reads by `recorded_at`, kept reporting
        // ADJUSTMENT_RECEIPT_REQUIRED.
        const visible = await client.query<QueryResultRow & { adjustment_id: string }>(
          `SELECT adjustment_id FROM adcp_reporting_adjustments
            WHERE obligation_id = $1 AND recorded_at <= $2::timestamptz
            ORDER BY adjustment_number, adjustment_id LIMIT $3`,
          [input.reporting_obligation_id, resolvedLedgerAsOf, MAX_SNAPSHOT_ITEMS + 1]
        );
        if (visible.rows.length > MAX_SNAPSHOT_ITEMS) receiptEvidenceComplete = false;
        const visibleAdjustmentIds = visible.rows.slice(0, MAX_SNAPSHOT_ITEMS).map(row => row.adjustment_id);
        // Revisions are cutoff-bounded for exactly the same reason. The
        // managed evidence beside them already is, so a revision committed
        // after the cutoff arrived with no materialization and no receipt in
        // scope and read as an unmet obligation — a RECEIPT_REQUIRED for a
        // revision that did not exist at the instant being described.
        const visibleRevisions = await client.query<QueryResultRow & { revision_id: string }>(
          `SELECT revision_id FROM adcp_reporting_revisions
            WHERE obligation_id = $1 AND recorded_at <= $2::timestamptz
            ORDER BY revision_number, revision_id LIMIT $3`,
          [input.reporting_obligation_id, resolvedLedgerAsOf, MAX_SNAPSHOT_ITEMS + 1]
        );
        if (visibleRevisions.rows.length > MAX_SNAPSHOT_ITEMS) receiptEvidenceComplete = false;
        const visibleRevisionIds = visibleRevisions.rows.slice(0, MAX_SNAPSHOT_ITEMS).map(row => row.revision_id);
        const tombstonedAcceptedSubjects = tombstoned.subjects;
        const delivered = await client.query<QueryResultRow & { revision_id: string }>(
          `SELECT revision_id FROM adcp_reporting_materialization_tombstones
            WHERE obligation_id = $1 AND reached_success
              AND COALESCE(reached_success_at, pruned_at) <= $3::timestamptz LIMIT $2`,
          [input.reporting_obligation_id, MAX_SNAPSHOT_ITEMS + 1, resolvedLedgerAsOf]
        );
        if (delivered.rows.length > MAX_SNAPSHOT_ITEMS) receiptEvidenceComplete = false;
        const tombstonedDeliveredRevisionIds = delivered.rows.slice(0, MAX_SNAPSHOT_ITEMS).map(row => row.revision_id);
        // Read last, inside the same transaction as everything above, so the
        // token covers exactly the state this projection was computed from.
        const managedStateVersion = await this.readManagedStateVersion(client, input.reporting_obligation_id);
        return {
          binding,
          materializations,
          materializationHistory,
          consumers: [...byConsumer.values()],
          obligatedConsumerIds: observed,
          obligatedConsumerRosterComplete: false,
          receiptEvidenceComplete,
          visibleAdjustmentIds,
          visibleRevisionIds,
          managedStateVersion,
          resolvedLedgerAsOf,
          tombstonedAcceptedSubjects,
          tombstonedDeliveredRevisionIds,
        };
        // REPEATABLE READ, not the default. Under READ COMMITTED every statement
        // above takes its own snapshot, so a settle committing between the
        // materialization read and the digest read produced the one pairing that
        // defeats the CAS entirely: health computed from pre-settle rows carrying
        // a token that already matched post-settle state, which apply would then
        // accept. One snapshot for the reads and the token makes that pairing
        // unrepresentable. The transaction is read-only, so it cannot abort on a
        // write conflict.
      },
      { isolation: 'REPEATABLE READ' }
    );
    if (!base || !this.obligatedConsumers) return base;
    // Deliberately outside the transaction above. The documented purpose of
    // this hook is an external authorization lookup, and this subsystem's one
    // structural rule is that no network I/O happens inside the authoritative
    // transaction: a hung auth service would otherwise pin a pooled connection
    // and a snapshot per in-flight reconcile, and `probe` requires the managed
    // store to share the Core pool, so Core reads would drain with it. Bounded
    // for the same reason every adapter call is.
    const supplied = await withReportingCallbackDeadline(
      this.obligatedConsumers({
        reporting_obligation_id: input.reporting_obligation_id,
        account_id: base.binding.account_id,
      }),
      OBLIGATED_CONSUMERS_DEADLINE_MS,
      'Reporting obligated-consumer lookup deadline elapsed'
    );
    // A roster declared complete is authoritative: it is exactly who owes a
    // receipt. Merging observed principals into it meant any same-account
    // principal that had ever posted a status or receipt inserted itself into
    // the obligated set, so one rogue consumer could hold the whole account's
    // billing permanently unreconciled. Observed principals are still folded
    // in when the roster is NOT complete, where the union is the conservative
    // answer rather than a widening of an authority.
    const all = obligatedConsumerIdsFor(supplied, base.obligatedConsumerIds ?? []);
    // The projection payload stays bounded, but an incomplete unversioned
    // roster's identity must include every observed consumer. `base` has
    // already capped both engaged-status rows and receipt leaves, whereas the
    // immediate CAS recheck deliberately reads them without those payload
    // caps. Hashing that bounded slice here made the two versions permanently
    // disagree. Complete rosters ignore observations, and an adopter-supplied
    // version ignores the derived identity, so only the incomplete fallback
    // needs this additional untruncated read.
    const identityIds =
      supplied.version === undefined && supplied.complete !== true
        ? obligatedConsumerIdsFor(supplied, await this.observedConsumerIds(input.reporting_obligation_id))
        : all;
    // A roster larger than this process will hold is not an error either: it
    // is truncated deterministically and declared unproven, exactly as the
    // leaves are. Throwing wedged the obligation permanently, since nothing
    // about a retry makes the roster smaller.
    const ids = all.slice(0, MAX_SNAPSHOT_ITEMS);
    const rosterComplete = supplied.complete === true && all.length === ids.length;
    return {
      ...base,
      obligatedConsumerIds: ids,
      obligatedConsumerRosterComplete: rosterComplete,
      ...(all.length === ids.length ? {} : { receiptEvidenceComplete: false }),
      obligatedConsumerRosterVersion: obligatedConsumerRosterVersionFor(supplied, identityIds),
    };
  }

  /**
   * Digest over every managed row that can change this obligation's projected
   * health: materialization status, receipt existence and current-leaf flag,
   * adjustments, and the destination authorization's revocation/cleanup state.
   *
   * `is_current` is included because superseding a receipt flips it with no
   * timestamp of its own, and the authorization's `cleanup_completed_at` is
   * included because `completeRevocation` does not touch `changed_at`.
   */
  private async readManagedStateVersion(client: ReportingPgClient, obligationId: string): Promise<string> {
    const result = await client.query<QueryResultRow & { version: string }>(
      `SELECT md5(COALESCE(string_agg(marker, '|' ORDER BY marker), '')) AS version FROM (
         SELECT 'm:' || materialization_id || ':' || status || ':'
                || EXTRACT(EPOCH FROM changed_at)::text AS marker
           FROM adcp_reporting_materializations WHERE obligation_id = $1
         UNION ALL
         -- Driven from this obligation's subjects into the receipt subject
         -- index. This digest is read while the apply holds the account
         -- lock, so asking the global receipt table which of its rows belong
         -- to an obligation -- a question supplying neither account nor
         -- consumer -- turned every apply into a full scan with that lock
         -- held, and concurrent Core writes failed with 55P03.
         SELECT 'r:' || receipt.reporting_receipt_id || ':' || receipt.is_current::text || ':'
                || EXTRACT(EPOCH FROM receipt.recorded_at)::text
           FROM adcp_reporting_revisions revision
           JOIN adcp_reporting_receipts receipt
             ON receipt.receipt_kind = 'revision' AND receipt.subject_id = revision.revision_id
          WHERE revision.obligation_id = $1
         UNION ALL
         SELECT 'r:' || receipt.reporting_receipt_id || ':' || receipt.is_current::text || ':'
                || EXTRACT(EPOCH FROM receipt.recorded_at)::text
           FROM adcp_reporting_adjustments adjustment
           JOIN adcp_reporting_receipts receipt
             ON receipt.receipt_kind = 'adjustment' AND receipt.subject_id = adjustment.adjustment_id
          WHERE adjustment.obligation_id = $1
         UNION ALL
         SELECT 'a:' || adjustment_id || ':' || EXTRACT(EPOCH FROM recorded_at)::text
           FROM adcp_reporting_adjustments WHERE obligation_id = $1
         UNION ALL
         -- Consumer statuses are a health input through the mismatch
         -- projection and they widen the observed roster, so a status landing
         -- between projection and apply has to move the token too.
         SELECT 'c:' || status.consumer_id || ':' || status.consumer_status_id || ':'
                || status.is_current::text || ':' || EXTRACT(EPOCH FROM status.created_at)::text
           FROM adcp_reporting_consumer_statuses status
          WHERE status.obligation_id = $1
         UNION ALL
         SELECT 'z:' || authz.generation::text
                || ':' || COALESCE(EXTRACT(EPOCH FROM authz.revoked_at)::text, '')
                || ':' || COALESCE(EXTRACT(EPOCH FROM authz.cleanup_completed_at)::text, '')
                || ':' || EXTRACT(EPOCH FROM authz.changed_at)::text
           FROM adcp_reporting_destination_authorizations authz
           JOIN adcp_reporting_managed_bindings binding
             ON binding.account_id = authz.account_id AND binding.destination_ref = authz.destination_ref
           JOIN adcp_reporting_obligations obligation
             ON obligation.configuration_id = binding.configuration_id
          WHERE obligation.obligation_id = $1
       ) markers`,
      [obligationId]
    );
    return result.rows[0]?.version ?? '';
  }

  /**
   * Current external roster version, read outside any transaction so the
   * reconciler can re-check it immediately before an apply.
   */
  /**
   * Publishes the roster version currently observed for an obligation.
   *
   * The roster is external, so nothing in this database changes when it does.
   * Recording what a reader saw is what lets the due query notice drift from
   * the version last reconciled. Never lowers a watermark; it only reports.
   */
  async recordObligatedConsumerRosterVersion(input: {
    reporting_obligation_id: string;
    version: string;
  }): Promise<void> {
    await this.query(
      `INSERT INTO adcp_reporting_lifecycle_state
         (obligation_id, current_roster_version, roster_refreshed_at, processed_at)
       VALUES ($1, $2, clock_timestamp(), clock_timestamp())
       ON CONFLICT (obligation_id) DO UPDATE SET
         current_roster_version = EXCLUDED.current_roster_version,
         -- Advances the refresh cursor, never the reconciliation watermark:
         -- observing a roster is not reconciling an obligation.
         roster_refreshed_at = clock_timestamp()`,
      [input.reporting_obligation_id, input.version]
    );
  }

  /**
   * Re-reads the external roster for managed obligations and publishes what
   * it saw, so a change made while nothing was scheduled can re-arm.
   *
   * Ordered by least-recently-refreshed and bounded, so a large account is
   * swept over successive passes rather than in one burst of callbacks.
   */
  async refreshObligatedConsumerRosterVersions(input: { account_id?: string; limit: number }): Promise<number> {
    if (!this.managedDelivery || !this.obligatedConsumers) return 0;
    positiveInteger(input.limit, 'limit');
    if (!(await this.managedDueTablesReady())) return 0;
    // Deliberately a small slice of the sweep's page. Each refresh is a
    // bounded-but-real external call, so refreshing a thousand of them
    // before any reconciliation ran could delay the sweep by the callback
    // deadline times the page size. The cursor carries the rest forward.
    const budget = Math.min(input.limit, MAX_ROSTER_REFRESH_PER_SWEEP);
    const candidates = await this.query<QueryResultRow & { obligation_id: string }>(
      `SELECT obligation.obligation_id
         FROM adcp_reporting_obligations obligation
         JOIN adcp_reporting_managed_bindings binding
           ON binding.configuration_id = obligation.configuration_id
         LEFT JOIN adcp_reporting_lifecycle_state state
           ON state.obligation_id = obligation.obligation_id
        WHERE ($1::text IS NULL OR obligation.account_id = $1)
        -- Its own cursor, advanced by the refresh itself. Ordering by the
        -- reconciliation watermark, which a refresh never moves, meant every
        -- sweep re-read the same first page and nothing beyond one page of quiet
        -- obligations was ever refreshed, so their roster changes could never
        -- re-arm.
        ORDER BY state.roster_refreshed_at NULLS FIRST, obligation.obligation_id
        LIMIT $2`,
      [input.account_id ?? null, budget]
    );
    let refreshed = 0;
    for (const row of candidates.rows) {
      try {
        await this.readObligatedConsumerRosterVersion({ reporting_obligation_id: row.obligation_id });
        refreshed += 1;
      } catch {
        // Advance the cursor anyway. Leaving it untouched on failure meant a
        // tenant whose authorization service was down was re-selected every
        // sweep — at limit 1 it occupied the only slot forever and the
        // healthy obligation behind it was never refreshed at all.
        await this.query(
          `INSERT INTO adcp_reporting_lifecycle_state (obligation_id, roster_refreshed_at, processed_at)
           VALUES ($1, clock_timestamp(), clock_timestamp())
           ON CONFLICT (obligation_id) DO UPDATE SET roster_refreshed_at = clock_timestamp()`,
          [row.obligation_id]
        ).catch(() => undefined);
      }
    }
    return refreshed;
  }

  /**
   * Records a failed reconcile so the obligation backs off instead of
   * re-occupying the head of every sweep, without ever hiding it: the
   * watermark is untouched, so it stays unresolved work.
   */
  async recordLifecycleFailure(input: { reporting_obligation_id: string }): Promise<void> {
    await this.query(
      `INSERT INTO adcp_reporting_lifecycle_state (obligation_id, failure_count, next_attempt_at, processed_at)
       VALUES ($1, 1, clock_timestamp() + INTERVAL '30 seconds', clock_timestamp())
       ON CONFLICT (obligation_id) DO UPDATE SET
         failure_count = adcp_reporting_lifecycle_state.failure_count + 1,
         next_attempt_at = clock_timestamp() + (LEAST(
           ${MAX_LIFECYCLE_BACKOFF_SECONDS}, 30 * POWER(2, LEAST(6, adcp_reporting_lifecycle_state.failure_count))
         ) * INTERVAL '1 second')`,
      [input.reporting_obligation_id]
    );
  }

  /** Authoritative instant from the database clock, at microsecond precision. */
  async readLedgerInstant(): Promise<string> {
    const result = await this.query<QueryResultRow & { instant: string }>(
      `SELECT ${rfc3339Microseconds('clock_timestamp()')} AS instant`
    );
    return result.rows[0]!.instant;
  }

  async readObligatedConsumerRosterVersion(input: { reporting_obligation_id: string }): Promise<string | undefined> {
    if (!this.managedDelivery || !this.obligatedConsumers) return undefined;
    const accountId = await this.query<QueryResultRow & { account_id: string }>(
      'SELECT account_id FROM adcp_reporting_obligations WHERE obligation_id = $1',
      [input.reporting_obligation_id]
    );
    const account_id = accountId.rows[0]?.account_id;
    if (!account_id) return undefined;
    const supplied = await withReportingCallbackDeadline(
      this.obligatedConsumers({ reporting_obligation_id: input.reporting_obligation_id, account_id }),
      OBLIGATED_CONSUMERS_DEADLINE_MS,
      'Reporting obligated-consumer lookup deadline elapsed'
    );
    // Must hash exactly what the projection hashed, or an unversioned roster
    // never matches and every reconcile burns its retry budget and gives up.
    const observed = await this.observedConsumerIds(input.reporting_obligation_id);
    const version = obligatedConsumerRosterVersionFor(supplied, obligatedConsumerIdsFor(supplied, observed));
    await this.recordObligatedConsumerRosterVersion({
      reporting_obligation_id: input.reporting_obligation_id,
      version,
    });
    return version;
  }

  /** Principals that have engaged with this obligation, as the projection sees them. */
  private async observedConsumerIds(obligationId: string): Promise<string[]> {
    const result = await this.query<QueryResultRow & { consumer_id: string }>(
      `SELECT DISTINCT consumer_id FROM (
         -- Driven from this obligation's subjects into the receipt subject
         -- index, like every other obligation-scoped receipt read. Asking the
         -- global receipt table which of its rows belong to an obligation
         -- supplies neither account nor consumer, so the roster read scanned
         -- the whole receipt history once per reconcile and once per
         -- pre-apply re-check.
         SELECT receipt.consumer_id
           FROM adcp_reporting_revisions revision
           JOIN adcp_reporting_receipts receipt
             ON receipt.receipt_kind = 'revision' AND receipt.subject_id = revision.revision_id
          WHERE revision.obligation_id = $1
         UNION
         SELECT receipt.consumer_id
           FROM adcp_reporting_adjustments adjustment
           JOIN adcp_reporting_receipts receipt
             ON receipt.receipt_kind = 'adjustment' AND receipt.subject_id = adjustment.adjustment_id
          WHERE adjustment.obligation_id = $1
         UNION
         SELECT status.consumer_id FROM adcp_reporting_consumer_statuses status
          WHERE status.obligation_id = $1 AND status.consumer_id <> '__legacy_unscoped_consumer__'
       ) engaged ORDER BY consumer_id`,
      [obligationId]
    );
    return result.rows.map(row => row.consumer_id);
  }

  private managedDueTablesReadyCache: Promise<boolean> | undefined;

  /** Whether the managed schema exists, resolved once per store instance. */
  private managedDueTablesReady(): Promise<boolean> {
    if (!this.managedDelivery) return Promise.resolve(false);
    // Only a resolved answer is memoised. Caching the rejection made one
    // transient connection failure disable every later sweep until restart.
    this.managedDueTablesReadyCache ??= this.query<QueryResultRow & { ready: boolean }>(
      `SELECT to_regclass('adcp_reporting_managed_bindings') IS NOT NULL
          AND to_regclass('adcp_reporting_materializations') IS NOT NULL
          AND to_regclass('adcp_reporting_receipts') IS NOT NULL AS ready`
    )
      .then(result => result.rows[0]?.ready === true)
      .catch(cause => {
        this.managedDueTablesReadyCache = undefined;
        throw cause;
      });
    return this.managedDueTablesReadyCache;
  }

  /**
   * Terminal receipt subjects whose bodies have been pruned.
   *
   * The projection decides reconciliation from the receipt rows it can see,
   * so once an accepted leaf ages out the subject looks unreconciled again
   * and a settled billing period reopens. The tombstone is the only remaining
   * proof, so the projection has to consult it.
   */
  private async listTombstonedAcceptedSubjects(
    client: ReportingPgClient,
    query: ReportingLedgerSnapshotQueryV1,
    obligationIds: string[],
    allConsumers = false,
    ledgerAsOf?: string
  ): Promise<{
    subjects: Array<{ kind: 'revision' | 'adjustment'; subjectId: string; consumerId: string }>;
    complete: boolean;
  }> {
    if (!obligationIds.length || (!query.consumer_id && !allConsumers)) return { subjects: [], complete: true };
    const result = await client.query<
      QueryResultRow & { receipt_kind: string; subject_id: string; consumer_id: string }
    >(
      `SELECT tombstone.receipt_kind, tombstone.subject_id, tombstone.consumer_id
         FROM adcp_reporting_receipt_tombstones tombstone
        WHERE tombstone.account_id = $1 AND ($2::text IS NULL OR tombstone.consumer_id = $2)
          AND tombstone.status = 'accepted' AND tombstone.was_current
          -- A conclusion still has a place in time. Applying every accepted
          -- tombstone regardless of when its receipt was filed let a
          -- historical projection settle a subject on an acceptance that had
          -- not happened yet at its cutoff. Rows written before the column
          -- existed fall back to pruned_at, which is never earlier, so the
          -- fallback can only withhold a conclusion, never invent one.
          AND ($5::timestamptz IS NULL
               OR COALESCE(tombstone.subject_recorded_at, tombstone.pruned_at) <= $5::timestamptz)
          AND ((tombstone.receipt_kind = 'revision' AND EXISTS (
                  SELECT 1 FROM adcp_reporting_revisions revision
                   WHERE revision.revision_id = tombstone.subject_id
                     AND revision.obligation_id = ANY($3::text[])))
            OR (tombstone.receipt_kind = 'adjustment' AND EXISTS (
                  SELECT 1 FROM adcp_reporting_adjustments adjustment
                   WHERE adjustment.adjustment_id = tombstone.subject_id
                     AND adjustment.obligation_id = ANY($3::text[]))))
        LIMIT $4`,
      [
        query.account_id,
        allConsumers ? null : query.consumer_id,
        obligationIds,
        MAX_SNAPSHOT_ITEMS + 1,
        ledgerAsOf ?? null,
      ]
    );
    // Silently returning a truncated conclusion set is the one failure mode
    // worse than returning none: every subject beyond the cut reads as never
    // settled, so retention reopens it. Say so instead, and let the caller
    // refuse to call the obligation reconciled.
    const complete = result.rows.length <= MAX_SNAPSHOT_ITEMS;
    return {
      complete,
      subjects: result.rows.slice(0, MAX_SNAPSHOT_ITEMS).map(row => ({
        kind: row.receipt_kind === 'adjustment' ? ('adjustment' as const) : ('revision' as const),
        subjectId: row.subject_id,
        // Carried through deliberately. An acceptance belongs to the consumer
        // that gave it, so a lifecycle fold that runs per consumer must not
        // let A's pruned acceptance settle the obligation on B's behalf.
        consumerId: row.consumer_id,
      })),
    };
  }

  private async managedTablesInstalled(client: ReportingPgClient): Promise<boolean> {
    const result = await client.query<QueryResultRow & { ready: boolean }>(
      `SELECT to_regclass('adcp_reporting_managed_bindings') IS NOT NULL
          AND to_regclass('adcp_reporting_materializations') IS NOT NULL
          AND to_regclass('adcp_reporting_receipts') IS NOT NULL AS ready`
    );
    return result.rows[0]?.ready === true;
  }

  private async listManagedChangedObligationIds(
    client: ReportingPgClient,
    query: ReportingLedgerSnapshotQueryV1,
    ledgerAsOf: string,
    changesAfter: string
  ): Promise<Set<string>> {
    const result = await client.query<QueryResultRow & { obligation_id: string }>(
      `SELECT DISTINCT changed.obligation_id FROM (
         SELECT materialization.obligation_id
           FROM adcp_reporting_materializations materialization
          WHERE materialization.account_id = $1
            AND GREATEST(materialization.recorded_at, materialization.changed_at) > $3
            AND GREATEST(materialization.recorded_at, materialization.changed_at) <= $2
         UNION ALL
         SELECT COALESCE(revision.obligation_id, adjustment.obligation_id) AS obligation_id
           FROM adcp_reporting_receipts receipt
      LEFT JOIN adcp_reporting_revisions revision
             ON receipt.receipt_kind = 'revision' AND revision.revision_id = receipt.subject_id
      LEFT JOIN adcp_reporting_adjustments adjustment
             ON receipt.receipt_kind = 'adjustment' AND adjustment.adjustment_id = receipt.subject_id
          WHERE receipt.account_id = $1 AND receipt.consumer_id = $4
            AND receipt.recorded_at > $3 AND receipt.recorded_at <= $2
         UNION ALL
         SELECT obligation.obligation_id
           FROM adcp_reporting_destination_authorizations authz
           JOIN adcp_reporting_managed_bindings binding
             ON binding.account_id = authz.account_id
            AND binding.destination_ref = authz.destination_ref
            AND binding.authorization_generation = authz.generation
           JOIN adcp_reporting_obligations obligation ON obligation.configuration_id = binding.configuration_id
          WHERE authz.account_id = $1 AND authz.revoked_at IS NOT NULL
            AND authz.changed_at > $3 AND authz.changed_at <= $2
       ) changed WHERE changed.obligation_id IS NOT NULL`,
      [query.account_id, ledgerAsOf, changesAfter, query.consumer_id ?? null]
    );
    return new Set(result.rows.map(row => row.obligation_id));
  }

  private async listSnapshotManagedBindings(
    client: ReportingPgClient,
    configurationIds: string[]
  ): Promise<ReportingManagedDeliveryBindingV1[]> {
    if (!configurationIds.length) return [];
    const result = await client.query<JsonRow<ReportingManagedDeliveryBindingV1>>(
      `SELECT data FROM adcp_reporting_managed_bindings
        WHERE configuration_id = ANY($1::text[]) ORDER BY configuration_id`,
      [configurationIds]
    );
    return result.rows.map(row => row.data);
  }

  private async listSnapshotMaterializations(
    client: ReportingPgClient,
    obligationIds: string[],
    ledgerAsOf: string,
    changesAfter?: string
  ): Promise<ReportingMaterialization[]> {
    if (!obligationIds.length) return [];
    const result = await client.query<JsonRow<ReportingMaterialization>>(
      `SELECT data FROM adcp_reporting_materializations
        WHERE obligation_id = ANY($1::text[])
          AND recorded_at <= $2
          AND ($3::timestamptz IS NULL OR GREATEST(recorded_at, changed_at) > $3)
        ORDER BY obligation_id, attempt, materialization_id
        LIMIT $4`,
      [obligationIds, ledgerAsOf, changesAfter ?? null, MAX_SNAPSHOT_ITEMS + 1]
    );
    return result.rows.map(row => row.data);
  }

  private async listSnapshotMaterializationProjection(
    client: ReportingPgClient,
    obligationIds: string[],
    ledgerAsOf: string
  ): Promise<ReportingMaterialization[]> {
    if (!obligationIds.length) return [];
    const result = await client.query<JsonRow<ReportingMaterialization> & { revoked_at: Date | null }>(
      `SELECT materialization.data, authz.revoked_at
         FROM adcp_reporting_materializations materialization
         JOIN adcp_reporting_destination_authorizations authz
           ON authz.account_id = materialization.account_id
          AND authz.destination_ref = materialization.destination_ref
          AND authz.generation = materialization.authorization_generation
        WHERE materialization.obligation_id = ANY($1::text[])
          AND materialization.recorded_at <= $2
        ORDER BY materialization.obligation_id, materialization.attempt, materialization.materialization_id
        LIMIT $3`,
      [obligationIds, ledgerAsOf, MAX_SNAPSHOT_ITEMS + 1]
    );
    return result.rows.map(row => {
      if (!row.revoked_at || (row.data.status !== 'available' && row.data.status !== 'delivered')) return row.data;
      return {
        ...row.data,
        status: 'failed',
        failed_at: row.revoked_at.toISOString(),
        failure_code: 'AUTHORIZATION_REVOKED',
      };
    });
  }

  private async listSnapshotReceipts(
    client: ReportingPgClient,
    query: ReportingLedgerSnapshotQueryV1,
    obligationIds: string[],
    ledgerAsOf: string,
    changesAfter: string | undefined,
    kind: 'revision'
  ): Promise<ReportingReceipt[]>;
  private async listSnapshotReceipts(
    client: ReportingPgClient,
    query: ReportingLedgerSnapshotQueryV1,
    obligationIds: string[],
    ledgerAsOf: string,
    changesAfter: string | undefined,
    kind: 'adjustment'
  ): Promise<ReportingAdjustmentReceipt[]>;
  private async listSnapshotReceipts(
    client: ReportingPgClient,
    query: ReportingLedgerSnapshotQueryV1,
    obligationIds: string[],
    ledgerAsOf: string,
    changesAfter: string | undefined,
    kind: 'revision' | 'adjustment'
  ): Promise<Array<ReportingReceipt | ReportingAdjustmentReceipt>> {
    if (!obligationIds.length || !query.consumer_id) return [];
    const join =
      kind === 'revision'
        ? 'JOIN adcp_reporting_revisions subject ON subject.revision_id = receipt.subject_id'
        : 'JOIN adcp_reporting_adjustments subject ON subject.adjustment_id = receipt.subject_id';
    const result = await client.query<JsonRow<ReportingReceipt | ReportingAdjustmentReceipt>>(
      `SELECT receipt.data FROM adcp_reporting_receipts receipt
        ${join}
        WHERE receipt.account_id = $1 AND receipt.consumer_id = $2
          AND receipt.receipt_kind = $3 AND subject.obligation_id = ANY($4::text[])
          AND receipt.recorded_at <= $5
          AND ($6::timestamptz IS NULL OR receipt.recorded_at > $6)
        ORDER BY subject.obligation_id, receipt.recorded_at, receipt.reporting_receipt_id
        LIMIT $7`,
      [
        query.account_id,
        query.consumer_id,
        kind,
        obligationIds,
        ledgerAsOf,
        changesAfter ?? null,
        MAX_SNAPSHOT_ITEMS + 1,
      ]
    );
    return result.rows.map(row => row.data);
  }

  private async one<T>(sql: string, params: unknown[]): Promise<T | null> {
    const result = await this.query<JsonRow<T>>(sql, params);
    return result.rows[0] ? clone(result.rows[0].data) : null;
  }

  private async putImmutable<T>(
    insertSql: string,
    insertParams: unknown[],
    readSql: string,
    readParams: unknown[],
    proposed: T,
    fingerprint: (value: T) => string,
    advisoryLock?: string,
    leaseFence?: { obligationId: string; owner: string; generation: number },
    /**
     * Narrow cutover escape hatch for a durable row written by an older SDK
     * that could not emit a field this build now emits. It must accept only the
     * exact additive difference and nothing else; the stored row is still the
     * value returned, so a tolerated replay never rewrites history.
     */
    legacyReplayEquivalent?: (stored: T, proposed: T) => boolean,
    onInserted?: (transaction: ReportingLedgerTransactionV1, value: T) => Promise<void>,
    producerLockWait = false,
    missingError?: () => Error
  ): Promise<{ inserted: boolean; value: T }> {
    return this.transaction(
      async client => {
        const inserted = await client.query<JsonRow<T>>(insertSql, insertParams);
        const value = inserted.rows[0]?.data ?? (await client.query<JsonRow<T>>(readSql, readParams)).rows[0]?.data;
        if (!value) {
          if (leaseFence) {
            const lease = await client.query(
              `SELECT 1 FROM adcp_reporting_obligations
                WHERE obligation_id = $1 AND lease_owner = $2 AND lease_generation = $3
                  AND lease_expires_at > clock_timestamp()`,
              [leaseFence.obligationId, leaseFence.owner, leaseFence.generation]
            );
            if (lease.rowCount === 1) throw new ReportingLedgerContinuityError();
            throw new ReportingLedgerLeaseLostError();
          }
          throw missingError?.() ?? new Error('Immutable reporting ledger replay could not be resolved');
        }
        if (fingerprint(value) !== fingerprint(proposed) && !legacyReplayEquivalent?.(value, proposed)) {
          throw new Error('Immutable reporting ledger identity names different content');
        }
        if (inserted.rowCount === 1) await onInserted?.(client, clone(value));
        return { inserted: inserted.rowCount === 1, value: clone(value) };
      },
      {
        preBeginAdvisoryLock: advisoryLock,
        ...(producerLockWait ? { lockWaitMilliseconds: this.producerLockTimeoutMilliseconds } : {}),
      }
    );
  }

  private async accountLockForObligation(obligationId: string): Promise<string> {
    const result = await this.query<QueryResultRow & { account_id: string }>(
      'SELECT account_id FROM adcp_reporting_obligations WHERE obligation_id = $1',
      [obligationId]
    );
    const accountId = result.rows[0]?.account_id;
    if (!accountId) throw new Error('Reporting obligation is unavailable');
    return accountLock(accountId);
  }

  private async accountLockForIssue(issueId: string): Promise<string | null> {
    const result = await this.query<QueryResultRow & { obligation_id: string }>(
      'SELECT obligation_id FROM adcp_reporting_issues WHERE issue_id = $1',
      [issueId]
    );
    return result.rows[0]?.obligation_id ? this.accountLockForObligation(result.rows[0].obligation_id) : null;
  }

  private async accountLockForTransition(transitionId: string): Promise<string | null> {
    const result = await this.query<QueryResultRow & { obligation_id: string }>(
      'SELECT obligation_id FROM adcp_reporting_transitions WHERE transition_id = $1',
      [transitionId]
    );
    return result.rows[0]?.obligation_id ? this.accountLockForObligation(result.rows[0].obligation_id) : null;
  }

  private async transaction<T>(
    work: (client: ReportingPgClient) => Promise<T>,
    options: {
      isolation?: 'READ COMMITTED' | 'REPEATABLE READ';
      readOnly?: boolean;
      preBeginAdvisoryLock?: string;
      lockWaitMilliseconds?: number;
    } = {}
  ): Promise<T> {
    let client: ReportingPgClient;
    try {
      client = await this.pool.connect();
    } catch (cause) {
      throw new Error('PostgresReportingLedgerStore database connection failed', { cause });
    }
    let releaseError: Error | undefined;
    let transactionStarted = false;
    let advisoryLockAcquired = false;
    let lockTimeoutSet = false;
    let previousTimeouts: { lock_timeout: string; statement_timeout: string } | undefined;
    try {
      if (options.preBeginAdvisoryLock) {
        if (options.lockWaitMilliseconds !== undefined) {
          const settings = await client.query<QueryResultRow & { lock_timeout: string; statement_timeout: string }>(
            "SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout"
          );
          previousTimeouts = settings.rows[0]!;
          await client.query(
            "SELECT set_config('lock_timeout', $1, false), set_config('statement_timeout', '0', false)",
            [`${options.lockWaitMilliseconds}ms`]
          );
        } else {
          await client.query("SET lock_timeout = '5s'");
        }
        lockTimeoutSet = true;
        await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [options.preBeginAdvisoryLock]);
        advisoryLockAcquired = true;
        if (previousTimeouts) {
          await client.query(
            "SELECT set_config('lock_timeout', $1, false), set_config('statement_timeout', $2, false)",
            [previousTimeouts.lock_timeout, previousTimeouts.statement_timeout]
          );
        } else {
          await client.query('RESET lock_timeout');
        }
        lockTimeoutSet = false;
      }
      await client.query(
        `BEGIN ISOLATION LEVEL ${options.isolation ?? 'READ COMMITTED'}${options.readOnly ? ' READ ONLY' : ''}`
      );
      transactionStarted = true;
      const result = await work(client);
      await client.query('COMMIT');
      transactionStarted = false;
      return result;
    } catch (error) {
      if (transactionStarted) {
        try {
          await client.query('ROLLBACK');
          transactionStarted = false;
        } catch (rollbackCause) {
          // Preserve the operation error; a failed connection cannot reliably roll back.
          releaseError = rollbackCause instanceof Error ? rollbackCause : new Error('Reporting ledger rollback failed');
        }
      }
      if (
        error instanceof ReportingLedgerLeaseLostError ||
        error instanceof ReportingLedgerContinuityError ||
        error instanceof ReportingLedgerIssueIntegrityError ||
        error instanceof ReportingLedgerPeriodRetiredError ||
        error instanceof ReportingLedgerPlanningEndedError ||
        error instanceof ReportingLedgerSnapshotUnavailableError ||
        error instanceof ReportingConfigurationGenerationChangedError ||
        error instanceof ReportingConfigurationPlanningEndConflictError ||
        isReportingLedgerCapacityError(error) ||
        error instanceof ReportingConsumerStatusConflictError ||
        isReportingRowStoreError(error)
      ) {
        throw error;
      }
      if (
        options.lockWaitMilliseconds !== undefined &&
        !advisoryLockAcquired &&
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '55P03'
      ) {
        throw new ReportingProducerLockContentionError('Reporting account publication lock is contended', {
          cause: error,
        });
      }
      throw new Error('PostgresReportingLedgerStore transaction failed', { cause: error });
    } finally {
      if (lockTimeoutSet) {
        try {
          if (previousTimeouts) {
            await client.query(
              "SELECT set_config('lock_timeout', $1, false), set_config('statement_timeout', $2, false)",
              [previousTimeouts.lock_timeout, previousTimeouts.statement_timeout]
            );
          } else {
            await client.query('RESET lock_timeout');
          }
        } catch (resetCause) {
          releaseError =
            resetCause instanceof Error ? resetCause : new Error('Reporting ledger lock timeout reset failed');
        }
      }
      if (options.preBeginAdvisoryLock && advisoryLockAcquired) {
        try {
          await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [options.preBeginAdvisoryLock]);
        } catch (unlockCause) {
          releaseError = unlockCause instanceof Error ? unlockCause : new Error('Reporting ledger unlock failed');
        }
      }
      client.release(releaseError);
    }
  }

  private async query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
    queryable: ReportingPgPool | ReportingPgClient = this.pool
  ) {
    try {
      return await queryable.query<T>(sql, params);
    } catch (cause) {
      throw new Error('PostgresReportingLedgerStore database operation failed', { cause });
    }
  }
}

const configurationScopeContext = new AsyncLocalStorage<ConfigurationScopeSession>();
const callerConfigurationTransactions = new WeakSet<object>();
const CONFIGURATION_TIMEOUT_MAX_MILLISECONDS = 2_147_483_647;
const CONFIGURATION_EXCLUDED_FIELDS = [
  'historyStart',
  'historyStartOrdinal',
  'planningEnd',
  'subscription',
  'owedSet',
] as const;

function rejectedConfigurationOperation<Value>(cause: unknown): Promise<Value> {
  const rejected = Promise.reject<Value>(cause);
  void rejected.catch(() => undefined);
  return rejected;
}

function freezeConfigurationEvidence<Value>(value: Value): Value {
  const detached = clone(value);
  const freeze = (entry: unknown): void => {
    if (entry === null || typeof entry !== 'object' || Object.isFrozen(entry)) return;
    Object.freeze(entry);
    for (const child of Object.values(entry)) freeze(child);
  };
  freeze(detached);
  return detached;
}

function configurationIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') && isWellFormedUnicodeString(value);
}

function compareConfigurationIdentifiers(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function configurationCommand(result: unknown): string | undefined {
  try {
    return isRecord(result) && typeof result.command === 'string' ? result.command : undefined;
  } catch {
    return undefined;
  }
}

function configurationColumns(): string {
  return `configuration_id, account_id, delivery_config_id, delivery_config_version,
          subscription_key, semantic_fingerprint,
          ${rfc3339Microseconds('history_start')} AS history_start,
          ${rfc3339Milliseconds('planning_end')} AS planning_end,
          ${rfc3339Microseconds('created_at')} AS created_at, data`;
}

type ConfigurationSql = Pick<ReportingPgClient, 'query'>;

async function insertConfiguration<Row extends QueryResultRow>(
  client: ConfigurationSql,
  configuration: ReportingLedgerConfigurationV1,
  subscriptionKey: string,
  columns: string
): Promise<ReportingPgResult<Row>> {
  return client.query<Row>(
    `INSERT INTO adcp_reporting_configurations
           (configuration_id, account_id, delivery_config_id, delivery_config_version,
            semantic_fingerprint, data, created_at, history_start, planning_end, subscription_key)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, clock_timestamp(), $7, $8, $9)
         ON CONFLICT DO NOTHING RETURNING ${columns}`,
    [
      configuration.configurationId,
      configuration.account.account_id,
      configuration.delivery_config_id,
      configuration.delivery_config_version,
      configuration.semanticFingerprint,
      JSON.stringify(configuration),
      configuration.historyStart ?? null,
      configuration.planningEnd ?? null,
      subscriptionKey,
    ]
  );
}

async function findConfigurationGeneration<Row extends QueryResultRow>(
  client: ConfigurationSql,
  configuration: ReportingLedgerConfigurationV1,
  subscriptionKey: string,
  columns: string,
  lock = false
): Promise<ReportingPgResult<Row>> {
  return client.query<Row>(
    `SELECT ${columns} FROM adcp_reporting_configurations
              WHERE account_id = $1 AND delivery_config_id = $2 AND delivery_config_version = $3
                AND subscription_key = $4${lock ? '\n              FOR UPDATE' : ''}`,
    [
      configuration.account.account_id,
      configuration.delivery_config_id,
      configuration.delivery_config_version,
      subscriptionKey,
    ]
  );
}

function captureConfigurationInsert(
  input: ConfigurationInsertV1,
  accountId: string,
  families: readonly string[]
): ConfigurationInsertV1 {
  if (!isRecord(input) || CONFIGURATION_EXCLUDED_FIELDS.some(field => field in input)) {
    throw new TypeError('Configuration scope excludes lifecycle, subscription and owed-set fields');
  }
  const captured = JSON.parse(JSON.stringify(clone(input))) as ConfigurationInsertV1;
  if (
    !configurationIdentifier(captured.configurationId) ||
    captured.account?.account_id !== accountId ||
    !families.includes(captured.delivery_config_id) ||
    !Number.isSafeInteger(captured.delivery_config_version) ||
    !configurationIdentifier(captured.semanticFingerprint)
  ) {
    throw new TypeError('Configuration insert is outside the fixed account/family scope or has invalid identity');
  }
  return freezeConfigurationEvidence(captured);
}

class CallerConfigurationTransactionSession {
  private readonly accounts: readonly { accountId: string; deliveryConfigIds: readonly string[] }[];
  private readonly familiesByAccount: ReadonlyMap<string, readonly string[]>;
  private readonly authorizedFamilies = new Set<string>();
  private readonly requiredObservations = new Set<{ observed: boolean }>();
  private operations: Promise<void> = Promise.resolve();
  private active = false;
  private capabilityActive = false;
  private failure?: { cause: unknown };

  constructor(
    private readonly transaction: ReportingPgTransaction,
    request: CallerConfigurationTransactionRequestV1
  ) {
    if (!transaction || typeof transaction.query !== 'function') {
      throw new TypeError('Caller configuration transaction requires an active PostgreSQL client');
    }
    if (!request || !Array.isArray(request.accounts) || !request.accounts.length) {
      throw new TypeError('Caller configuration transaction requires a nonempty fixed account set');
    }
    const accounts = request.accounts.map(scope => {
      if (!scope || !configurationIdentifier(scope.accountId)) throw new TypeError('Invalid configuration account');
      if (!Array.isArray(scope.deliveryConfigIds) || !scope.deliveryConfigIds.length) {
        throw new TypeError('Caller configuration transaction requires a nonempty fixed family set');
      }
      const families = [...scope.deliveryConfigIds];
      if (families.some(family => !configurationIdentifier(family)) || new Set(families).size !== families.length) {
        throw new TypeError('Caller configuration transaction families must be distinct nonempty identifiers');
      }
      return {
        accountId: scope.accountId,
        deliveryConfigIds: Object.freeze(families.sort(compareConfigurationIdentifiers)),
      };
    });
    if (new Set(accounts.map(scope => scope.accountId)).size !== accounts.length) {
      throw new TypeError('Caller configuration transaction accounts must be distinct');
    }
    this.accounts = Object.freeze(
      accounts.sort((left, right) => compareConfigurationIdentifiers(left.accountId, right.accountId))
    );
    this.familiesByAccount = new Map(this.accounts.map(scope => [scope.accountId, scope.deliveryConfigIds]));
  }

  private async query<Row extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]) {
    if (!this.active) throw new Error('Caller configuration transaction capability is inactive');
    return this.transaction.query<Row>(sql, values);
  }

  private invoke<Value>(capture: () => () => Promise<Value>, requireObservation = false): Promise<Value> {
    if (!this.capabilityActive || this.failure) {
      return Promise.reject(
        this.failure?.cause ?? new Error('Caller configuration transaction capability is inactive')
      );
    }
    let work: () => Promise<Value>;
    try {
      work = capture();
    } catch (cause) {
      this.failure ??= { cause };
      return rejectedConfigurationOperation(cause);
    }
    const operation = this.operations.then(work);
    this.operations = operation.then(
      () => undefined,
      cause => {
        this.failure ??= { cause };
      }
    );
    if (!requireObservation) return operation;
    const observation = { observed: false };
    this.requiredObservations.add(observation);
    return {
      then: (onfulfilled, onrejected) => {
        if (typeof onfulfilled === 'function') observation.observed = true;
        return operation.then(onfulfilled, onrejected);
      },
      catch: onrejected => operation.catch(onrejected),
      finally: onfinally => operation.finally(onfinally),
      [Symbol.toStringTag]: 'Promise',
    } as Promise<Value>;
  }

  private assertFamily(accountId: string, deliveryConfigId: string): void {
    if (
      !configurationIdentifier(accountId) ||
      !configurationIdentifier(deliveryConfigId) ||
      !this.familiesByAccount.get(accountId)?.includes(deliveryConfigId)
    ) {
      throw new TypeError('Configuration operation is outside the fixed family set');
    }
  }

  private captureAuthorization(
    input: ConfigurationPlanningProjectionAuthorizationV1
  ): ConfigurationPlanningProjectionAuthorizationV1 {
    if (
      !isRecord(input) ||
      !configurationIdentifier(input.accountId) ||
      !configurationIdentifier(input.projectionId) ||
      !configurationIdentifier(input.fenceRevision) ||
      !this.familiesByAccount.has(input.accountId)
    ) {
      throw new TypeError('Invalid reporting projection authorization');
    }
    return freezeConfigurationEvidence({
      accountId: input.accountId,
      projectionId: input.projectionId,
      fenceRevision: input.fenceRevision,
    });
  }

  private capturePlanningEnd(
    input: ConfigurationPlanningEndInputV1 | ConfigurationPlanningEndAmendmentInputV1,
    amendment: boolean
  ): ConfigurationPlanningEndInputV1 | ConfigurationPlanningEndAmendmentInputV1 {
    const authorization = this.captureAuthorization(input);
    if (!configurationIdentifier(input.configurationId)) {
      throw new TypeError('Invalid reporting configuration identity');
    }
    const hasExpectedGeneration = Object.hasOwn(input, 'expectedFamilyConfigurationId');
    const hasExpectedPlanningEnd = Object.hasOwn(input, 'expectedPlanningEnd');
    if (
      (amendment && (!hasExpectedGeneration || !hasExpectedPlanningEnd)) ||
      (!amendment && (hasExpectedGeneration || hasExpectedPlanningEnd))
    ) {
      throw new TypeError(
        amendment
          ? 'Reporting planning amendment requires expected generation and planning cap'
          : 'Reporting planning end does not accept amendment expectations'
      );
    }
    if (
      amendment &&
      (!configurationIdentifier((input as ConfigurationPlanningEndAmendmentInputV1).expectedFamilyConfigurationId) ||
        ((input as ConfigurationPlanningEndAmendmentInputV1).expectedPlanningEnd !== null &&
          typeof (input as ConfigurationPlanningEndAmendmentInputV1).expectedPlanningEnd !== 'string'))
    ) {
      throw new TypeError('Invalid reporting planning amendment expectations');
    }
    return freezeConfigurationEvidence({ ...input, ...authorization });
  }

  private async read(accountId: string): Promise<readonly ConfigurationRecordV1[]> {
    const families = this.familiesByAccount.get(accountId);
    if (!families) throw new TypeError('Configuration read is outside the fixed account set');
    const result = await this.query<ConfigurationRecordV1 & QueryResultRow>(
      `SELECT ${configurationColumns()} FROM adcp_reporting_configurations
        WHERE account_id = $1 AND delivery_config_id = ANY($2::text[])
        ORDER BY delivery_config_id COLLATE "C", delivery_config_version,
                 subscription_key COLLATE "C", configuration_id COLLATE "C"
        FOR UPDATE`,
      [accountId, families]
    );
    for (const record of result.rows) {
      const planningEnd = record.data.planningEnd;
      const consistent =
        planningEnd === undefined
          ? record.planning_end === null
          : ReportingInstantV1Schema.safeParse(planningEnd).success &&
            record.planning_end !== null &&
            compareReportingInstants(planningEnd, record.planning_end) === 0;
      if (!consistent) throw new Error('Reporting configuration planning end storage is inconsistent');
    }
    return freezeConfigurationEvidence(result.rows);
  }

  private currentFamilyRecord(
    records: readonly ConfigurationRecordV1[],
    accountId: string,
    deliveryConfigId: string
  ): ConfigurationRecordV1 | undefined {
    const family = records.filter(
      record => record.delivery_config_id === deliveryConfigId && record.subscription_key === ''
    );
    const byVersion = [...family]
      .sort(
        (left, right) =>
          left.delivery_config_version - right.delivery_config_version ||
          compareConfigurationIdentifiers(left.configuration_id, right.configuration_id)
      )
      .at(-1);
    const byOwnership = [...family]
      .sort(
        (left, right) =>
          Date.parse(left.data.installedAt) - Date.parse(right.data.installedAt) ||
          left.delivery_config_version - right.delivery_config_version ||
          compareConfigurationIdentifiers(left.configuration_id, right.configuration_id)
      )
      .at(-1);
    if (byVersion?.configuration_id !== byOwnership?.configuration_id) {
      throw new ReportingConfigurationGenerationChangedError({
        accountId,
        configurationId: byVersion?.configuration_id ?? byOwnership?.configuration_id ?? 'absent',
      });
    }
    return byVersion;
  }

  private async insert(input: ConfigurationInsertV1, authorization: ConfigurationPlanningProjectionAuthorizationV1) {
    const configuration = input;
    await this.authorize(authorization, configuration.delivery_config_id);
    const records = await this.read(authorization.accountId);
    const current = this.currentFamilyRecord(records, authorization.accountId, configuration.delivery_config_id);
    const existing = records.find(record => record.configuration_id === configuration.configurationId);
    if (
      !existing &&
      current &&
      (configuration.delivery_config_version <= current.delivery_config_version ||
        Date.parse(configuration.installedAt) < Date.parse(current.data.installedAt))
    ) {
      throw new Error('Reporting configuration version cannot regress');
    }
    const sql: ConfigurationSql = {
      query: <Row extends QueryResultRow>(text: string, values?: unknown[]) => this.query<Row>(text, values),
    };
    const inserted = await insertConfiguration<ConfigurationRecordV1 & QueryResultRow>(
      sql,
      configuration,
      '',
      configurationColumns()
    );
    const found = inserted.rows.length
      ? inserted
      : await findConfigurationGeneration<ConfigurationRecordV1 & QueryResultRow>(
          sql,
          configuration,
          '',
          configurationColumns(),
          true
        );
    const record = found.rows[0];
    const { planningEnd: recordedPlanningEnd, ...recordedImmutableData } =
      record?.data ?? ({} as Partial<ReportingLedgerConfigurationV1>);
    const planningEndMatches =
      record?.planning_end === null
        ? recordedPlanningEnd === undefined
        : typeof recordedPlanningEnd === 'string' &&
          compareReportingInstants(recordedPlanningEnd, record?.planning_end ?? '') === 0;
    if (
      found.rows.length !== 1 ||
      !record ||
      typeof record.created_at !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(record.created_at) ||
      !planningEndMatches ||
      !isDeepStrictEqual(recordedImmutableData, configuration) ||
      !isDeepStrictEqual(record, {
        configuration_id: configuration.configurationId,
        account_id: authorization.accountId,
        delivery_config_id: configuration.delivery_config_id,
        delivery_config_version: configuration.delivery_config_version,
        subscription_key: '',
        semantic_fingerprint: configuration.semanticFingerprint,
        history_start: null,
        planning_end: record.planning_end,
        created_at: record.created_at,
        data: record.data,
      })
    ) {
      throw new Error('Immutable reporting configuration identity names different complete content');
    }
    return { inserted: inserted.rowCount === 1, record: freezeConfigurationEvidence(record) };
  }

  private normalizeProjection(input: ConfigurationPlanningProjectionInputV1) {
    if (!configurationIdentifier(input.accountId)) throw new TypeError('Invalid reporting projection account');
    if (!configurationIdentifier(input.projectionId)) throw new TypeError('Invalid reporting projection identity');
    if (!Array.isArray(input.families) || !input.families.length) {
      throw new TypeError('Reporting planning projection requires a nonempty family set');
    }
    const families = input.families
      .map(family => {
        this.assertFamily(input.accountId, family.deliveryConfigId);
        if (family.expectedConfigurationId !== undefined && !configurationIdentifier(family.expectedConfigurationId)) {
          throw new TypeError('Invalid reporting projection configuration identity');
        }
        if (Object.hasOwn(family, 'expectedPlanningEnd') && family.expectedConfigurationId === undefined) {
          throw new TypeError('A reporting projection planning cap requires an expected configuration');
        }
        const expectedPlanningEnd =
          typeof family.expectedPlanningEnd === 'string'
            ? new Date(ReportingInstantV1Schema.parse(family.expectedPlanningEnd)).toISOString()
            : family.expectedPlanningEnd;
        return {
          deliveryConfigId: family.deliveryConfigId,
          ...(family.expectedConfigurationId === undefined
            ? {}
            : { expectedConfigurationId: family.expectedConfigurationId }),
          ...(Object.hasOwn(family, 'expectedPlanningEnd') ? { expectedPlanningEnd } : {}),
        };
      })
      .sort((left, right) => compareConfigurationIdentifiers(left.deliveryConfigId, right.deliveryConfigId));
    if (new Set(families.map(family => family.deliveryConfigId)).size !== families.length) {
      throw new TypeError('Reporting planning projection families must be distinct');
    }
    const fenceRevision = `sha256:${createHash('sha256')
      .update(canonicalJsonV1([input.accountId, input.projectionId, families]))
      .digest('hex')}`;
    return freezeConfigurationEvidence({
      accountId: input.accountId,
      projectionId: input.projectionId,
      families,
      fenceRevision,
    });
  }

  private async projectionRows(accountId: string, projectionId: string) {
    const result = await this.query<{
      delivery_config_id: string;
      fence_revision: string;
      expected_configuration_id: string | null;
      planning_end_expected: boolean;
      expected_planning_end: string | null;
    }>(
      `SELECT delivery_config_id, fence_revision, expected_configuration_id, planning_end_expected,
              ${rfc3339Milliseconds('expected_planning_end')} AS expected_planning_end
         FROM adcp_reporting_configuration_projection_fences
        WHERE account_id = $1 AND projection_id = $2
        ORDER BY delivery_config_id COLLATE "C"
        FOR UPDATE`,
      [accountId, projectionId]
    );
    for (const row of result.rows) this.assertFamily(accountId, row.delivery_config_id);
    return result;
  }

  private async recordPlanningProjection(
    normalized: ReturnType<CallerConfigurationTransactionSession['normalizeProjection']>
  ) {
    const existing = await this.projectionRows(normalized.accountId, normalized.projectionId);
    if (existing.rows.length) {
      const retained = existing.rows.map(row => ({
        deliveryConfigId: row.delivery_config_id,
        ...(row.expected_configuration_id === null ? {} : { expectedConfigurationId: row.expected_configuration_id }),
        ...(row.planning_end_expected
          ? {
              expectedPlanningEnd:
                row.expected_planning_end === null ? null : new Date(row.expected_planning_end).toISOString(),
            }
          : {}),
      }));
      if (
        existing.rows.some(row => row.fence_revision !== normalized.fenceRevision) ||
        !isDeepStrictEqual(retained, normalized.families)
      ) {
        throw new ReportingConfigurationPlanningProjectionConflictError({
          accountId: normalized.accountId,
          deliveryConfigId: normalized.families[0]!.deliveryConfigId,
          projectionId: normalized.projectionId,
        });
      }
      return { inserted: false, fenceRevision: normalized.fenceRevision };
    }
    for (const family of normalized.families) {
      await this.query(
        `INSERT INTO adcp_reporting_configuration_projection_fences
           (account_id, delivery_config_id, projection_id, fence_revision, expected_configuration_id,
            planning_end_expected, expected_planning_end)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          normalized.accountId,
          family.deliveryConfigId,
          normalized.projectionId,
          normalized.fenceRevision,
          family.expectedConfigurationId ?? null,
          Object.hasOwn(family, 'expectedPlanningEnd'),
          family.expectedPlanningEnd ?? null,
        ]
      );
    }
    return { inserted: true, fenceRevision: normalized.fenceRevision };
  }

  private async authorize(
    authorization: ConfigurationPlanningProjectionAuthorizationV1,
    deliveryConfigId: string
  ): Promise<void> {
    this.assertFamily(authorization.accountId, deliveryConfigId);
    const rows = await this.projectionRows(authorization.accountId, authorization.projectionId);
    const fence = rows.rows.find(row => row.delivery_config_id === deliveryConfigId);
    if (!fence || rows.rows.some(row => row.fence_revision !== authorization.fenceRevision)) {
      throw new ReportingConfigurationPlanningProjectionConflictError({
        accountId: authorization.accountId,
        deliveryConfigId,
        projectionId: authorization.projectionId,
      });
    }
    const authorizationKey = JSON.stringify([
      authorization.accountId,
      deliveryConfigId,
      authorization.projectionId,
      authorization.fenceRevision,
    ]);
    if (this.authorizedFamilies.has(authorizationKey)) return;
    const records = await this.read(authorization.accountId);
    const current = this.currentFamilyRecord(records, authorization.accountId, deliveryConfigId);
    if (
      (fence.expected_configuration_id === null && current !== undefined) ||
      (fence.expected_configuration_id !== null && current?.configuration_id !== fence.expected_configuration_id)
    ) {
      throw new ReportingConfigurationGenerationChangedError({
        accountId: authorization.accountId,
        configurationId: fence.expected_configuration_id ?? 'absent',
      });
    }
    if (
      fence.planning_end_expected &&
      (current?.planning_end === null
        ? fence.expected_planning_end !== null
        : current?.planning_end !== fence.expected_planning_end)
    ) {
      throw new ReportingConfigurationPlanningEndConflictError({
        accountId: authorization.accountId,
        configurationId: fence.expected_configuration_id!,
      });
    }
    this.authorizedFamilies.add(authorizationKey);
  }

  private async completePlanningProjection(input: ConfigurationPlanningProjectionAuthorizationV1) {
    if (!this.familiesByAccount.has(input.accountId)) {
      throw new TypeError('Configuration operation is outside the fixed account set');
    }
    const existing = await this.projectionRows(input.accountId, input.projectionId);
    if (!existing.rows.length) {
      throw new ReportingConfigurationPlanningProjectionConflictError({
        accountId: input.accountId,
        deliveryConfigId: this.familiesByAccount.get(input.accountId)![0]!,
        projectionId: input.projectionId,
      });
    }
    if (existing.rows.some(row => row.fence_revision !== input.fenceRevision)) {
      throw new ReportingConfigurationPlanningProjectionConflictError({
        accountId: input.accountId,
        deliveryConfigId: existing.rows[0]!.delivery_config_id,
        projectionId: input.projectionId,
      });
    }
    const removed = await this.query(
      `DELETE FROM adcp_reporting_configuration_projection_fences
        WHERE account_id = $1 AND projection_id = $2 AND fence_revision = $3`,
      [input.accountId, input.projectionId, input.fenceRevision]
    );
    if (removed.rowCount !== existing.rows.length) {
      throw new ReportingConfigurationPlanningProjectionConflictError({
        accountId: input.accountId,
        deliveryConfigId: existing.rows[0]!.delivery_config_id,
        projectionId: input.projectionId,
      });
    }
    return { removed: true as const };
  }

  private async applyPlanningEnd(
    input: ConfigurationPlanningEndInputV1 | ConfigurationPlanningEndAmendmentInputV1,
    amendment: boolean
  ): Promise<ReportingConfigurationPlanningEndResultV1> {
    if (!configurationIdentifier(input.configurationId))
      throw new TypeError('Invalid reporting configuration identity');
    const planningEnd = new Date(ReportingInstantV1Schema.parse(input.planningEnd)).toISOString();
    const records = await this.read(input.accountId);
    const target = records.find(
      record => record.configuration_id === input.configurationId && record.subscription_key === ''
    );
    if (!target) {
      throw new ReportingConfigurationGenerationChangedError({
        accountId: input.accountId,
        configurationId: input.configurationId,
      });
    }
    await this.authorize(input, target.delivery_config_id);
    const configurations = records
      .filter(record => record.delivery_config_id === target.delivery_config_id && record.subscription_key === '')
      .map(record => record.data);
    const stored = target.data;
    const planningEndConsistent =
      stored.planningEnd === undefined
        ? target.planning_end === null
        : target.planning_end !== null && compareReportingInstants(stored.planningEnd, target.planning_end) === 0;
    if (!planningEndConsistent) throw new Error('Reporting configuration planning end storage is inconsistent');
    if (amendment) {
      const amendmentInput = input as ConfigurationPlanningEndAmendmentInputV1;
      const current = configurations.at(-1);
      if (current?.configurationId !== amendmentInput.expectedFamilyConfigurationId) {
        throw new ReportingConfigurationGenerationChangedError({
          accountId: input.accountId,
          configurationId: input.configurationId,
        });
      }
      const expectedPlanningEnd =
        amendmentInput.expectedPlanningEnd === null
          ? null
          : new Date(ReportingInstantV1Schema.parse(amendmentInput.expectedPlanningEnd)).toISOString();
      if ((stored.planningEnd ?? null) !== expectedPlanningEnd) {
        throw new ReportingConfigurationPlanningEndConflictError({
          accountId: input.accountId,
          configurationId: input.configurationId,
        });
      }
    } else if (stored.planningEnd !== undefined) {
      if (stored.planningEnd !== planningEnd) {
        throw new ReportingConfigurationPlanningEndConflictError({
          accountId: input.accountId,
          configurationId: input.configurationId,
        });
      }
      return { outcome: 'unchanged', configuration: clone(stored) };
    } else {
      const newerGeneration = configurations.some(
        value =>
          value.configurationId !== stored.configurationId &&
          value.delivery_config_version > stored.delivery_config_version
      );
      if (
        newerGeneration ||
        reportingLedgerConfigurationPlanningEnd(stored, configurations) < Number.POSITIVE_INFINITY
      ) {
        throw new ReportingConfigurationGenerationChangedError({
          accountId: input.accountId,
          configurationId: input.configurationId,
        });
      }
    }
    const schedule = reportingPeriodSchedule(stored);
    const planningEndOrdinal = schedule.ceil(Date.parse(planningEnd));
    const firstOwnedOrdinal =
      stored.historyStartOrdinal ??
      Math.max(0, schedule.ceil(Math.max(Date.parse(stored.schedule.anchor), Date.parse(stored.installedAt))));
    if (schedule.boundary(planningEndOrdinal) !== Date.parse(planningEnd)) {
      throw new RangeError('Reporting planningEnd must match a frozen schedule boundary');
    }
    if (planningEndOrdinal < firstOwnedOrdinal) throw new RangeError('Reporting planningEnd precedes owned coverage');
    if (amendment) {
      const effectiveEnd = reportingLedgerConfigurationPlanningEnd(stored, configurations);
      if (
        Date.parse(planningEnd) > effectiveEnd ||
        (stored.planningEnd !== undefined && Date.parse(planningEnd) > Date.parse(stored.planningEnd))
      ) {
        throw new ReportingConfigurationPlanningEndConflictError({
          accountId: input.accountId,
          configurationId: input.configurationId,
        });
      }
      if (stored.planningEnd === planningEnd) return { outcome: 'unchanged', configuration: clone(stored) };
    }
    const configuration = { ...stored, planningEnd };
    const updated = await this.query(
      `UPDATE adcp_reporting_configurations
          SET planning_end = $2, data = $3::jsonb
        WHERE configuration_id = $1 AND planning_end IS NOT DISTINCT FROM $4::timestamptz`,
      [input.configurationId, planningEnd, JSON.stringify(configuration), target.planning_end]
    );
    if (updated.rowCount !== 1) throw new Error('Reporting configuration planning end update was not applied');
    return { outcome: 'recorded', configuration: clone(configuration) };
  }

  async run<Value>(work: (scope: CallerConfigurationWorkV1) => Promise<Value>): Promise<Value> {
    if (typeof work !== 'function') throw new TypeError('Caller configuration transaction requires a work callback');
    if (callerConfigurationTransactions.has(this.transaction)) {
      throw new Error('Overlapping reporting configuration scopes on one transaction are not supported');
    }
    callerConfigurationTransactions.add(this.transaction);
    this.active = true;
    try {
      await this.query('SAVEPOINT adcp_reporting_configuration_scope');
      await this.query('RELEASE SAVEPOINT adcp_reporting_configuration_scope');
      const isolation = await this.query<{ transaction_isolation: string }>(
        "SELECT current_setting('transaction_isolation') AS transaction_isolation"
      );
      if (isolation.rows[0]?.transaction_isolation !== 'read committed') {
        throw new Error('Caller configuration transaction requires READ COMMITTED isolation');
      }
      for (const account of this.accounts) {
        await this.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [accountLock(account.accountId)]);
      }
      for (const account of this.accounts) {
        for (const family of account.deliveryConfigIds) {
          await this.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
            `adcp-reporting-config:${account.accountId}:${family}`,
          ]);
        }
      }
      const scope = Object.freeze<CallerConfigurationWorkV1>({
        listConfigurations: accountId => this.invoke(() => () => this.read(accountId)),
        putConfiguration: (input, authorization) =>
          this.invoke(() => {
            const capturedAuthorization = this.captureAuthorization(authorization);
            const families = this.familiesByAccount.get(capturedAuthorization.accountId) ?? [];
            const capturedInput = captureConfigurationInsert(input, capturedAuthorization.accountId, families);
            return () => this.insert(capturedInput, capturedAuthorization);
          }),
        recordPlanningProjection: input =>
          this.invoke(() => {
            const normalized = this.normalizeProjection(input);
            return () => this.recordPlanningProjection(normalized);
          }),
        completePlanningProjection: input =>
          this.invoke(() => {
            const captured = this.captureAuthorization(input);
            return () => this.completePlanningProjection(captured);
          }, true),
        endConfigurationPlanning: input =>
          this.invoke(() => {
            const captured = this.capturePlanningEnd(input, false) as ConfigurationPlanningEndInputV1;
            return () => this.applyPlanningEnd(captured, false);
          }),
        tightenConfigurationPlanning: input =>
          this.invoke(() => {
            const captured = this.capturePlanningEnd(input, true) as ConfigurationPlanningEndAmendmentInputV1;
            return () => this.applyPlanningEnd(captured, true);
          }),
      });
      this.capabilityActive = true;
      let value: Value | undefined;
      try {
        value = await work(scope);
      } catch (cause) {
        this.failure ??= { cause };
      } finally {
        this.capabilityActive = false;
      }
      await this.operations;
      if ([...this.requiredObservations].some(observation => !observation.observed)) {
        this.failure ??= { cause: new Error('Planning projection completion result was not observed') };
      }
      if (this.failure) throw this.failure.cause;
      return value as Value;
    } finally {
      this.capabilityActive = false;
      this.active = false;
      callerConfigurationTransactions.delete(this.transaction);
    }
  }
}

class ConfigurationScopeSession {
  private readonly accountId: string;
  private readonly families: readonly string[];
  private readonly deadline: number;
  private readonly monotonicDeadline: number;
  private readonly signal?: AbortSignal;
  private client?: ReportingPgClient;
  private closed = false;
  private transactionStarted = false;
  private accountLocked = false;
  private acquisitionUncertain = false;
  private settingsChanged = false;
  private settings?: { lock_timeout: string; statement_timeout: string };
  private failure?: { cause: unknown };
  private interruption?: Error;
  private readonly interrupts = new Set<(cause: Error) => void>();
  private readonly pendingSql = new Set<Promise<unknown>>();
  private operations: Promise<void> = Promise.resolve();
  private readonly records = new Map<string, ConfigurationRecordV1>();
  private readonly capabilities = new Set<{ active: boolean }>();
  private timer?: ReturnType<typeof setTimeout>;
  private discardRequested = false;
  private commitSent = false;
  private commitEvidence?: string;
  private committed = false;
  private readonly onAbort = (): void => {
    this.interrupt(new Error('Reporting configuration scope was aborted', { cause: this.signal?.reason }));
  };

  constructor(
    private readonly pool: ReportingPgPool,
    request: ConfigurationScopeRequestV1
  ) {
    if (!request || !configurationIdentifier(request.accountId)) throw new TypeError('Invalid configuration account');
    if (!Array.isArray(request.deliveryConfigIds) || !request.deliveryConfigIds.length) {
      throw new TypeError('Configuration scope requires a nonempty fixed family set');
    }
    const families = [...request.deliveryConfigIds];
    if (families.some(family => !configurationIdentifier(family)) || new Set(families).size !== families.length) {
      throw new TypeError('Configuration scope families must be distinct nonempty identifiers');
    }
    const deadline = request.deadline instanceof Date ? request.deadline.getTime() : NaN;
    if (!Number.isFinite(deadline) || deadline <= Date.now())
      throw new RangeError('Configuration deadline has expired');
    this.accountId = request.accountId;
    this.families = Object.freeze(families.sort());
    this.deadline = deadline;
    this.monotonicDeadline = performance.now() + deadline - Date.now();
    this.signal = request.signal;
  }

  refuse<Value>(cause: unknown): Promise<Value> {
    if (!this.closed) this.failure ??= { cause };
    return rejectedConfigurationOperation(cause);
  }

  private remaining(): number {
    return Math.ceil(Math.min(this.deadline - Date.now(), this.monotonicDeadline - performance.now()));
  }

  private interrupt(cause: Error): void {
    this.interruption ??= cause;
    for (const capability of this.capabilities) capability.active = false;
    for (const notify of this.interrupts) notify(this.interruption);
  }

  private armDeadline(): void {
    const remaining = this.remaining();
    if (remaining <= 0) {
      this.interrupt(new Error('Reporting configuration scope deadline exceeded'));
      return;
    }
    this.timer = setTimeout(() => this.armDeadline(), Math.min(remaining, CONFIGURATION_TIMEOUT_MAX_MILLISECONDS));
  }

  private assertAvailable(cleanup = false): void {
    if (this.closed && !cleanup) throw new Error('Reporting configuration scope is closed');
    if (this.remaining() <= 0) throw new Error('Reporting configuration scope deadline exceeded');
    if (!cleanup && this.signal?.aborted) this.onAbort();
    if (!cleanup && this.interruption) throw this.interruption;
    if (!cleanup && this.failure) throw this.failure.cause;
  }

  private wait<Value>(promise: Promise<Value>, cleanup = false): Promise<Value> {
    return new Promise<Value>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        this.interrupts.delete(interrupted);
      };
      const interrupted = (cause: Error): void => {
        done();
        reject(cause);
      };
      const expire = (): void => {
        const remaining = this.remaining();
        if (remaining <= 0) interrupted(new Error('Reporting configuration scope deadline exceeded'));
        else timer = setTimeout(expire, Math.min(remaining, CONFIGURATION_TIMEOUT_MAX_MILLISECONDS));
      };
      promise.then(
        value => {
          done();
          resolve(value);
        },
        cause => {
          done();
          reject(cause);
        }
      );
      if (!cleanup) this.interrupts.add(interrupted);
      expire();
      if (!cleanup && this.interruption) interrupted(this.interruption);
    });
  }

  private async send<Row extends QueryResultRow = QueryResultRow>(
    sql: string,
    values?: unknown[],
    cleanup = false
  ): Promise<ReportingPgResult<Row>> {
    this.assertAvailable(cleanup);
    if (!this.client) throw new Error('Reporting configuration connection is unavailable');
    if (sql === 'COMMIT') this.commitSent = true;
    let issued: Promise<ReportingPgResult<Row>>;
    try {
      issued = Promise.resolve(this.client.query<Row>(sql, values));
    } catch (cause) {
      issued = Promise.reject(cause);
    }
    this.pendingSql.add(issued);
    void issued.then(
      result => {
        if (sql === 'COMMIT') this.commitEvidence = configurationCommand(result);
        this.pendingSql.delete(issued);
      },
      () => this.pendingSql.delete(issued)
    );
    const result = await this.wait(issued, cleanup);
    if (sql !== 'COMMIT' && configurationCommand(result) !== sql.trim().split(/\s+/)[0]) {
      throw new Error('Configuration scope requires PostgreSQL command-completion evidence');
    }
    return result;
  }

  private async enter(): Promise<void> {
    this.assertAvailable();
    const opening = this.pool.connect();
    void opening.then(
      client => {
        this.client = client;
        if (this.closed) {
          this.discard(new Error('Configuration scope connection arrived after closure'));
        }
      },
      () => undefined
    );
    this.client = await this.wait(opening);
    const settings = await this.send<{ lock_timeout: string; statement_timeout: string }>(
      "SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout"
    );
    const current = settings.rows[0];
    if (!current || typeof current.lock_timeout !== 'string' || typeof current.statement_timeout !== 'string') {
      throw new Error('Configuration scope could not retain connection timeout settings');
    }
    this.settings = { ...current };
    this.settingsChanged = true;
    await this.send("SELECT set_config('lock_timeout', $1, false), set_config('statement_timeout', $1, false)", [
      `${Math.min(this.remaining(), CONFIGURATION_TIMEOUT_MAX_MILLISECONDS)}ms`,
    ]);
    this.acquisitionUncertain = true;
    await this.send('SELECT pg_advisory_lock(hashtextextended($1, 0))', [accountLock(this.accountId)]);
    this.accountLocked = true;
    this.acquisitionUncertain = false;
    this.transactionStarted = true;
    await this.send('BEGIN');
    for (const family of this.families) {
      await this.send('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `adcp-reporting-config:${this.accountId}:${family}`,
      ]);
    }
    await this.read();
  }

  private admit<Value>(capability: { active: boolean }, capture: () => () => Promise<Value>): Promise<Value> {
    let operation: () => Promise<Value>;
    try {
      if (!capability.active) throw new Error('Reporting configuration capability has expired');
      this.assertAvailable();
      operation = capture();
    } catch (cause) {
      return this.refuse(cause);
    }
    const result = this.operations.then(() => {
      this.assertAvailable();
      return operation();
    });
    this.operations = result.then(
      () => undefined,
      cause => {
        this.failure ??= { cause };
      }
    );
    return result;
  }

  private async phase<Value>(
    callback: (reader: ConfigurationReaderV1 | ConfigurationWorkV1) => Promise<Value>,
    writable: boolean
  ): Promise<Value> {
    const capability = { active: true };
    this.capabilities.add(capability);
    const reader: ConfigurationReaderV1 = Object.freeze({
      listConfigurations: () => this.admit(capability, () => () => this.read()),
    });
    const scope: ConfigurationWorkV1 | ConfigurationReaderV1 = writable
      ? Object.freeze({
          ...reader,
          putConfiguration: (input: ConfigurationInsertV1) =>
            this.admit(capability, () => {
              const captured = this.capture(input);
              return () => this.insert(captured);
            }),
        })
      : reader;
    let callbackResult: Promise<Value>;
    try {
      callbackResult = Promise.resolve(configurationScopeContext.run(this, () => callback(scope)));
    } catch (cause) {
      callbackResult = Promise.reject(cause);
    }
    const settled = callbackResult.then(
      value => {
        capability.active = false;
        return value;
      },
      cause => {
        capability.active = false;
        this.failure ??= { cause };
        throw cause;
      }
    );
    try {
      const value = await this.wait(settled);
      await this.wait(this.operations);
      this.assertAvailable();
      return value;
    } catch (cause) {
      capability.active = false;
      this.failure ??= { cause };
      try {
        await this.wait(this.operations);
      } catch {
        throw cause;
      }
      throw cause;
    } finally {
      capability.active = false;
      this.capabilities.delete(capability);
    }
  }

  private capture(input: ConfigurationInsertV1): ConfigurationInsertV1 {
    return captureConfigurationInsert(input, this.accountId, this.families);
  }

  private async read(): Promise<readonly ConfigurationRecordV1[]> {
    const result = await this.send<ConfigurationRecordV1 & QueryResultRow>(
      `SELECT ${configurationColumns()} FROM adcp_reporting_configurations
        WHERE account_id = $1 AND delivery_config_id = ANY($2::text[])
        ORDER BY delivery_config_id, delivery_config_version, subscription_key, configuration_id
        FOR UPDATE`,
      [this.accountId, this.families]
    );
    return freezeConfigurationEvidence(result.rows);
  }

  private async insert(
    configuration: ConfigurationInsertV1
  ): Promise<{ inserted: boolean; record: ConfigurationRecordV1 }> {
    const highest = await this.send<{ highest: number | null }>(
      `SELECT MAX(delivery_config_version)::integer AS highest
             FROM adcp_reporting_configurations
            WHERE account_id = $1 AND delivery_config_id = $2 AND subscription_key = ''`,
      [this.accountId, configuration.delivery_config_id]
    );
    if ((highest.rows[0]?.highest ?? -1) > configuration.delivery_config_version) {
      throw new Error('Reporting configuration version cannot regress');
    }
    const sql: ConfigurationSql = {
      query: <Row extends QueryResultRow>(text: string, values?: unknown[]) => this.send<Row>(text, values),
    };
    const inserted = await insertConfiguration<ConfigurationRecordV1 & QueryResultRow>(
      sql,
      configuration,
      '',
      configurationColumns()
    );
    const found = inserted.rows.length
      ? inserted
      : await findConfigurationGeneration<ConfigurationRecordV1 & QueryResultRow>(
          sql,
          configuration,
          '',
          configurationColumns(),
          true
        );
    const record = found.rows[0];
    const { planningEnd: recordedPlanningEnd, ...recordedImmutableData } =
      record?.data ?? ({} as Partial<ReportingLedgerConfigurationV1>);
    const planningEndMatches =
      record?.planning_end === null
        ? recordedPlanningEnd === undefined
        : typeof recordedPlanningEnd === 'string' &&
          compareReportingInstants(recordedPlanningEnd, record?.planning_end ?? '') === 0;
    if (
      found.rows.length !== 1 ||
      !record ||
      typeof record.created_at !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(record.created_at) ||
      !planningEndMatches ||
      !isDeepStrictEqual(recordedImmutableData, configuration) ||
      !isDeepStrictEqual(record, {
        configuration_id: configuration.configurationId,
        account_id: this.accountId,
        delivery_config_id: configuration.delivery_config_id,
        delivery_config_version: configuration.delivery_config_version,
        subscription_key: '',
        semantic_fingerprint: configuration.semanticFingerprint,
        history_start: null,
        planning_end: record.planning_end,
        created_at: record.created_at,
        data: record.data,
      })
    ) {
      throw new Error('Immutable reporting configuration identity names different complete content');
    }
    const prior = this.records.get(record.configuration_id);
    if (prior && !isDeepStrictEqual(prior, record)) throw new Error('Configuration effect changed within its scope');
    this.records.set(record.configuration_id, freezeConfigurationEvidence(record));
    return { inserted: inserted.rowCount === 1, record: freezeConfigurationEvidence(record) };
  }

  private effects(): ConfigurationEffectsV1 {
    return freezeConfigurationEvidence({
      accountId: this.accountId,
      deliveryConfigIds: this.families,
      records: [...this.records.values()].sort((a, b) =>
        a.configuration_id < b.configuration_id ? -1 : a.configuration_id > b.configuration_id ? 1 : 0
      ),
    });
  }

  private async verify(effects: ConfigurationEffectsV1): Promise<void> {
    const current = await this.read();
    for (const expected of effects.records) {
      const matches = current.filter(record => record.configuration_id === expected.configuration_id);
      if (matches.length !== 1 || !isDeepStrictEqual(matches[0], expected)) {
        throw new Error('Reporting configuration complete effect evidence changed');
      }
    }
  }

  private discard(cause: unknown): unknown {
    if (!this.client || this.discardRequested) return cause;
    this.discardRequested = true;
    const client = this.client;
    const error = cause instanceof Error ? cause : new Error('Reporting configuration connection discarded', { cause });
    if (this.pendingSql.size) {
      void Promise.allSettled([...this.pendingSql]).then(() => {
        try {
          client.release(error);
        } catch {
          return;
        }
      });
      return new Error('Configuration connection quarantined until outstanding SQL settles; discard requested', {
        cause: error,
      });
    }
    try {
      client.release(error);
      return cause;
    } catch (releaseCause) {
      return new AggregateError([cause, releaseCause], 'Configuration connection discard failed', { cause });
    }
  }

  private async cleanup(): Promise<ConfigurationCommitV1<unknown>['cleanup']> {
    if (!this.client) return { outcome: 'released' };
    try {
      if (this.pendingSql.size || this.acquisitionUncertain) {
        throw new Error('Reporting configuration connection state is uncertain');
      }
      if (this.transactionStarted) {
        await this.send('ROLLBACK', undefined, true);
        this.transactionStarted = false;
      }
      if (this.accountLocked) {
        const unlocked = await this.send<{ unlocked: boolean }>(
          'SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked',
          [accountLock(this.accountId)],
          true
        );
        if (unlocked.rows[0]?.unlocked !== true) throw new Error('Configuration account unlock was not confirmed');
        this.accountLocked = false;
      }
      if (this.settingsChanged) {
        if (!this.settings) throw new Error('Configuration timeout restoration has no saved settings');
        await this.send(
          "SELECT set_config('lock_timeout', $1, false), set_config('statement_timeout', $2, false)",
          [this.settings.lock_timeout, this.settings.statement_timeout],
          true
        );
        this.settingsChanged = false;
      }
      this.client.release();
      return { outcome: 'released' };
    } catch (cause) {
      return { outcome: 'failed', cause: this.discard(cause), connectionDiscardRequested: true };
    }
  }

  async run<Value>(
    work: (scope: ConfigurationWorkV1) => Promise<Value>,
    validate: (reader: ConfigurationReaderV1, effects: ConfigurationEffectsV1) => Promise<void>
  ): Promise<ConfigurationCommitV1<Value>> {
    let effects = this.effects();
    let value: Value;
    this.signal?.addEventListener('abort', this.onAbort, { once: true });
    this.armDeadline();
    try {
      if (typeof work !== 'function' || typeof validate !== 'function') {
        throw new TypeError('Configuration scope requires work and final validation callbacks');
      }
      await this.enter();
      value = await this.phase(scope => work(scope as ConfigurationWorkV1), true);
      effects = this.effects();
      await this.verify(effects);
      await this.phase(reader => validate(reader, freezeConfigurationEvidence(effects)), false);
      await this.verify(effects);
      this.assertAvailable();
      try {
        await this.send('COMMIT');
      } catch (cause) {
        if (this.commitEvidence !== 'COMMIT' && this.commitEvidence !== 'ROLLBACK') throw cause;
      }
      if (this.commitEvidence === 'COMMIT') {
        this.committed = true;
        this.transactionStarted = false;
      } else if (this.commitEvidence === 'ROLLBACK') {
        this.transactionStarted = false;
        throw new Error('PostgreSQL rolled back the configuration transaction instead of committing');
      } else {
        throw new Error('Configuration COMMIT has no decisive command-completion evidence');
      }
      this.closed = true;
      return { outcome: 'committed', value, effects, cleanup: await this.cleanup() };
    } catch (cause) {
      for (const capability of this.capabilities) capability.active = false;
      this.closed = true;
      if (this.commitSent && !this.committed && this.commitEvidence !== 'ROLLBACK') {
        throw new ReportingConfigurationCommitUnknownError(effects, { cause: this.discard(cause) });
      }
      const cleanup = await this.cleanup();
      if (cleanup.outcome === 'failed') {
        throw new AggregateError([cause, cleanup.cause], 'Reporting configuration scope failed during cleanup', {
          cause,
        });
      }
      throw cause;
    } finally {
      this.closed = true;
      if (this.timer !== undefined) clearTimeout(this.timer);
      this.signal?.removeEventListener('abort', this.onAbort);
      this.interrupts.clear();
    }
  }
}

function normalizeConfiguration(configuration: ReportingLedgerConfigurationV1): ReportingLedgerConfigurationV1 {
  if (configuration.planningEnd !== undefined) {
    throw new TypeError('Reporting planningEnd must be supplied through endConfigurationPlanning');
  }
  if (configuration.historyStart !== undefined) {
    const historyStart = new Date(ReportingInstantV1Schema.parse(configuration.historyStart)).toISOString();
    const schedule = reportingPeriodSchedule(configuration);
    if (
      !Number.isSafeInteger(configuration.historyStartOrdinal) ||
      schedule.boundary(configuration.historyStartOrdinal!) !== Date.parse(historyStart)
    ) {
      throw new TypeError('Reporting historyStart must match its schedule ordinal');
    }
    configuration = { ...configuration, historyStart };
  } else if (configuration.historyStartOrdinal !== undefined) {
    throw new TypeError('Reporting historyStartOrdinal requires historyStart');
  }
  return configuration;
}

async function collectSnapshotRows<Row, Key extends SnapshotRowKey>(
  readKeys: (cursor?: Key) => Promise<Key[]>,
  readRows: (keys: Key[]) => Promise<Row[]>,
  budget: SnapshotReadBudget
): Promise<Row[]> {
  const collected: Row[] = [];
  let cursor: Key | undefined;
  let pending: Key[] = [];
  while (true) {
    if (!pending.length) {
      pending = await readKeys(cursor);
      if (!pending.length) return collected;
    }
    const selected: Key[] = [];
    let selectedBytes = 0;
    for (const key of pending) {
      const bytes = Number(key.byte_count);
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_SNAPSHOT_BYTES) {
        throw new ReportingLedgerCapacityError('Reporting ledger snapshot exceeds the byte limit');
      }
      if (selected.length && selectedBytes + bytes > SNAPSHOT_FETCH_TARGET_BYTES) break;
      if (budget.bytes + selectedBytes + bytes > MAX_EXPANDED_SNAPSHOT_BYTES) {
        throw snapshotTooLarge('Reporting ledger snapshot exceeds the expanded byte limit');
      }
      selected.push(key);
      selectedBytes += bytes;
    }
    pending = pending.slice(selected.length);
    const rows = (await readRows(selected)).map(row => budget.values.share(row));
    if (rows.length !== selected.length) throw new ReportingLedgerSnapshotUnavailableError();
    const actualBytes = rows.reduce((sum, row) => sum + budget.values.jsonBytes(row), 0);
    budget.bytes += Math.max(selectedBytes, actualBytes);
    if (budget.bytes > MAX_EXPANDED_SNAPSHOT_BYTES) {
      throw snapshotTooLarge('Reporting ledger snapshot exceeds the expanded byte limit');
    }
    collected.push(...rows);
    cursor = selected[selected.length - 1];
  }
}

function snapshotTooLarge(message: string): ReportingLedgerCapacityError {
  return new ReportingLedgerCapacityError(message, { snapshotTooLarge: true });
}

async function encodeReportingLedgerSnapshot(
  snapshot: ReportingLedgerSnapshotV1,
  values: SharedJsonValues
): Promise<ReportingLedgerSnapshotDocumentV1> {
  const compact = compactReportingLedgerSnapshot(snapshot);
  const single = await encodeGzipDocument(compact, {
    documentBytes: MAX_SNAPSHOT_BYTES,
    expandedBytes: MAX_SINGLE_ROW_EXPANDED_BYTES,
  });
  if (!single) return shardReportingLedgerSnapshot(snapshot, values);
  assertReadableValueCount(single.values + templatedValueCount(compact));
  return { root: single.document, shards: [], bytes: single.bytes };
}

async function shardReportingLedgerSnapshot(
  snapshot: ReportingLedgerSnapshotV1,
  values: SharedJsonValues
): Promise<ReportingLedgerSnapshotDocumentV1> {
  const metadata = { ...snapshot } as Record<string, unknown>;
  const groups: ReportingLedgerSnapshotShardV1[] = [];
  const fields: string[] = [];
  for (const field of SHARDED_SNAPSHOT_FIELDS) {
    const items = metadata[field];
    if (!Array.isArray(items)) continue;
    fields.push(field);
    delete metadata[field];
    const emptyBytes = Buffer.byteLength(JSON.stringify({ field, values: [] }), 'utf8');
    let group: unknown[] = [];
    let groupBytes = emptyBytes;
    const flush = () => {
      if (!group.length) return;
      groups.push({ field, values: group });
      group = [];
      groupBytes = emptyBytes;
    };
    for (const item of items) {
      const itemBytes = values.jsonBytes(item) + (group.length ? 1 : 0);
      if (group.length && groupBytes + itemBytes > SNAPSHOT_SHARD_TARGET_BYTES) flush();
      group.push(item);
      groupBytes += itemBytes;
      if (groupBytes > MAX_SNAPSHOT_BYTES)
        throw new ReportingLedgerCapacityError('Reporting ledger snapshot exceeds the byte limit');
    }
    flush();
  }
  const root = JSON.stringify({
    storageFormat: SHARDED_SNAPSHOT_FORMAT,
    snapshot: metadata,
    shardCount: groups.length,
    fields,
  } satisfies ShardedReportingLedgerSnapshotV1);
  let bytes = Buffer.byteLength(root, 'utf8');
  if (bytes > MAX_SNAPSHOT_BYTES)
    throw new ReportingLedgerCapacityError('Reporting ledger snapshot exceeds the byte limit');
  let expandedBytes = bytes;
  let jsonValues = 1 + countJsonValueMarkers(Buffer.from(root, 'utf8'));
  const shards: ReportingLedgerSnapshotDocumentV1['shards'] = [];
  for (const group of groups) {
    const plain = JSON.stringify(group);
    const encoded = Buffer.from(plain, 'utf8');
    const plainBytes = encoded.byteLength;
    expandedBytes += plainBytes;
    if (expandedBytes > MAX_EXPANDED_SNAPSHOT_BYTES) {
      throw snapshotTooLarge('Reporting ledger snapshot exceeds the expanded byte limit');
    }
    jsonValues += 1 + countJsonValueMarkers(encoded);
    assertReadableValueCount(jsonValues);
    const compressed = await encodeGzipDocument(group, {
      documentBytes: plainBytes,
      expandedBytes: MAX_SNAPSHOT_BYTES,
    });
    const shard = compressed
      ? { data: compressed.document, bytes: compressed.bytes }
      : { data: plain, bytes: plainBytes };
    shards.push(shard);
    bytes += shard.bytes;
  }
  return { root, shards, bytes };
}

function assertReadableValueCount(count: number): void {
  if (count > MAX_SNAPSHOT_JSON_VALUES) {
    throw snapshotTooLarge('Reporting ledger snapshot exceeds the JSON value limit');
  }
}

function templatedValueCount(stored: StoredReportingLedgerSnapshotV1): number {
  if (!('storageFormat' in stored)) return 0;
  const templateSizes = stored.obligationTemplates.map(template => Object.keys(template).length);
  return stored.obligations.reduce((count, entry) => count + templateSizes[entry.templateIndex]!, 0);
}

function shardedSnapshotAssembly(root: ShardedReportingLedgerSnapshotV1): {
  snapshot: ReportingLedgerSnapshotV1;
  add(shard: ReportingLedgerSnapshotShardV1): void;
} {
  if (!isRecord(root.snapshot) || !Array.isArray(root.fields) || !Number.isSafeInteger(root.shardCount)) {
    throw new ReportingLedgerSnapshotUnavailableError();
  }
  const snapshot = { ...root.snapshot } as Record<string, unknown>;
  for (const field of root.fields) {
    if (!SHARDED_SNAPSHOT_FIELDS.includes(field as ReportingLedgerSnapshotShardV1['field']) || field in snapshot) {
      throw new ReportingLedgerSnapshotUnavailableError();
    }
    snapshot[field] = [];
  }
  return {
    snapshot: snapshot as unknown as ReportingLedgerSnapshotV1,
    add(shard) {
      if (!isRecord(shard) || !root.fields.includes(shard.field) || !Array.isArray(shard.values)) {
        throw new ReportingLedgerSnapshotUnavailableError();
      }
      const target = snapshot[shard.field] as unknown[];
      for (const value of shard.values) target.push(value);
    },
  };
}

function isReadableSnapshot(snapshot: ReportingLedgerSnapshotV1, snapshotId: string): boolean {
  return (
    isRecord(snapshot) &&
    snapshot.snapshotId === snapshotId &&
    isRecord(snapshot.query) &&
    [
      snapshot.configurations,
      snapshot.coverageOrdinals,
      snapshot.obligations,
      snapshot.revisions,
      snapshot.adjustments,
      snapshot.issues,
    ].every(Array.isArray)
  );
}

function compactReportingLedgerSnapshot(snapshot: ReportingLedgerSnapshotV1): StoredReportingLedgerSnapshotV1 {
  if (snapshot.obligations.length < 2) return snapshot;
  const indexesByConfiguration = new Map<string, number[]>();
  for (const [index, obligation] of snapshot.obligations.entries()) {
    const indexes = indexesByConfiguration.get(obligation.configurationId) ?? [];
    indexes.push(index);
    indexesByConfiguration.set(obligation.configurationId, indexes);
  }
  const obligationTemplates: Array<Record<string, unknown>> = [];
  const templateIndexes = new Array<number>(snapshot.obligations.length);
  for (const indexes of indexesByConfiguration.values()) {
    const first = snapshot.obligations[indexes[0]!] as unknown as Record<string, unknown>;
    const template: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(first)) {
      if (
        indexes.every(index => {
          const obligation = snapshot.obligations[index] as unknown as Record<string, unknown>;
          return Object.hasOwn(obligation, key) && obligation[key] === value;
        })
      ) {
        template[key] = value;
      }
    }
    const templateIndex = obligationTemplates.push(template) - 1;
    for (const index of indexes) templateIndexes[index] = templateIndex;
  }
  const obligations = snapshot.obligations.map((obligation, index) => {
    const templateIndex = templateIndexes[index]!;
    const template = obligationTemplates[templateIndex]!;
    return {
      templateIndex,
      fields: Object.fromEntries(
        Object.entries(obligation as unknown as Record<string, unknown>).filter(
          ([key]) => !Object.hasOwn(template, key)
        )
      ),
    };
  });
  const { obligations: _obligations, ...snapshotWithoutObligations } = snapshot;
  const compact: CompactReportingLedgerSnapshotV1 = {
    storageFormat: COMPACT_SNAPSHOT_FORMAT,
    snapshot: snapshotWithoutObligations,
    obligationTemplates,
    obligations,
  };
  return compact;
}

function expandReportingLedgerSnapshot(
  stored: StoredReportingLedgerSnapshotV1,
  remainingValues: number
): ReportingLedgerSnapshotV1 {
  if (!isRecord(stored) || !Object.hasOwn(stored, 'storageFormat')) {
    return stored as ReportingLedgerSnapshotV1;
  }
  if (
    stored.storageFormat !== COMPACT_SNAPSHOT_FORMAT ||
    !isRecord(stored.snapshot) ||
    !Array.isArray(stored.obligationTemplates) ||
    !Array.isArray(stored.obligations)
  ) {
    throw new ReportingLedgerSnapshotUnavailableError();
  }
  const templates = stored.obligationTemplates;
  if (templates.some(template => !isRecord(template))) throw new ReportingLedgerSnapshotUnavailableError();
  const templateBytes = templates.map(template => Buffer.byteLength(JSON.stringify(template), 'utf8'));
  const templateSizes = templates.map(template => Object.keys(template as Record<string, unknown>).length);
  let expandedBytes = Buffer.byteLength(JSON.stringify(stored.snapshot), 'utf8') + 17;
  const obligations = stored.obligations.map((entry, index) => {
    if (
      !isRecord(entry) ||
      !Number.isSafeInteger(entry.templateIndex) ||
      (entry.templateIndex as number) < 0 ||
      (entry.templateIndex as number) >= templates.length ||
      !isRecord(entry.fields)
    ) {
      throw new ReportingLedgerSnapshotUnavailableError();
    }
    const template = templates[entry.templateIndex as number]!;
    if (Object.keys(entry.fields).some(key => Object.hasOwn(template, key))) {
      throw new ReportingLedgerSnapshotUnavailableError();
    }
    const fieldsBytes = Buffer.byteLength(JSON.stringify(entry.fields), 'utf8');
    const commonBytes = templateBytes[entry.templateIndex as number]!;
    expandedBytes += commonBytes + fieldsBytes - 2 + (commonBytes > 2 && fieldsBytes > 2 ? 1 : 0) + (index > 0 ? 1 : 0);
    remainingValues -= templateSizes[entry.templateIndex as number]!;
    if (expandedBytes > MAX_EXPANDED_SNAPSHOT_BYTES || remainingValues < 0) {
      throw new ReportingLedgerSnapshotUnavailableError();
    }
    return { ...template, ...entry.fields } as unknown as ReportingLedgerObligationV1;
  });
  return { ...(stored.snapshot as Omit<ReportingLedgerSnapshotV1, 'obligations'>), obligations };
}

function snapshotItems(snapshot: ReportingLedgerSnapshotV1) {
  const visibleRevisions = snapshot.query.finality
    ? snapshot.revisions.filter(value => snapshot.query.finality!.includes(value.finality))
    : snapshot.revisions;
  const visibleRevisionIds = new Set(visibleRevisions.map(value => value.reporting_revision_id));
  const revisions = new Map<string, ReportingLedgerRevisionSnapshotV1[]>();
  for (const revision of visibleRevisions) {
    const values = revisions.get(revision.reporting_obligation_id) ?? [];
    values.push(revision);
    revisions.set(revision.reporting_obligation_id, values);
  }
  const adjustments = new Map<string, ReportingLedgerAdjustmentSnapshotV1[]>();
  for (const adjustment of snapshot.adjustments) {
    if (snapshot.query.finality && !visibleRevisionIds.has(adjustment.adjusts_reporting_revision_id)) continue;
    const values = adjustments.get(adjustment.reporting_obligation_id) ?? [];
    values.push(adjustment);
    adjustments.set(adjustment.reporting_obligation_id, values);
  }
  const obligationByRevision = new Map(
    snapshot.revisions.map(value => [value.reporting_revision_id, value.reporting_obligation_id])
  );
  const obligationByAdjustment = new Map(
    snapshot.adjustments.map(value => [value.reporting_adjustment_id, value.reporting_obligation_id])
  );
  // Managed evidence names a revision, so a finality filter that hides the
  // revision has to hide it too. Returning a materialization or a receipt for
  // a snapshot revision that `finality: official` omitted left the response
  // carrying public references to a revision it does not contain.
  const materializations = new Map<string, ReportingMaterialization[]>();
  for (const materialization of snapshot.materializations ?? []) {
    if (snapshot.query.finality && !visibleRevisionIds.has(materialization.reporting_revision_id)) continue;
    const values = materializations.get(materialization.reporting_obligation_id) ?? [];
    values.push(materialization);
    materializations.set(materialization.reporting_obligation_id, values);
  }
  const receipts = new Map<string, ReportingReceipt[]>();
  for (const receipt of snapshot.receipts ?? []) {
    if (snapshot.query.finality && !visibleRevisionIds.has(receipt.reporting_revision_id)) continue;
    const obligationId = obligationByRevision.get(receipt.reporting_revision_id);
    if (!obligationId) continue;
    const values = receipts.get(obligationId) ?? [];
    values.push(receipt);
    receipts.set(obligationId, values);
  }
  const adjustmentReceipts = new Map<string, ReportingAdjustmentReceipt[]>();
  const visibleAdjustmentIds = new Set([...adjustments.values()].flat().map(value => value.reporting_adjustment_id));
  for (const receipt of snapshot.adjustmentReceipts ?? []) {
    if (snapshot.query.finality && !visibleAdjustmentIds.has(receipt.reporting_adjustment_id)) continue;
    const obligationId = obligationByAdjustment.get(receipt.reporting_adjustment_id);
    if (!obligationId) continue;
    const values = adjustmentReceipts.get(obligationId) ?? [];
    values.push(receipt);
    adjustmentReceipts.set(obligationId, values);
  }
  return [
    ...snapshot.obligations.flatMap(obligation => [
      ...(snapshot.query.view === 'revision' ? [] : [{ kind: 'obligation' as const, value: obligation }]),
      ...(revisions.get(obligation.reporting_obligation_id) ?? []).map(value => ({
        kind: 'revision' as const,
        value,
      })),
      ...(adjustments.get(obligation.reporting_obligation_id) ?? []).map(value => ({
        kind: 'adjustment' as const,
        value,
      })),
      ...(materializations.get(obligation.reporting_obligation_id) ?? []).map(value => ({
        kind: 'materialization' as const,
        value,
      })),
      ...(receipts.get(obligation.reporting_obligation_id) ?? []).map(value => ({
        kind: 'receipt' as const,
        value,
      })),
      ...(adjustmentReceipts.get(obligation.reporting_obligation_id) ?? []).map(value => ({
        kind: 'adjustment_receipt' as const,
        value,
      })),
    ]),
    ...(snapshot.query.view === 'periods' || snapshot.query.view === 'revision'
      ? (snapshot.consumerStatuses ?? []).map(value => ({ kind: 'consumer_status' as const, value }))
      : []),
  ];
}

function validateRevisionBinding(revision: ReportingLedgerRevisionV1): void {
  const bytes = Buffer.from(
    canonicalize({
      reporting_revision_id: revision.reporting_revision_id,
      row_count: revision.rows.length,
      control_totals: revision.wireRevision.control_totals,
      reporting_rows: revision.rows,
    }),
    'utf8'
  );
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (
    revision.binding.algorithm !== 'rfc8785_jcs_v1' ||
    revision.binding.sha256 !== sha256 ||
    revision.binding.byteCount !== bytes.byteLength ||
    revision.binding.rowCount !== revision.rows.length ||
    revision.wireRevision.revision_content_sha256 !== sha256
  ) {
    throw new Error('Reporting revision rows do not match their canonical binding');
  }
}

function statusMatchesObligation(
  status: ReportingLedgerConsumerStatementV1,
  obligation: ReportingLedgerObligationV1
): boolean {
  return (
    status.delivery_config_id === obligation.delivery_config_id &&
    status.delivery_config_version === obligation.delivery_config_version &&
    status.report_definition_id === obligation.report_definition_id &&
    compareReportingInstants(status.period.start, obligation.period.start) === 0 &&
    compareReportingInstants(status.period.end, obligation.period.end) === 0 &&
    status.period.source_timezone === obligation.period.sourceTimezone
  );
}

function currentConsumerStatus(
  statuses: ReportingLedgerConsumerStatementV1[]
): ReportingLedgerConsumerStatementV1 | undefined {
  const superseded = new Set(
    statuses.map(value => value.supersedes_reporting_status_id).filter((value): value is string => Boolean(value))
  );
  return statuses.find(value => !superseded.has(value.reporting_status_id));
}

function validateBoundRows(value: Pick<ReportingLedgerRevisionV1, 'rows' | 'binding'>): void {
  const bytes = Buffer.from(canonicalize(value.rows), 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (
    value.binding.algorithm !== 'rfc8785_jcs_v1' ||
    value.binding.sha256 !== sha256 ||
    value.binding.byteCount !== bytes.byteLength ||
    value.binding.rowCount !== value.rows.length
  ) {
    throw new Error('Reporting revision rows do not match their canonical binding');
  }
}

function assertLeaseTarget(reportingObligationId: string, lease: ReportingLedgerLeaseV1): void {
  if (lease.obligation.reporting_obligation_id !== reportingObligationId) {
    throw new ReportingLedgerLeaseLostError();
  }
}

function encodeCursor(snapshot: ReportingLedgerSnapshotV1, offset: number): string {
  const payload = { snapshotId: snapshot.snapshotId, offset, queryFingerprint: snapshot.queryFingerprint };
  return Buffer.from(canonicalJsonV1({ ...payload, digest: digest(payload) }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string, snapshot: ReportingLedgerSnapshotV1): number {
  let parsed: { snapshotId?: unknown; offset?: unknown; queryFingerprint?: unknown; digest?: unknown };
  try {
    const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!isRecord(decoded)) throw new ReportingLedgerSnapshotUnavailableError();
    parsed = decoded;
  } catch {
    throw new ReportingLedgerSnapshotUnavailableError();
  }
  const payload = {
    snapshotId: parsed.snapshotId,
    offset: parsed.offset,
    queryFingerprint: parsed.queryFingerprint,
  };
  if (
    parsed.snapshotId !== snapshot.snapshotId ||
    parsed.queryFingerprint !== snapshot.queryFingerprint ||
    !Number.isSafeInteger(parsed.offset) ||
    (parsed.offset as number) < 0 ||
    parsed.digest !== digest(payload)
  ) {
    throw new ReportingLedgerSnapshotUnavailableError();
  }
  return parsed.offset as number;
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJsonV1(value)).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function revisionIdentityFingerprint(value: ReportingLedgerRevisionV1): string {
  const { rows: _rows, createdAt: _createdAt, wireRevision, ...identity } = value;
  const { created_at: _wireCreatedAt, ...stableWireRevision } =
    wireRevision as ReportingLedgerRevisionV1['wireRevision'] & {
      created_at: string;
    };
  return digest(JSON.parse(JSON.stringify({ ...identity, wireRevision: stableWireRevision })));
}

function adjustmentIdentityFingerprint(value: ReportingLedgerAdjustmentV1): string {
  const { rows: _rows, createdAt: _createdAt, wireAdjustment, ...identity } = value;
  const { created_at: _wireCreatedAt, ...stableWireAdjustment } =
    wireAdjustment as ReportingLedgerAdjustmentV1['wireAdjustment'] & {
      created_at: string;
    };
  return digest(JSON.parse(JSON.stringify({ ...identity, wireAdjustment: stableWireAdjustment })));
}

/**
 * Accepts a stored revision that predates the `canonical_content_digest` gate
 * widening, and nothing else.
 *
 * The digest used to be emitted only for `billing` feeds; it is now emitted
 * whenever the Core configuration pins a canonicalization contract, because a
 * non-billing `consumer_receipt` binding cannot reconcile without it. That made
 * an in-flight revision committed by an older SDK replay as a different
 * identity. Tolerate exactly one shape — the stored row has no digest, the
 * proposed row does, and the two are otherwise byte-identical.
 */
function revisionLegacyCanonicalDigestReplay(
  stored: ReportingLedgerRevisionV1,
  proposed: ReportingLedgerRevisionV1
): boolean {
  if (stored.wireRevision.canonical_content_digest !== undefined) return false;
  if (proposed.wireRevision.canonical_content_digest === undefined) return false;
  const { canonical_content_digest: _digest, ...withoutDigest } = proposed.wireRevision;
  return (
    revisionIdentityFingerprint({
      ...proposed,
      wireRevision: withoutDigest as ReportingLedgerRevisionV1['wireRevision'],
    }) === revisionIdentityFingerprint(stored)
  );
}

/**
 * Accepts a stored adjustment that predates `canonical_adjustment_sha256`, and
 * nothing else.
 *
 * Same cutover as {@link revisionLegacyCanonicalDigestReplay}, with one extra
 * guard: the proposed digest must be the digest RC3 derives from the proposed
 * content, so a caller cannot smuggle an unrelated value through the tolerance.
 */
function adjustmentLegacyCanonicalDigestReplay(
  stored: ReportingLedgerAdjustmentV1,
  proposed: ReportingLedgerAdjustmentV1
): boolean {
  if (stored.wireAdjustment.canonical_adjustment_sha256 !== undefined) return false;
  const proposedDigest = proposed.wireAdjustment.canonical_adjustment_sha256;
  if (proposedDigest === undefined) return false;
  const { canonical_adjustment_sha256: _digest, ...withoutDigest } = proposed.wireAdjustment;
  if (reportingCanonicalAdjustmentSha256V1(withoutDigest) !== proposedDigest) return false;
  return (
    adjustmentIdentityFingerprint({
      ...proposed,
      wireAdjustment: withoutDigest as ReportingLedgerAdjustmentV1['wireAdjustment'],
    }) === adjustmentIdentityFingerprint(stored)
  );
}

const OBLIGATED_CONSUMERS_DEADLINE_MS = 10_000;

/** Bounds an adopter callback so a hung dependency cannot stall a reconcile. */
async function withReportingCallbackDeadline<T>(value: Promise<T>, milliseconds: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      value,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A materialization as it stood before it was settled.
 *
 * `changed_at` records when the row left `pending`, so a row whose
 * `changed_at` is after the cutoff had none of its settlement evidence then.
 */
function pendingAtCutoff(value: ReportingMaterialization): ReportingMaterialization {
  const {
    ready_at: _readyAt,
    resource: _resource,
    verification: _verification,
    failed_at: _failedAt,
    failure_code: _failureCode,
    ...pending
  } = clone(value);
  return { ...pending, status: 'pending' };
}

const MANAGED_DUE_ARM = `           OR (EXISTS (
                 SELECT 1 FROM adcp_reporting_managed_bindings binding
                  WHERE binding.configuration_id = obligation.configuration_id
                    AND (
                      -- A managed change after the last transition. Health is
                      -- composed from managed state, but only Core evidence
                      -- and the clock used to schedule a reconcile — so a
                      -- settlement, revocation, receipt, consumer status or
                      -- roster-visible change arriving after a complete left
                      -- that complete persisted and webhooked forever while
                      -- a live read of the same obligation degraded.
                      EXISTS (
                        SELECT 1 FROM adcp_reporting_materializations m
                         WHERE m.obligation_id = obligation.obligation_id
                           AND m.changed_at > watermark.since
                           AND m.changed_at <= $2)
                      OR EXISTS (
                        -- Adjustments are managed health inputs too: after an
                        -- accepted billing receipt, a correction makes the live
                        -- read action_required while the persisted health and
                        -- its webhook stayed complete.
                        SELECT 1 FROM adcp_reporting_adjustments adj
                         WHERE adj.obligation_id = obligation.obligation_id
                           AND adj.recorded_at > watermark.since
                           AND adj.recorded_at <= $2)
                      OR EXISTS (
                        SELECT 1 FROM adcp_reporting_destination_authorizations authz
                         WHERE authz.account_id = binding.account_id
                           AND authz.destination_ref = binding.destination_ref
                           AND GREATEST(authz.changed_at, COALESCE(authz.cleanup_completed_at, authz.changed_at))
                               > watermark.since
                           AND authz.changed_at <= $2)
                      -- Driven from this obligation's subjects into the
                      -- receipt table's subject index. Asking the global
                      -- receipt table which of its rows belong to this
                      -- obligation supplied neither account nor consumer, so
                      -- every candidate obligation in every sweep re-scanned
                      -- the whole receipt history.
                      OR EXISTS (
                        SELECT 1 FROM adcp_reporting_revisions rv
                          JOIN adcp_reporting_receipts receipt
                            ON receipt.receipt_kind = 'revision'
                           AND receipt.subject_id = rv.revision_id
                         WHERE rv.obligation_id = obligation.obligation_id
                           AND receipt.recorded_at > watermark.since
                           AND receipt.recorded_at <= $2)
                      OR EXISTS (
                        SELECT 1 FROM adcp_reporting_adjustments aj
                          JOIN adcp_reporting_receipts receipt
                            ON receipt.receipt_kind = 'adjustment'
                           AND receipt.subject_id = aj.adjustment_id
                         WHERE aj.obligation_id = obligation.obligation_id
                           AND receipt.recorded_at > watermark.since
                           AND receipt.recorded_at <= $2)
                      OR EXISTS (
                        SELECT 1 FROM adcp_reporting_consumer_statuses status
                         WHERE status.obligation_id = obligation.obligation_id
                           AND status.created_at > watermark.since
                           AND status.created_at <= $2)
                      -- An external roster change writes nothing here at all,
                      -- so the only durable trace is the version recorded at
                      -- the last reconcile. A null one means never reconciled.
                      OR state.processed_roster_version IS NULL
                      -- A roster lives outside this database, so the only way
                      -- a change can re-arm anything is if someone records
                      -- it. Every read of the roster publishes the version it
                      -- saw; a difference from what was last reconciled is a
                      -- due condition. Without this the first reconcile made
                      -- processed_roster_version non-null and no later roster
                      -- change could ever schedule work again.
                      OR state.current_roster_version IS DISTINCT FROM state.processed_roster_version
                      -- A retained resource expiring is a health change with
                      -- no row written anywhere, so nothing else can notice it.
                      OR EXISTS (
                        SELECT 1 FROM adcp_reporting_materializations m
                         WHERE m.obligation_id = obligation.obligation_id
                           AND m.status IN ('available', 'delivered')
                           AND (m.data -> 'resource' ->> 'expires_at')::timestamptz <= $2
                           AND (m.data -> 'resource' ->> 'expires_at')::timestamptz
                               > watermark.since)
                    )
               ))
`;

/**
 * The obligated roster the projection and the version must both agree on.
 *
 * A complete roster is authoritative and excludes anyone it does not list.
 * An incomplete one is only a hint, so observed principals are unioned in.
 */
function obligatedConsumerIdsFor(
  supplied: { ids: readonly string[]; complete: boolean },
  observed: readonly string[]
): string[] {
  return supplied.complete === true
    ? [...new Set(supplied.ids)].sort()
    : [...new Set([...supplied.ids, ...observed])].sort();
}

/** Falls back to hashing the resolved roster when the adopter supplies no version. */
function obligatedConsumerRosterVersionFor(
  supplied: { ids: readonly string[]; complete: boolean; version?: string },
  ids: readonly string[]
): string {
  return supplied.version ?? digest({ ids, complete: supplied.complete === true });
}

/** Bounds how much of a sweep is spent re-reading external rosters. */
const MAX_ROSTER_REFRESH_PER_SWEEP = 25;

/** Caps exponential lifecycle backoff so a recovered tenant is retried promptly. */
const MAX_LIFECYCLE_BACKOFF_SECONDS = 900;

/** Renders a timestamptz as an RFC 3339 UTC instant without losing microseconds. */
function rfc3339Microseconds(expression: string): string {
  return `to_char(${expression} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

function rfc3339Milliseconds(expression: string): string {
  return `to_char(${expression} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

function accountLock(accountId: string): string {
  return `adcp-reporting-account:${accountId}`;
}

/**
 * Serializes the orphan collector's delete of an object no record names against a commit that adopts that
 * object without having recorded it. No other delete or commit takes it.
 */
function objectLock(bindingId: string, objectRef: string): string {
  return `adcp-reporting-object:${bindingId}:${objectRef}`;
}

/**
 * Resolves the committed observed-finality baseline of the latest transition.
 *
 * Transitions written from SDK 14 onward carry `finality` in their own row, so
 * the baseline is read straight back. Pre-SDK-14 rows carry none, and their
 * baseline is deliberately **not** reconstructed: nothing already stored proves
 * which revisions had committed when such a row was recorded. The revision
 * payload's `createdAt` ranks creation instants, not commits, so a revision
 * created early and committed late would count as already observed. And
 * `recorded_at` is a `clock_timestamp()` wall clock — it can repeat within a
 * microsecond and it can step backward — so a revision that committed after the
 * transition can still compare equal or earlier. Either rule can conclude
 * `official`, which makes `previousFinality` equal `finality` and silently
 * suppresses the real snapshot→official transition forever.
 *
 * So the baseline is persisted as `'none'` under the caller's account advisory
 * lock and every later read returns that committed value. The cost is at most
 * one redundant finality-only transition per obligation at upgrade, which stays
 * internal activity because the AdCP status webhook is health-only. The benefit
 * is that no real finality change is ever dropped.
 */
async function resolveStoredFinalityBaseline(
  transaction: ReportingPgClient,
  obligationId: string
): Promise<ReportingObservedFinalityV1> {
  const latest = await transaction.query<
    QueryResultRow & { transition_id: string; finality: ReportingObservedFinalityV1 | null }
  >(
    `SELECT transition_id, data->>'finality' AS finality
       FROM adcp_reporting_transitions
      WHERE obligation_id = $1 ORDER BY transition_sequence DESC LIMIT 1
      FOR UPDATE`,
    [obligationId]
  );
  const previous = latest.rows[0];
  if (!previous) return 'none';
  if (previous.finality) return previous.finality;
  await transaction.query(
    `UPDATE adcp_reporting_transitions
        SET data = data || jsonb_build_object('finality', 'none')
      WHERE transition_id = $1 AND NOT (data ? 'finality')`,
    [previous.transition_id]
  );
  return 'none';
}

async function assertNoLegacyPendingTransitions(
  transaction: ReportingLedgerTransactionV1,
  obligationId: string
): Promise<void> {
  const pending = await transaction.query(
    `SELECT transition_id FROM adcp_reporting_transitions
      WHERE obligation_id = $1 AND data->>'notifiedAt' IS NULL
      LIMIT 1`,
    [obligationId]
  );
  if (pending.rowCount !== 0) {
    throw new Error(
      'Drain or explicitly resolve legacy pending reporting transitions before enabling transactional notification activity'
    );
  }
}

/**
 * Translates a writer-fence rejection into actionable guidance.
 *
 * The fence is the only thing that makes "at most one redundant finality-only
 * transition per obligation" enforceable, so a caller that trips it needs to
 * know it wrote a pre-SDK-14 shaped row, not just that a CHECK failed.
 */
async function assertFinalityWriterFence<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (isFinalityWriterFenceViolation(error)) {
      throw new Error(
        'Reporting transition rejected by the finality writer fence: every transition written after ' +
          'REPORTING_LEDGER_FINALITY_WRITER_FENCE_MIGRATION must record an observed finality. Drain pre-SDK-14 ' +
          'writers before installing the fence.',
        { cause: error }
      );
    }
    throw error;
  }
}

function isFinalityWriterFenceViolation(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    const candidate = current as Error & { code?: unknown; constraint?: unknown };
    if (candidate.code === '23514' && candidate.constraint === REPORTING_LEDGER_FINALITY_FENCE_CONSTRAINT) return true;
  }
  return false;
}

function consumerStatusChainKeyForObligation(obligation: ReportingLedgerObligationV1): string {
  return reportingConsumerStatusChainKeyFromIdentityV1({
    delivery_config_id: obligation.delivery_config_id,
    delivery_config_version: obligation.delivery_config_version,
    report_definition_id: obligation.report_definition_id,
    periodStart: obligation.period.start,
    periodEnd: obligation.period.end,
    sourceTimezone: obligation.period.sourceTimezone,
  });
}

function boundedConsumerStatusErrorField(errorField?: string): { errorField?: string } {
  return errorField &&
    !errorField.includes('\u0000') &&
    isWellFormedUnicodeString(errorField) &&
    Buffer.byteLength(errorField, 'utf8') <= REPORTING_CONSUMER_STATUS_ERROR_FIELD_MAX_BYTES
    ? { errorField }
    : {};
}

function boundedConsumerStatusErrorKeyword(errorKeyword?: string): { errorKeyword?: string } {
  return errorKeyword && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(errorKeyword) ? { errorKeyword } : {};
}

function boundedConsumerStatusSafeMessage(safeMessage: string): string {
  const wellFormed = Buffer.from(safeMessage, 'utf8')
    .toString('utf8')
    .replace(/\u0000/g, '\ufffd');
  if (Buffer.byteLength(wellFormed, 'utf8') <= REPORTING_CONSUMER_STATUS_ERROR_MESSAGE_MAX_BYTES) {
    return wellFormed || 'Reporting consumer status was rejected';
  }
  let bounded = '';
  let bytes = 0;
  for (const character of wellFormed) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (bytes + characterBytes > REPORTING_CONSUMER_STATUS_ERROR_MESSAGE_MAX_BYTES) break;
    bounded += character;
    bytes += characterBytes;
  }
  return bounded || 'Reporting consumer status was rejected';
}

function storedResultsJsonBytes(results: unknown[]): number {
  return Buffer.byteLength(JSON.stringify(results), 'utf8');
}

function boundStoredConsumerStatusResults(
  storedResults: StoredConsumerStatusBatchResult[],
  results: ReportingConsumerStatusBatchResultV1[]
): void {
  if (storedResultsJsonBytes(storedResults) <= REPORTING_CONSUMER_STATUS_BATCH_RESULT_MAX_BYTES) return;
  for (let index = storedResults.length - 1; index >= 0; index -= 1) {
    const stored = storedResults[index];
    const result = results[index];
    if (stored?.errorField !== undefined) {
      delete stored.errorField;
      if (result && !('value' in result)) delete result.errorField;
      if (storedResultsJsonBytes(storedResults) <= REPORTING_CONSUMER_STATUS_BATCH_RESULT_MAX_BYTES) return;
    }
  }
  const fallback = 'Reporting consumer status was rejected';
  for (let index = storedResults.length - 1; index >= 0; index -= 1) {
    const stored = storedResults[index];
    const result = results[index];
    if (stored?.kind === 'failed' && stored.safeMessage !== fallback) {
      stored.safeMessage = fallback;
      if (result && !('value' in result)) result.safeMessage = fallback;
      if (storedResultsJsonBytes(storedResults) <= REPORTING_CONSUMER_STATUS_BATCH_RESULT_MAX_BYTES) return;
    }
  }
  throw new RangeError('Reporting consumer status replay metadata exceeds 64 KiB');
}

function checkpointScopeFingerprint(query: ReportingLedgerSnapshotQueryV1): string {
  const sorted = (value: string[]) => [...value].sort();
  return digest({
    account_id: query.account_id,
    ...(query.consumer_id ? { consumer_id: query.consumer_id } : {}),
    ...(query.subscription_principal
      ? {
          subscription_principal: {
            tenantId: query.subscription_principal.tenantId,
            principalId: query.subscription_principal.principalId,
          },
        }
      : {}),
    ...(query.media_buy_ids ? { media_buy_ids: sorted(query.media_buy_ids) } : {}),
    ...(query.delivery_config_ids ? { delivery_config_ids: sorted(query.delivery_config_ids) } : {}),
    ...(query.feed_purposes ? { feed_purposes: sorted(query.feed_purposes) } : {}),
    ...(query.health ? { health: sorted(query.health) } : {}),
    ...(query.finality ? { finality: sorted(query.finality) } : {}),
    ...(query.reporting_revision_id ? { reporting_revision_id: query.reporting_revision_id } : {}),
    ...(query.period ? { period: query.period } : {}),
  });
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * SQL condition: the registered consumer row has not yet passed the change row, in the consumer's
 * own feed order. Every consumer reads `(xid, seq)` order, an account consumer only within its
 * account. A row saved before account feeds carried an `xid` has a NULL `cursor_xid` and holds by
 * `seq` until the consumer saves its next cursor.
 */
function feedConsumerBehindChange(consumer: string, change: string): string {
  return `((${consumer}.account_id IS NULL OR ${consumer}.account_id = ${change}.account_id)
    AND CASE WHEN ${consumer}.cursor_xid IS NULL
             THEN ${change}.seq > ${consumer}.cursor_seq
             ELSE (${change}.xid, ${change}.seq) > (${consumer}.cursor_xid, ${consumer}.cursor_seq) END)`;
}

const DEFAULT_ORPHAN_MIN_AGE_SECONDS = 7 * 24 * 3600;
const MIN_ORPHAN_MIN_AGE_SECONDS = 24 * 3600;
const MAX_ORPHAN_CANDIDATES = 1_000;
/** Deletes between reads of the collector fence within one listing page. */
const ORPHAN_FENCE_RECHECK_DELETES = 25;
/** The suffixes `renderReportingRowObjectKeyV1` gives every key: nothing else under the prefix is a row object. */
const ROW_OBJECT_KEY_SUFFIX = /\.jsonl(\.gz)?$/;

/**
 * One fence a takeover claimed: the bindings that share it, the epoch now held and the highest epoch it replaced.
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export interface ReportingOrphanFenceTakeoverV1 {
  bindingIds: string[];
  epoch: number;
  /** Highest epoch found in the object store before the takeover; `null` when the namespace was never claimed. */
  previousEpoch: number | null;
}

/**
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export interface ReportingOrphanBindingResultV1 {
  bindingId: string;
  /**
   * `complete`: the listing reached its end. `partial`: stopped at `limit`; resume from `cursors`.
   * `failed`: the listing or its provider failed (`error` is the stable code). `unsupported`: the
   * binding's provider has no `list`. `read_only`: skipped because the binding is `readOnly`. `fenced`:
   * another database holds the namespace's collector fence (or this database cannot prove it holds it), so
   * no further object was deleted (`deleted` counts any that went before a mid-pass refusal); `fence` says why.
   */
  status: 'complete' | 'partial' | 'failed' | 'unsupported' | 'read_only' | 'fenced';
  /** Objects the provider listed, including ones dropped as foreign. */
  listed: number;
  /** Old enough, but named by a ledger record or open upload; left alone. */
  referenced: number;
  /** Younger than `minAgeSeconds`, or with no readable write time. */
  tooYoung: number;
  /** Outside the owned prefix or not shaped like a row object; never touched. */
  foreign: number;
  deleted: number;
  /** Dry run only: orphans that a real pass would delete. */
  wouldDelete: number;
  failed: number;
  error?: string;
  /** Set when `status` is `fenced`. */
  fence?: ReportingOrphanFenceRefusalV1;
}

/**
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export interface ReportingOrphanCollectionResultV1 {
  dryRun: boolean;
  listed: number;
  referenced: number;
  tooYoung: number;
  foreign: number;
  deleted: number;
  wouldDelete: number;
  failed: number;
  /** Bindings whose provider cannot list: not covered by this collector. */
  unsupported: string[];
  /** `readOnly` bindings skipped. */
  skippedReadOnly: string[];
  /** Bindings whose collector fence another database holds: no further object was deleted there. See each binding's `fence`. */
  fenced: string[];
  /** Dry run only: the orphans a real pass would delete, at most 1000. */
  candidates: {
    bindingId: string;
    objectRef: string;
    nativeVersionRef: string;
    sizeBytes: number;
    createdAt: string;
  }[];
  /** Resume tokens for bindings whose listing is not finished. Pass back as `cursors`. */
  cursors: Record<string, string>;
  /** Bindings whose listing reached its end this pass. Pass them back as `skipBindings` until every binding has. */
  completed: string[];
  bindings: ReportingOrphanBindingResultV1[];
}

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
}

function withoutRows<T extends { rows: unknown }>(value: T): Omit<T, 'rows'> {
  const { rows: _rows, ...rest } = value;
  return rest;
}

/** Restore rows the caller already holds onto a stored document that omits them. */
function withRows<T extends { rows: Record<string, unknown>[] }>(value: T, rows: Record<string, unknown>[]): T {
  return Array.isArray(value.rows) ? value : { ...value, rows: clone(rows) };
}

/** One entry of a write intent's `created_objects`; an older writer records `objectKey` and `nativeVersion`. */
interface RecordedIntentObject {
  object_ref?: string;
  native_version_ref?: string;
  objectKey?: string;
  nativeVersion?: string;
}

/** The objects a write intent recorded, reading both the current keys and an older writer's pre-alignment keys. */
function recordedIntentObjects(
  entries: readonly RecordedIntentObject[] | undefined
): { objectRef: string; nativeVersionRef: string }[] {
  return (entries ?? [])
    .map(entry => ({
      objectRef: entry.object_ref ?? entry.objectKey,
      nativeVersionRef: entry.native_version_ref ?? entry.nativeVersion,
    }))
    .filter(
      (object): object is { objectRef: string; nativeVersionRef: string } =>
        typeof object.objectRef === 'string' && typeof object.nativeVersionRef === 'string'
    );
}

/** The part of a pool or transaction client the reference check needs. */
interface RowObjectQueryable {
  query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
}

/** Locations for an object-kind row set: freshly uploaded under an intent, or shared from identical rows. */
type RowSetUploadV1 =
  | { locators: ReportingRowChunkLocatorV1[]; ownerToken: string; sharedFrom?: undefined }
  | { locators: ReportingRowChunkLocatorV1[]; sharedFrom: string; ownerToken?: undefined };
