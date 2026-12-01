// Regression tests for ProtocolResponseParser — issue #3833.
//
// A seller MAY return the AdCP task envelope as MCP *text* content with no
// `structuredContent`. Before this fix, `getStatus` derived the task status
// from `structuredContent` only and then fell through to COMPLETED for any
// response that had `content` and wasn't an error — so an async
// `create_media_buy` was reported `completed` while `extractResponseData`
// parsed the very same text and returned `status: 'submitted'`. The buyer
// recorded no task to poll and no `media_buy_id`.
//
// The seller is also out of spec (AdCP puts task status and `task_id` in
// `structuredContent`), but the client must not lose a submitted task when it
// happens.

const { test, describe, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert');

const { ProtocolResponseParser, ADCP_STATUS, TaskExecutor, ProtocolClient } = require('../../dist/lib/index.js');

const parser = new ProtocolResponseParser();
const executor = new TaskExecutor({ strictSchemaValidation: false });

/** Build an MCP tool result whose only payload is a JSON string in text content. */
function textOnly(payload, extra = {}) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], ...extra };
}

describe('ProtocolResponseParser — text-only AdCP envelope (issue #3833)', () => {
  describe('exclusive lifecycle statuses are read from text content', () => {
    test('the issue repro: {"status":"submitted","task_id":"t1"} → SUBMITTED, handle retained', () => {
      // Verbatim from the issue report.
      const response = {
        content: [{ type: 'text', text: '{"status":"submitted","task_id":"t1"}' }],
      };

      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.SUBMITTED);
      assert.strictEqual(parser.getTaskId(response), 't1');

      // The status and the parsed payload must agree — that disagreement is
      // the bug.
      assert.strictEqual(executor.extractResponseData(response).status, 'submitted');
    });

    test('status="working" → WORKING', () => {
      const response = textOnly({ status: 'working', task_id: 't_working' });
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.WORKING);
      assert.strictEqual(parser.getTaskId(response), 't_working');
    });

    test('status="input-required" → INPUT_REQUIRED', () => {
      const response = textOnly({
        status: 'input-required',
        task_id: 't_input',
        message: 'Confirm the flight dates',
      });
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.INPUT_REQUIRED);
      assert.strictEqual(parser.getTaskId(response), 't_input');
    });

    test('an input-required envelope also supplies the prompt', () => {
      // getStatus now routes this response to the HITL path, so
      // parseInputRequest has to read the question out of the same text.
      const response = textOnly({
        status: 'input-required',
        task_id: 't_input',
        message: 'Confirm the flight dates',
        field: 'flight_dates',
        options: ['2026-01-01/2026-01-31'],
      });
      assert.deepStrictEqual(parser.parseInputRequest(response), {
        question: 'Confirm the flight dates',
        field: 'flight_dates',
        expectedType: undefined,
        suggestions: ['2026-01-01/2026-01-31'],
        required: true,
        validation: undefined,
        context: undefined,
      });
    });

    test('status="auth-required" → AUTH_REQUIRED', () => {
      const response = textOnly({ status: 'auth-required', task_id: 't_auth' });
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.AUTH_REQUIRED);
    });

    test('an exclusive status is trusted even alongside domain fields', () => {
      // `submitted` never appears in an AdCP domain status enum, so the
      // allowlist trusts it unconditionally — same rule as structuredContent.
      const response = textOnly({
        status: 'submitted',
        task_id: 't_partial',
        media_buy: { media_buy_id: 'mb_pending' },
      });
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.SUBMITTED);
      assert.strictEqual(parser.getTaskId(response), 't_partial');
    });
  });

  describe('domain-status collisions still fall through to COMPLETED', () => {
    test('media buy payload with envelope status="completed" → COMPLETED', () => {
      const response = textOnly({
        status: 'completed',
        media_buy: { media_buy_id: 'mb_abc', status: 'active' },
        adcp_version: '3.0.0',
      });
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.COMPLETED);
    });

    test('media buy payload with domain status="active" → COMPLETED', () => {
      const response = textOnly({
        media_buy_id: 'mb_abc',
        status: 'active',
        packages: [],
      });
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.COMPLETED);
    });

    test('media buy payload with domain status="completed" → COMPLETED', () => {
      const response = textOnly({
        media_buy_id: 'mb_abc',
        status: 'completed',
        packages: [],
      });
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.COMPLETED);
    });

    test('bare envelope with status="canceled" is still a task status', () => {
      // No domain keys — the shared literal is the task's own status.
      const response = textOnly({ status: 'canceled', task_id: 't_cancel' });
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.CANCELED);
    });
  });

  describe('non-envelope text behaves exactly as before', () => {
    test('plain prose text → COMPLETED', () => {
      const response = { content: [{ type: 'text', text: 'ok' }] };
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.COMPLETED);
      assert.strictEqual(parser.getTaskId(response), undefined);
    });

    test('text that looks like JSON but is truncated → COMPLETED', () => {
      const response = { content: [{ type: 'text', text: '{"status":"submitted"' }] };
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.COMPLETED);
    });

    test('JSON that is not an object (array) → COMPLETED', () => {
      const response = { content: [{ type: 'text', text: '["submitted"]' }] };
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.COMPLETED);
    });

    test('JSON object without a status field → COMPLETED', () => {
      const response = textOnly({ products: [{ product_id: 'p1' }] });
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.COMPLETED);
    });

    test('empty content array → COMPLETED (pre-existing fallback)', () => {
      assert.strictEqual(parser.getStatus({ content: [] }), ADCP_STATUS.COMPLETED);
    });
  });

  describe('precedence is unchanged', () => {
    test('structuredContent wins over a conflicting text envelope', () => {
      const response = {
        structuredContent: { status: 'completed', media_buy: { media_buy_id: 'mb_abc', status: 'active' } },
        content: [{ type: 'text', text: '{"status":"submitted","task_id":"t1"}' }],
      };
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.COMPLETED);
      assert.strictEqual(parser.getTaskId(response), undefined);
    });

    test('structuredContent submitted wins over a completed text envelope', () => {
      const response = {
        structuredContent: { status: 'submitted', task_id: 'sc_task' },
        content: [{ type: 'text', text: '{"status":"completed"}' }],
      };
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.SUBMITTED);
      assert.strictEqual(parser.getTaskId(response), 'sc_task');
    });

    test('isError=true with a submitted-looking text envelope → FAILED', () => {
      const response = {
        isError: true,
        content: [{ type: 'text', text: '{"status":"submitted","task_id":"t1"}' }],
      };
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.FAILED);
    });

    test('A2A responses are untouched by the text path', () => {
      const response = { result: { kind: 'task', status: { state: 'working' } } };
      assert.strictEqual(parser.getStatus(response), ADCP_STATUS.WORKING);
    });

    test('get_task_status text-only response reports the query as COMPLETED', () => {
      // The queried task's `status` is data about another task, never this
      // call's own lifecycle.
      const response = textOnly({
        task_id: 'other_task',
        task_type: 'create_media_buy',
        protocol: 'mcp',
        status: 'working',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:05:00Z',
      });
      assert.strictEqual(parser.getStatus(response, 'get_task_status'), ADCP_STATUS.COMPLETED);
    });
  });

  describe('getTaskId from a text-only envelope', () => {
    test('returns undefined when the envelope omits task_id', () => {
      assert.strictEqual(parser.getTaskId(textOnly({ status: 'submitted' })), undefined);
    });

    test('rejects a task_id with control characters', () => {
      const response = textOnly({ status: 'submitted', task_id: 'bad\nid' });
      assert.strictEqual(parser.getTaskId(response), undefined);
    });
  });
});

