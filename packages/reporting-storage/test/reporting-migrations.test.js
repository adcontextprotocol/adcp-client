const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const {
  REPORTING_CONFIGURATION_PLANNING_END_MIGRATION,
  REPORTING_CONFIGURATION_PROJECTION_FENCE_MIGRATION,
  REPORTING_LEDGER_MIGRATION,
  REPORTING_LEDGER_SNAPSHOT_SHARDS_MIGRATION,
  REPORTING_REVISION_SLICE_HISTORY_MIGRATION,
  REPORTING_REVISION_SLICE_HISTORY_TRIGGER_MIGRATION,
  PostgresReportingLedgerStore,
} = require('@adcp/reporting-storage');
const { REPORTING_NOTIFICATION_ACTIVITY_MIGRATION } = require('@adcp/reporting-storage/notifications');

describe('Reliable Reporting migrations', () => {
  test('exports one idempotent migration for the complete store surface', () => {
    for (const table of [
      'configurations',
      'obligations',
      'revisions',
      'adjustments',
      'consumer_statuses',
      'issues',
      'snapshots',
      'checkpoints',
    ]) {
      assert.match(REPORTING_LEDGER_MIGRATION, new RegExp(`CREATE TABLE IF NOT EXISTS adcp_reporting_${table}`));
    }
    assert.doesNotMatch(REPORTING_LEDGER_MIGRATION, /adcp_reporting_revision_slice_history/);
    assert.doesNotMatch(REPORTING_LEDGER_MIGRATION, /adcp_reporting_configuration_projection_fences/);
    assert.equal(REPORTING_REVISION_SLICE_HISTORY_MIGRATION, 'SELECT 1');
    assert.match(
      REPORTING_NOTIFICATION_ACTIVITY_MIGRATION,
      /CREATE TABLE IF NOT EXISTS "adcp_reporting_notification_activity"/
    );
    for (const sql of [REPORTING_LEDGER_MIGRATION, REPORTING_CONFIGURATION_PLANNING_END_MIGRATION]) {
      assert.match(sql, /jsonb_typeof\(data->'planningEnd'\) = 'string'/);
      assert.match(sql, /\) IS TRUE/);
    }
    assert.match(REPORTING_CONFIGURATION_PROJECTION_FENCE_MIGRATION, /expected_configuration_id TEXT/);
    assert.match(REPORTING_CONFIGURATION_PROJECTION_FENCE_MIGRATION, /planning_end_expected BOOLEAN NOT NULL/);
    assert.doesNotMatch(REPORTING_CONFIGURATION_PROJECTION_FENCE_MIGRATION, /REFERENCES/);
  });

  test('the store lists its ledger migrations for service.setup.migrations', () => {
    const store = new PostgresReportingLedgerStore(
      { query: async () => ({ rows: [] }), connect: async () => ({}) },
      {
        acknowledgeIsolatedDatabase: true,
      }
    );
    assert.deepEqual(store.migrations, [
      REPORTING_LEDGER_MIGRATION,
      REPORTING_CONFIGURATION_PLANNING_END_MIGRATION,
      REPORTING_CONFIGURATION_PROJECTION_FENCE_MIGRATION,
      REPORTING_REVISION_SLICE_HISTORY_MIGRATION,
      REPORTING_REVISION_SLICE_HISTORY_TRIGGER_MIGRATION,
      REPORTING_LEDGER_SNAPSHOT_SHARDS_MIGRATION,
    ]);
    assert.equal(Object.isFrozen(store.migrations), true);
  });
});
