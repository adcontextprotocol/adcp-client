// adcp-client#3846: MCPWebhookPayloadSchema validates `result` against an
// untagged union, so a result passes when any task's schema accepts it.
// parseMCPWebhookPayload follows the release's JSON Schema (including its
// if/then rules) and also checks a completed/failed result, and every
// media_buy_delivery report, against the schema of the envelope's task_type.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseMCPWebhookPayload: parse } = require('../../dist/lib/webhooks');
const { getSchemaDocumentByRef } = require('../../dist/lib/schemas');
const { ADCP_VERSION, DEFAULT_ADCP_VERSION, ConfigurationError } = require('../../dist/lib');

const ENVELOPE = {
  idempotency_key: 'whk_0123456789abcdef',
  operation_id: 'op_1',
  task_id: 'task_1',
  timestamp: '2026-01-01T00:00:00Z',
};

// The issue's failed create_media_buy result. get_products accepts it too.
const FAILED_CREATE_MEDIA_BUY_RESULT = {
  confirmed_at: null,
  media_buy_id: '',
  packages: [],
  revision: 1,
  status: 'failed',
};

const GET_PRODUCTS_RESULT = { status: 'completed', products: [], cache_scope: 'public' };

const DELIVERY_REPORT = {
  notification_type: 'delayed',
  reporting_period: { start: '2026-10-19T00:00:00Z', end: '2026-10-20T00:00:00Z' },
  currency: 'USD',
  media_buy_deliveries: [
    {
      media_buy_id: 'mb1',
      status: 'active',
      currency: 'USD',
      totals: { spend: 1 },
      by_package: [{ package_id: 'p', spend: 1, currency: 'USD', pricing_model: 'cpm', rate: 1 }],
    },
  ],
};

// A failed create_media_buy result in each earlier release's own shape. The
// issue's fixture (failed status, null confirmed_at, no errors) is a 3.2+
// shape: 3.0 and 3.1 require errors[] on a failed result.
const FAILED_CREATE_MEDIA_BUY_BY_RELEASE = {
  '3.0': { errors: [{ code: 'BUDGET_TOO_LOW', message: 'Budget is below the minimum.' }] },
  3.1: { status: 'failed', errors: [{ code: 'BUDGET_TOO_LOW', message: 'Budget is below the minimum.' }] },
  3.2: FAILED_CREATE_MEDIA_BUY_RESULT,
};

function webhook(taskType, status, result) {
  return { ...ENVELOPE, task_type: taskType, status, ...(result === undefined ? {} : { result }) };
}

test('rejects a create_media_buy result that only the get_products schema accepts', () => {
  const parsed = parse(webhook('create_media_buy', 'failed', { ...FAILED_CREATE_MEDIA_BUY_RESULT, packages: 'none' }));
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'webhook_result_invalid');
  assert.ok(
    parsed.errors.some(error => error.startsWith('result.packages')),
    parsed.message
  );
});

test('rejects a terminal result that belongs to another task', () => {
  const parsed = parse(webhook('update_media_buy', 'completed', GET_PRODUCTS_RESULT));
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'webhook_result_invalid');
});

test('enforces the envelope rule that a rejected get_products result matches get-products-rejected', () => {
  for (const result of [{ status: 'rejected' }, { status: 'rejected', products: [] }]) {
    const parsed = parse(webhook('get_products', 'completed', result));
    assert.equal(parsed.ok, false, JSON.stringify(result));
    assert.equal(parsed.code, 'webhook_result_invalid');
  }
  const rejected = { status: 'rejected', reason: 'The brief targets inventory this seller does not sell.' };
  assert.equal(parse(webhook('get_products', 'completed', rejected)).ok, true);
});

test('accepts interim results the release schema accepts for the task_type', () => {
  for (const [taskType, result] of [
    ['get_creative_features', { status: 'working', percentage: 50 }],
    ['preview_creative', { status: 'working' }],
  ]) {
    const parsed = parse(webhook(taskType, 'working', result));
    assert.equal(parsed.ok, true, `${taskType}: ${parsed.message}`);
    assert.equal(parsed.resultValidation, 'async_response_data');
  }
});

