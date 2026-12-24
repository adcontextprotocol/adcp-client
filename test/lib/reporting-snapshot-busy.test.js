const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const {
  createReportingStatusHandler,
  createSyncReportingStatusHandler,
} = require('../../dist/lib/reporting/ledger/index.js');
const { validateResponse } = require('../../dist/lib/validation/schema-validator.js');
const { MemoryLedgerStore } = require('../helpers/memory-reporting-ledger-store.js');

function busy() {
  const error = new Error('Reporting ledger is busy with other snapshots');
  error.name = 'ReportingLedgerSnapshotBusyError';
  return error;
}

function statementStore(readSnapshotPage) {
  return {
    getConsumerStatusBatchReplay: async () => undefined,
    listConfigurations: async () => [
      {
        configurationId: 'busy-configuration',
        account: { account_id: 'account-a' },
        delivery_config_id: 'delivery_config_0001',
        delivery_config_version: 1,
        report_definition_id: 'report_definition_0001',
        sourceTimezone: 'UTC',
        requiredFinality: 'snapshot',
        installedAt: '2026-09-01T00:00:00Z',
        schedule: {
          anchor: '2026-09-01T00:00:00Z',
          periodMilliseconds: 86_400_000,
          deliverySlaMilliseconds: 0,
        },
      },
    ],
    getObligation: async () => null,
    getRevisionMetadata: async () => null,
    readSnapshotPage,
    syncConsumerStatusBatch: async () => [],
  };
}

const statementRequest = {
  account: { account_id: 'account-a' },
  idempotency_key: 'busy-snapshot-statement-0001',
  statuses: [
    {
      reporting_status_id: 'reporting_status_0001',
      delivery_config_id: 'delivery_config_0001',
      delivery_config_version: 1,
      report_definition_id: 'report_definition_0001',
      period: { start: '2026-09-01T00:00:00Z', end: '2026-09-02T00:00:00Z', source_timezone: 'UTC' },
      consumer_status: 'obligation_missing',
      status_as_of: '2026-09-03T00:00:00Z',
      seller_ledger_snapshot_id: 'snapshot-busy-0001',
      seller_ledger_as_of: '2026-09-03T00:00:00Z',
    },
  ],
};

const retryable = ({ code, recovery, retry_after }) => ({ code, recovery, retry_after });
const expected = { code: 'SERVICE_UNAVAILABLE', recovery: 'transient', retry_after: 5 };

describe('a store that is busy with other snapshots', () => {
  test('answers a status read with a retryable failure on the first and on a later page', async () => {
    const store = new MemoryLedgerStore();
    store.createSnapshot = async () => {
      throw busy();
    };
    store.readSnapshotPage = async () => {
      throw busy();
    };
    const handler = createReportingStatusHandler(store);
    const cursor = Buffer.from(JSON.stringify({ snapshotId: 'snapshot_busy', offset: 50 })).toString('base64url');

    for (const pagination of [{}, { cursor }]) {
      const response = await handler(
        { account: { account_id: 'account-a' }, view: 'periods', pagination },
        { account: { account_id: 'account-a' } }
      );
      assert.equal(response.status, 'failed');
      assert.equal(response.failure_kind, 'operational');
      assert.deepEqual(response.errors.map(retryable), [expected]);
      assert.equal(validateResponse('get_reporting_status', response, '3.2.1').valid, true);
    }
  });

  test('asks a buyer to retry statements whose snapshot it could not check', async () => {
    let recorded = 0;
    const store = {
      ...statementStore(async () => {
        throw busy();
      }),
      syncConsumerStatusBatch: async () => {
        recorded += 1;
        return [];
      },
    };
    const handler = createSyncReportingStatusHandler(store, {
      resolveConsumerId: () => 'consumer-1',
      now: () => new Date('2026-09-03T00:00:00Z'),
    });

    const response = await handler(statementRequest, { account: { id: 'account-a' } });

    assert.equal(response.results[0].result, 'failed');
    assert.deepEqual(response.results[0].errors.map(retryable), [expected]);
    assert.equal(recorded, 0, 'a statement was recorded without checking its snapshot');
  });
});

describe('a request the caller can abandon', () => {
  test('hands its signal to the store for the first page, a later page and a statement check', async () => {
    const received = [];
    const store = new MemoryLedgerStore();
    store.createSnapshot = async (query, options) => {
      received.push(options?.signal);
      return { snapshotId: 'snapshot_signal', obligations: [], revisions: [], adjustments: [] };
    };
    store.readSnapshotPage = async (snapshotId, accountId, cursor, limit, options) => {
      received.push(options?.signal);
      throw busy();
    };
    const request = new AbortController();
    await createReportingStatusHandler(store)(
      { account: { account_id: 'account-a' }, view: 'periods' },
      { account: { account_id: 'account-a' }, signal: request.signal }
    );
    assert.deepEqual(received, [request.signal, request.signal]);

    received.length = 0;
    await createSyncReportingStatusHandler(statementStore(store.readSnapshotPage), {
      resolveConsumerId: () => 'consumer-1',
      now: () => new Date('2026-09-03T00:00:00Z'),
    })(statementRequest, { account: { id: 'account-a' }, signal: request.signal });
    assert.deepEqual(received, [request.signal]);
  });
});
