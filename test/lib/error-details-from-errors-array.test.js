// Regression tests for adcp-client#3473: an error a seller returns in the
// response body's `errors[]` must project onto `AdcpErrorInfo` exactly like the
// same error sent as the `adcp_error` envelope, including `details`, `field`,
// `suggestion`, `issues` and `retry_after`.

const { test, describe, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert');

const { extractAdcpErrorInfo } = require('../../dist/lib/utils/error-extraction.js');
const { getRetryDelay } = require('../../dist/lib/utils/retry.js');
const {
  TaskExecutor,
  ProtocolClient,
  ActionNotAllowedError,
  IdempotencyConflictError,
  IdempotencyExpiredError,
  AccountNotFoundError,
} = require('../../dist/lib/index.js');

const MS_PER_SECOND = 1000;
const RETRY_AFTER_SECONDS = 30;
const RETRY_AFTER_MS = RETRY_AFTER_SECONDS * MS_PER_SECOND;
const MALFORMED_RETRY_AFTER_VALUES = ['soon', '', -5, '-5', Number.NaN, Number.POSITIVE_INFINITY];
const NUMERIC_STRING_RETRY_AFTER = String(RETRY_AFTER_SECONDS);

// Every field has the wrong type for `core/error.json`; none may reach adcpError.
const WRONGLY_TYPED_ERROR = { code: 'CONFLICT', message: 42, field: 7, suggestion: {}, details: ['x'] };

const ACTION_NOT_ALLOWED_ERROR = {
  code: 'ACTION_NOT_ALLOWED',
  message: 'Cannot pause a completed media buy',
  details: { attempted_action: 'pause', reason: 'wrong_status' },
};

const MCP_AGENT = { id: 'seller-mcp', name: 'Seller', agent_uri: 'https://seller.test/mcp', protocol: 'mcp' };
const CONTROL_REQUEST = {
  account: { account_id: 'acct_1' },
  media_buy_id: 'mb_1',
  revision: 1,
  paused: true,
  idempotency_key: 'idem-1234567890123456',
};

const FULL_ERROR = {
  code: 'PRODUCT_UNAVAILABLE',
  message: 'Forecast cannot cover the requested budget',
  recovery: 'correctable',
  field: 'packages[3].budget',
  suggestion: 'Lower the budget to 12000 or less',
  retry_after: RETRY_AFTER_SECONDS,
  details: { max_bookable_budget: 12000, currency: 'USD' },
  issues: [{ pointer: '/packages/3/budget', message: 'exceeds forecast', keyword: 'maximum' }],
  buyer_reason: { code: 'PRODUCT_UNAVAILABLE', message: 'Not enough inventory for this budget' },
  mutation_outcome: 'not_applied',
};

const EXPECTED_FULL_INFO = {
  code: 'PRODUCT_UNAVAILABLE',
  message: 'Forecast cannot cover the requested budget',
  recovery: 'correctable',
  field: 'packages[3].budget',
  suggestion: 'Lower the budget to 12000 or less',
  retry_after: RETRY_AFTER_SECONDS,
  retryAfterMs: RETRY_AFTER_MS,
  details: { max_bookable_budget: 12000, currency: 'USD' },
  issues: [{ pointer: '/packages/3/budget', message: 'exceeds forecast', keyword: 'maximum' }],
  buyer_reason: { code: 'PRODUCT_UNAVAILABLE', message: 'Not enough inventory for this budget' },
  mutation_outcome: 'not_applied',
};

// The three refusals the issue names, where `details` is what the buyer acts on.
const DETAIL_CARRYING_ERRORS = [
  { code: 'CONFLICT', message: 'm', details: { error_code: 'REVISION_MISMATCH' } },
  { code: 'REQUOTE_REQUIRED', message: 'm', details: { envelope_field: 'packages[0].budget' } },
  {
    code: 'ACTION_NOT_ALLOWED',
    message: 'm',
    details: { attempted_action: 'pause', reason: 'media buy already completed' },
  },
];

describe('extractAdcpErrorInfo — errors[] matches adcp_error (#3473)', () => {
  test('a fully populated errors[0] projects every field', () => {
    assert.deepStrictEqual(extractAdcpErrorInfo({ errors: [FULL_ERROR] }), EXPECTED_FULL_INFO);
  });

  test('a seller-sent errors[] entry is never marked synthetic', () => {
    // `synthetic` flags only the adcp_error the SDK builds from raw text.
    assert.deepStrictEqual(extractAdcpErrorInfo({ errors: [{ ...FULL_ERROR, synthetic: true }] }), EXPECTED_FULL_INFO);
  });

  test('errors[0] and the adcp_error envelope give the same AdcpErrorInfo', () => {
    assert.deepStrictEqual(
      extractAdcpErrorInfo({ errors: [FULL_ERROR] }),
      extractAdcpErrorInfo({ adcp_error: FULL_ERROR })
    );
  });

  for (const error of DETAIL_CARRYING_ERRORS) {
    test(`${error.code}: details survive in both forms`, () => {
      const fromErrors = extractAdcpErrorInfo({ errors: [error] });
      assert.deepStrictEqual(fromErrors.details, error.details);
      assert.deepStrictEqual(fromErrors, extractAdcpErrorInfo({ adcp_error: error }));
    });
  }

  test('projects the first entry only; later entries stay on the body', () => {
    const second = { code: 'BUDGET_TOO_LOW', message: 'second package', field: 'packages[4].budget' };
    const info = extractAdcpErrorInfo({ errors: [FULL_ERROR, second] });
    assert.deepStrictEqual(info, EXPECTED_FULL_INFO);
  });

  test('a message-less entry falls back to the code in both forms', () => {
    const error = { code: 'CONFLICT' };
    const fromErrors = extractAdcpErrorInfo({ errors: [error] });
    assert.strictEqual(fromErrors.message, 'CONFLICT');
    assert.deepStrictEqual(fromErrors, extractAdcpErrorInfo({ adcp_error: error }));
  });

  test('malformed issues[] on errors[0] are filtered like on adcp_error', () => {
    const error = {
      code: 'VALIDATION_ERROR',
      message: 'm',
      issues: [
        { pointer: '/ok', message: 'kept', keyword: 'type' },
        { pointer: '/no_keyword', message: 'dropped' },
      ],
    };
    const fromErrors = extractAdcpErrorInfo({ errors: [error] });
    assert.deepStrictEqual(fromErrors.issues, [{ pointer: '/ok', message: 'kept', keyword: 'type' }]);
    assert.deepStrictEqual(fromErrors, extractAdcpErrorInfo({ adcp_error: error }));
  });

  for (const retryAfter of MALFORMED_RETRY_AFTER_VALUES) {
    test(`a malformed retry_after (${String(retryAfter)}) is dropped in both forms`, () => {
      const error = { code: 'RATE_LIMITED', message: 'slow down', retry_after: retryAfter };
      for (const body of [{ errors: [error] }, { adcp_error: error }]) {
        const info = extractAdcpErrorInfo(body);
        assert.ok(!('retry_after' in info));
        assert.ok(!('retryAfterMs' in info));
      }
    });
  }

  test('a numeric-string retry_after is converted to seconds in both forms', () => {
    const error = { code: 'RATE_LIMITED', message: 'slow down', retry_after: NUMERIC_STRING_RETRY_AFTER };
    for (const body of [{ errors: [error] }, { adcp_error: error }]) {
      const info = extractAdcpErrorInfo(body);
      assert.strictEqual(info.retry_after, RETRY_AFTER_SECONDS);
      assert.strictEqual(info.retryAfterMs, RETRY_AFTER_MS);
    }
  });

  test('wrongly typed message, field, suggestion and details are not copied in both forms', () => {
    for (const body of [{ errors: [WRONGLY_TYPED_ERROR] }, { adcp_error: WRONGLY_TYPED_ERROR }]) {
      const info = extractAdcpErrorInfo(body);
      assert.strictEqual(info.message, 'CONFLICT');
      assert.ok(!('field' in info));
      assert.ok(!('suggestion' in info));
      assert.ok(!('details' in info));
    }
  });

  test('a zero retry_after is kept', () => {
    const info = extractAdcpErrorInfo({ errors: [{ code: 'RATE_LIMITED', message: 'm', retry_after: 0 }] });
    assert.strictEqual(info.retry_after, 0);
    assert.strictEqual(info.retryAfterMs, 0);
  });
});

describe('TaskExecutor — failed result keeps errors[0] fields (#3473)', () => {
  let originalCallTool;

  beforeEach(() => {
    originalCallTool = ProtocolClient.callTool;
  });
  afterEach(() => {
    ProtocolClient.callTool = originalCallTool;
  });

  async function runWithBody(body) {
    ProtocolClient.callTool = mock.fn(async () => ({ structuredContent: body }));
    const executor = new TaskExecutor({ strictSchemaValidation: false });
    return executor.executeTask(MCP_AGENT, 'control_media_buy', CONTROL_REQUEST);
  }

  test("the issue's errors[] body keeps details on adcpError", async () => {
    const result = await runWithBody({ errors: [DETAIL_CARRYING_ERRORS[0]] });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.status, 'failed');
    assert.deepStrictEqual(result.adcpError, {
      code: 'CONFLICT',
      message: 'm',
      recovery: 'transient',
      details: { error_code: 'REVISION_MISMATCH' },
    });
  });

  test('errors[] body and adcp_error envelope give the same adcpError', async () => {
    const fromErrors = await runWithBody({ errors: [FULL_ERROR] });
    const fromEnvelope = await runWithBody({ adcp_error: FULL_ERROR });
    assert.strictEqual(fromErrors.success, false);
    assert.strictEqual(fromEnvelope.success, false);
    assert.deepStrictEqual(fromErrors.adcpError, EXPECTED_FULL_INFO);
    assert.deepStrictEqual(fromErrors.adcpError, fromEnvelope.adcpError);
  });

  test('an errors[] ACTION_NOT_ALLOWED with valid details gets a typed errorInstance', async () => {
    const result = await runWithBody({ errors: [ACTION_NOT_ALLOWED_ERROR] });
    assert.ok(result.errorInstance instanceof ActionNotAllowedError);
    assert.strictEqual(result.errorInstance.attemptedAction, 'pause');
    assert.strictEqual(result.errorInstance.reason, 'wrong_status');
    assert.strictEqual(result.errorInstance.message, ACTION_NOT_ALLOWED_ERROR.message);
  });

  test("getRetryDelay honours the seller's errors[0].retry_after", async () => {
    const result = await runWithBody({
      errors: [{ code: 'RATE_LIMITED', message: 'slow down', retry_after: RETRY_AFTER_SECONDS }],
    });
    assert.strictEqual(getRetryDelay(result), RETRY_AFTER_MS);
  });

  const typedGuidanceCases = [
    { code: 'IDEMPOTENCY_CONFLICT', ErrorClass: IdempotencyConflictError, guidance: /Reconcile the prior operation/ },
    { code: 'IDEMPOTENCY_EXPIRED', ErrorClass: IdempotencyExpiredError, guidance: /replay window/ },
    { code: 'ACCOUNT_NOT_FOUND', ErrorClass: AccountNotFoundError, guidance: /has not been provisioned/ },
  ];
  for (const { code, ErrorClass, guidance } of typedGuidanceCases) {
    test(`a message-less ${code} keeps the SDK guidance on errorInstance in both forms`, async () => {
      for (const body of [{ errors: [{ code }] }, { adcp_error: { code } }]) {
        const result = await runWithBody(body);
        assert.strictEqual(result.adcpError.message, code);
        assert.ok(result.errorInstance instanceof ErrorClass);
        assert.match(result.errorInstance.message, guidance);
      }
    });
  }
});