test('checks a media_buy_delivery result against the delivery report schema at every status', () => {
  const delayed = parse(webhook('media_buy_delivery', 'working', DELIVERY_REPORT));
  assert.equal(delayed.ok, true, delayed.message);
  assert.equal(delayed.resultValidation, 'task_response');
  for (const result of [{ status: 'working' }, GET_PRODUCTS_RESULT]) {
    const parsed = parse(webhook('media_buy_delivery', 'working', result));
    assert.equal(parsed.ok, false, JSON.stringify(result));
    assert.equal(parsed.code, 'webhook_result_invalid');
  }
});

// The 3.1 and 3.2 terminal examples violate their own release's task response
// schemas (a completed create_media_buy without confirmed_at and revision, a
// failed sync_creatives without status), so only these releases are pinned.
for (const adcpVersion of ['3.0', DEFAULT_ADCP_VERSION, ADCP_VERSION]) {
  test(`accepts every example of the ${adcpVersion} envelope schema`, () => {
    const { schema } = getSchemaDocumentByRef('core/mcp-webhook-payload.json', adcpVersion);
    assert.ok(schema.examples.length > 0);
    for (const [index, example] of schema.examples.entries()) {
      // AdCP 3 wraps each example with a description; AdCP 4 lists the payloads themselves.
      const data = example.data ?? example;
      const parsed = parse(data, { adcpVersion });
      assert.equal(parsed.ok, true, `example ${index}: ${parsed.message}`);
      assert.equal(parsed.taskType, data.task_type);
      assert.deepEqual(parsed.result, data.result);
    }
  });
}

for (const [adcpVersion, failedResult] of Object.entries(FAILED_CREATE_MEDIA_BUY_BY_RELEASE)) {
  test(`dispatches a failed create_media_buy result by task_type at AdCP ${adcpVersion}`, () => {
    const accepted = parse(webhook('create_media_buy', 'failed', failedResult), { adcpVersion });
    assert.equal(accepted.ok, true, accepted.message);
    assert.equal(accepted.adcpVersion, adcpVersion);
    const invalid = { ...FAILED_CREATE_MEDIA_BUY_RESULT, packages: 'none' };
    const rejected = parse(webhook('create_media_buy', 'failed', invalid), { adcpVersion });
    assert.equal(rejected.code, 'webhook_result_invalid');
  });
}

test('throws ConfigurationError for a release the SDK does not bundle', () => {
  const body = webhook('create_media_buy', 'failed', FAILED_CREATE_MEDIA_BUY_RESULT);
  assert.throws(() => parse(body, { adcpVersion: '9.9' }), ConfigurationError);
});

test("still accepts the issue's failed create_media_buy result as create_media_buy", () => {
  const parsed = parse(webhook('create_media_buy', 'failed', FAILED_CREATE_MEDIA_BUY_RESULT));
  assert.equal(parsed.ok, true, parsed.message);
  assert.equal(parsed.resultValidation, 'task_response');
  assert.deepEqual(parsed.result, FAILED_CREATE_MEDIA_BUY_RESULT);
});

test('returns an explicit error for a task_type outside the release enum', () => {
  for (const taskType of ['not_a_task', 'get_adcp_capabilities', 'comply_test_controller']) {
    const parsed = parse(webhook(taskType, 'completed', GET_PRODUCTS_RESULT));
    assert.equal(parsed.code, 'webhook_unknown_task_type', taskType);
  }
});

test('reports envelope errors separately from result errors', () => {
  const { timestamp: _omitted, ...withoutTimestamp } = webhook('get_products', 'completed', GET_PRODUCTS_RESULT);
  const parsed = parse(withoutTimestamp);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'webhook_envelope_invalid');
  const brokenBoth = parse({ ...withoutTimestamp, task_type: 'update_media_buy' });
  assert.equal(brokenBoth.code, 'webhook_envelope_invalid');
  assert.ok(
    brokenBoth.errors.some(error => error.startsWith('timestamp')),
    brokenBoth.message
  );
  assert.deepEqual(parse('{').errors, ['Webhook body must be valid JSON within 16 MiB and 64 nesting levels.']);
});

test('accepts an envelope without result and parses raw JSON bytes', () => {
  const parsed = parse(Buffer.from(JSON.stringify(webhook('create_media_buy', 'submitted'))));
  assert.equal(parsed.ok, true, parsed.message);
  assert.equal(parsed.resultValidation, 'none');
});
