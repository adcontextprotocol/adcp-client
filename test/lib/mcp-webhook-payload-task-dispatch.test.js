// adcp-client#3846: the exported MCPWebhookPayloadSchema validates `result`
// against the async result schemas of the envelope's `task_type`. The untagged
// AdCPAsyncResponseDataSchema union stops at the first arm that parses, so on
// its own it read a failed create_media_buy result as a get_products response
// and accepted results that are invalid for the task that sent them.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const SCHEMAS_MODULE = '../../dist/lib/types/schemas.generated.js';

const ENVELOPE = {
  idempotency_key: 'whk_0123456789abcdef',
  operation_id: 'op_1',
  task_id: 'task_1',
  status: 'completed',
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

// A get_products result: no media-buy, creative, proposal, catalog or delivery arm accepts it.
const GET_PRODUCTS_RESULT = { status: 'completed', products: [], cache_scope: 'public' };

// Each result is valid for some arm of the untagged union but not for the
// listed task, so only a dispatch on task_type rejects it.
const RESULTS_INVALID_FOR_TASK = [
  ['create_media_buy', { ...FAILED_CREATE_MEDIA_BUY_RESULT, packages: 'none' }],
  ['update_media_buy', GET_PRODUCTS_RESULT],
  ['buy_products', GET_PRODUCTS_RESULT],
  ['accept_proposal', GET_PRODUCTS_RESULT],
  ['control_media_buy', GET_PRODUCTS_RESULT],
  ['request_proposals', GET_PRODUCTS_RESULT],
  ['refine_proposals', GET_PRODUCTS_RESULT],
  ['decline_proposals', GET_PRODUCTS_RESULT],
  ['media_buy_delivery', GET_PRODUCTS_RESULT],
  ['sync_creatives', GET_PRODUCTS_RESULT],
  ['build_creative', GET_PRODUCTS_RESULT],
  ['preview_creative', GET_PRODUCTS_RESULT],
  ['get_creative_features', GET_PRODUCTS_RESULT],
  ['sync_catalogs', GET_PRODUCTS_RESULT],
  ['get_signals', { status: 'completed', signals: 'none' }],
  ['get_products', { status: 'completed', products: 'none', media_buy_id: 'mb_1', packages: [] }],
];

function webhook(taskType, result) {
  return { ...ENVELOPE, task_type: taskType, ...(result === undefined ? {} : { result }) };
}

describe('MCPWebhookPayloadSchema dispatches result by task_type', () => {
  let schemas;

  test('loads the generated schemas', async () => {
    schemas = await import(SCHEMAS_MODULE);
    assert.ok(schemas.MCPWebhookPayloadSchema);
  });

  test("accepts the issue's failed create_media_buy result as create_media_buy", () => {
    const parsed = schemas.MCPWebhookPayloadSchema.parse(webhook('create_media_buy', FAILED_CREATE_MEDIA_BUY_RESULT));
    assert.deepEqual(parsed.result, FAILED_CREATE_MEDIA_BUY_RESULT);
  });

  for (const [taskType, result] of RESULTS_INVALID_FOR_TASK) {
    test(`rejects a ${taskType} result that only another task's arm accepts`, () => {
      assert.equal(schemas.AdCPAsyncResponseDataSchema.safeParse(result).success, true);
      const outcome = schemas.MCPWebhookPayloadSchema.safeParse(webhook(taskType, result));
      assert.equal(outcome.success, false);
      assert.ok(
        outcome.error.issues.every(issue => issue.path[0] === 'result'),
        JSON.stringify(outcome.error.issues)
      );
    });
  }

  test('accepts a result that is valid for its own task', () => {
    assert.equal(schemas.MCPWebhookPayloadSchema.safeParse(webhook('get_products', GET_PRODUCTS_RESULT)).success, true);
    const submitted = { status: 'submitted', task_id: 'task_2' };
    assert.equal(schemas.MCPWebhookPayloadSchema.safeParse(webhook('buy_products', submitted)).success, true);
  });

  test('keeps the whole union for task types without async result schemas', () => {
    const outcome = schemas.MCPWebhookPayloadSchema.safeParse(webhook('sync_accounts', GET_PRODUCTS_RESULT));
    assert.equal(outcome.success, true);
  });

  test('keeps result optional and rejects task types outside the enum', () => {
    assert.equal(schemas.MCPWebhookPayloadSchema.safeParse(webhook('create_media_buy')).success, true);
    const outcome = schemas.MCPWebhookPayloadSchema.safeParse(webhook('not_a_task', GET_PRODUCTS_RESULT));
    assert.equal(outcome.success, false);
    assert.deepEqual(outcome.error.issues[0].path, ['task_type']);
  });

  test('keeps unknown envelope fields', () => {
    const parsed = schemas.MCPWebhookPayloadSchema.parse({ ...webhook('get_products', GET_PRODUCTS_RESULT), extra: 1 });
    assert.equal(parsed.extra, 1);
  });
});