describe('TaskExecutor — text-only submitted create_media_buy (issue #3833)', () => {
  const mockAgent = {
    id: 'text-only-seller',
    name: 'Text Only Seller',
    agent_uri: 'https://seller.test',
    protocol: 'mcp',
  };
  let originalCallTool;

  beforeEach(() => {
    originalCallTool = ProtocolClient.callTool;
  });
  afterEach(() => {
    if (originalCallTool) ProtocolClient.callTool = originalCallTool;
  });

  test('keeps the seller task handle so the buy can be polled', async () => {
    ProtocolClient.callTool = mock.fn(async () => ({
      content: [{ type: 'text', text: '{"status":"submitted","task_id":"t1"}' }],
    }));

    const taskExecutor = new TaskExecutor({ strictSchemaValidation: false });
    const result = await taskExecutor.executeTask(mockAgent, 'create_media_buy', {
      buyer_ref: 'ref-1',
      packages: [],
    });

    assert.strictEqual(result.status, 'submitted', 'an async create must not be reported completed');
    assert.strictEqual(result.success, true);
    assert.ok(result.submitted, 'a submitted result must carry a polling continuation');
    assert.strictEqual(result.submitted.taskId, 't1', 'polling must use the seller handle, not the local uuid');
    assert.strictEqual(result.metadata.serverTaskId, 't1');
    assert.strictEqual(result.data.status, 'submitted');
  });
});
