const assert = require('node:assert/strict');
const { test } = require('node:test');

const { loadReportingLedger } = require('@adcp/sdk');
const {
  createReportingStatusHandler,
  isReportingLedgerCapacityError,
  ReportingLedgerCapacityError,
  REPORTING_LEDGER_CAPACITY_ERROR_CODE,
} = require('@adcp/sdk/reporting/ledger');
const { TOOL_RESPONSE_SCHEMAS } = require('@adcp/sdk/schemas');

test('snapshot capacity errors retain one code across storage, seller response, SDK, and wire', async () => {
  const thrown = new ReportingLedgerCapacityError('Reporting ledger snapshot exceeds the expanded byte limit');
  assert.equal(thrown.code, REPORTING_LEDGER_CAPACITY_ERROR_CODE);
  assert.equal(isReportingLedgerCapacityError(thrown), true);
  const handler = createReportingStatusHandler({
    async createSnapshot() {
      throw thrown;
    },
  });
  const response = await handler(
    { account: { account_id: 'account-1' }, view: 'periods' },
    { account: { id: 'account-1' } }
  );
  assert.deepEqual(response, {
    adcp_version: '3.3',
    status: 'failed',
    view: 'periods',
    failure_kind: 'operational',
    errors: [
      {
        code: REPORTING_LEDGER_CAPACITY_ERROR_CODE,
        message: 'Reporting status exceeds the supported read capacity.',
        recovery: 'correctable',
      },
    ],
  });
  assert.equal(TOOL_RESPONSE_SCHEMAS.get_reporting_status.safeParse(response).success, true);
  await assert.rejects(
    loadReportingLedger(
      {
        async getReportingStatus() {
          return response;
        },
      },
      { account: { account_id: 'account-1' } }
    ),
    error => {
      assert.equal(error.code, REPORTING_LEDGER_CAPACITY_ERROR_CODE);
      assert.equal(error.failure_kind, 'operational');
      assert.deepEqual(error.errors, response.errors);
      assert.equal(error.retryable, undefined);
      return true;
    }
  );
});
