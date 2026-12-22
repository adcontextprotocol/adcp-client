// adcp-client#3846: MCPWebhookPayloadSchema validates `result` against an
// untagged union, so a result passes when any task's schema accepts it.
// parseMCPWebhookPayload follows the release's JSON Schema (including its
// if/then rules) and also checks a completed/failed result against the
// response schema of the envelope's task_type, as the schema requires.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseMCPWebhookPayload: parse } = require('../../dist/lib/webhooks');
const { getSchemaDocumentByRef } = require('../../dist/lib/schemas');
const { ADCP_VERSION } = require('../../dist/lib');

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
    ['media_buy_delivery', { status: 'working' }],
  ]) {
    const parsed = parse(webhook(taskType, 'working', result));
    assert.equal(parsed.ok, true, `${taskType}: ${parsed.message}`);
    assert.equal(parsed.resultSchema, 'async_response_data');
  }
});

test('accepts every example of the release envelope schema', () => {
  const { schema } = getSchemaDocumentByRef('core/mcp-webhook-payload.json', ADCP_VERSION);
  assert.ok(schema.examples.length > 0);
  for (const { description, data } of schema.examples) {
    const parsed = parse(data);
    assert.equal(parsed.ok, true, `${description}: ${parsed.message}`);
    assert.equal(parsed.taskType, data.task_type);
    assert.deepEqual(parsed.result, data.result);
  }
});

test("still accepts the issue's failed create_media_buy result as create_media_buy", () => {
  const parsed = parse(webhook('create_media_buy', 'failed', FAILED_CREATE_MEDIA_BUY_RESULT));
  assert.equal(parsed.ok, true, parsed.message);
  assert.equal(parsed.resultSchema, 'task_response');
  assert.deepEqual(parsed.result, FAILED_CREATE_MEDIA_BUY_RESULT);
});

test('returns an explicit error for a task_type the release does not define', () => {
  const parsed = parse(webhook('not_a_task', 'completed', GET_PRODUCTS_RESULT));
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'webhook_unknown_task_type');
});

test('reports envelope errors separately from result errors', () => {
  const { timestamp: _omitted, ...withoutTimestamp } = webhook('get_products', 'completed', GET_PRODUCTS_RESULT);
  const parsed = parse(withoutTimestamp);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'webhook_envelope_invalid');
  assert.deepEqual(parse('{').errors, ['Webhook body must be valid JSON within 16 MiB and 64 nesting levels.']);
});

test('accepts an envelope without result and parses raw JSON bytes', () => {
  const parsed = parse(Buffer.from(JSON.stringify(webhook('create_media_buy', 'submitted'))));
  assert.equal(parsed.ok, true, parsed.message);
  assert.equal(parsed.resultSchema, 'none');
});
