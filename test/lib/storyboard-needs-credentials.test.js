/**
 * Anonymous auth refusals grade as not graded (`needs_credentials`), not as
 * failures (adcontextprotocol/adcp#9701).
 *
 * An agent that answers anonymous discovery but refuses every protected tool
 * with HTTP 401/403 used to reach the graded path, where each refusal read as
 * a seller failure (or `controller_seeding_failed` for seed calls) and the run
 * came out authoritatively failing. On a run that carried no credentials the
 * runner now skips those steps as `needs_credentials`, records the transport
 * status as `http_status`, and reports the run as not graded. A run that did
 * carry credentials keeps grading a 401 as a failure.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { comply } = require('../../dist/lib/testing/compliance');
const { ADCP_VERSION, toReleasePrecisionVersion } = require('../../dist/lib/version');
const { runStoryboard } = require('../../dist/lib/testing/storyboard/runner');
const { DETAILED_SKIP_TO_CANONICAL } = require('../../dist/lib/testing/storyboard/types');
const {
  isAuthenticationRejection,
  storyboardRunHasCredentials,
} = require('../../dist/lib/testing/storyboard/auth-refusal');
const { transportHttpStatusOf } = require('../../dist/lib/errors');
const protocols = require('../../dist/lib/protocols');

const PROTECTED_TOOLS = ['__test_probe', '__test_other'];

function storyboardYaml(id, track, task, extra = '') {
  return `id: ${id}
version: 1.0.0
title: ${id}
category: testing
track: ${track}
summary: ''
narrative: ''
agent:
  interaction_model: '*'
  capabilities: []
caller:
  role: buyer_agent
invariants:
  disable: [status.monotonic, impairment.coherence]
phases:
  - id: flow
    title: Flow
    steps:
      - id: call
        title: call ${task}
        task: ${task}
        sample_request: {}
${extra}`;
}

function writeCache() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adcp-needs-credentials-'));
  fs.mkdirSync(path.join(dir, 'universal'));
  const storyboards = {
    discovery: storyboardYaml('discovery', 'core', 'get_adcp_capabilities'),
    protected_one: storyboardYaml(
      'protected_one',
      'products',
      '__test_probe',
      `        validations:
          - check: field_present
            path: probed
            description: probe answered
`
    ),
    protected_two: storyboardYaml('protected_two', 'media_buy', '__test_other'),
  };
  fs.writeFileSync(
    path.join(dir, 'index.json'),
    JSON.stringify({
      adcp_version: ADCP_VERSION,
      universal: Object.keys(storyboards),
      protocols: [],
      specialisms: [],
    })
  );
  for (const [id, yaml] of Object.entries(storyboards)) {
    fs.writeFileSync(path.join(dir, 'universal', `${id}.yaml`), yaml);
  }
  return dir;
}

function rpcResult(res, id, data, isError = false) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        structuredContent: data,
        content: [{ type: 'text', text: JSON.stringify(data) }],
        ...(isError && { isError: true }),
      },
    })
  );
}

/**
 * MCP agent that serves discovery to anyone and answers protected tools with
 * `state.refusal`: `{ status, body }` for an HTTP rejection, `{ adcpCode }`
 * for an AdCP error on a 200, or `undefined` to serve the call.
 */
async function startAgent() {
  const state = { refusal: undefined, served: new Set(), perTool: {} };
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const rpc = body ? JSON.parse(body) : {};
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (rpc.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'seller', version: '1' } },
        })
      );
      return;
    }
    if (rpc.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: ['get_adcp_capabilities', ...PROTECTED_TOOLS].map(name => ({
              name,
              inputSchema: { type: 'object' },
            })),
          },
        })
      );
      return;
    }
    const tool = rpc.params?.name;
    calls.push({ tool, authorization: req.headers.authorization });
    if (tool === 'get_adcp_capabilities') {
      rpcResult(res, rpc.id, {
        status: 'completed',
        adcp_version: toReleasePrecisionVersion(ADCP_VERSION),
        adcp: {
          major_versions: [3],
          supported_versions: [toReleasePrecisionVersion(ADCP_VERSION)],
          build_version: ADCP_VERSION,
          idempotency: { supported: false },
        },
        supported_protocols: ['media_buy'],
        specialisms: [],
      });
      return;
    }
    const refusal = state.served.has(tool) ? undefined : (state.perTool[tool] ?? state.refusal);
    if (refusal?.status) {
      res.writeHead(refusal.status, { 'content-type': 'application/json' }).end(refusal.body);
      return;
    }
    if (refusal?.adcpCode) {
      rpcResult(res, rpc.id, { adcp_error: { code: refusal.adcpCode, message: 'Sign in to call this tool.' } }, true);
      return;
    }
    rpcResult(res, rpc.id, { probed: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    state,
    calls,
    close: () => {
      server.closeAllConnections?.();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

function storyboardSteps(result) {
  return result.tracks.flatMap(track => track.scenarios.flatMap(scenario => scenario.steps));
}

function stepsFor(result, task) {
  return storyboardSteps(result).filter(step => step.task === task);
}

describe('comply(): anonymous auth refusals are not graded (needs_credentials)', () => {
  let agent, complianceDir;
  before(async () => {
    complianceDir = writeCache();
    agent = await startAgent();
  });
  after(async () => {
    await protocols.closeConnections('mcp');
    await agent.close();
    fs.rmSync(complianceDir, { recursive: true, force: true });
  });

  function run(refusal, extra = {}) {
    agent.state.refusal = refusal;
    agent.state.served = new Set(extra.served ?? []);
    agent.state.perTool = extra.perTool ?? {};
    agent.calls.splice(0);
    const { served: _served, perTool: _perTool, ...options } = extra;
    return comply(agent.url, { allow_http: true, complianceDir, ...options });
  }

  function assertNotGraded(result, status) {
    assert.equal(result.overall_status, 'auth_required');
    assert.equal(result.not_graded_reason, 'needs_credentials');
    assert.match(result.summary.headline, /^Not graded: the agent refused 2 call\(s\) made without credentials/);
    assert.equal(result.failures, undefined, 'a refusal is not a failure');
    assert.equal(result.summary.steps_failed, 0);
    assert.ok(
      result.notices.some(notice => notice.code === 'needs_credentials'),
      `needs_credentials notice: ${JSON.stringify(result.notices)}`
    );
    for (const task of PROTECTED_TOOLS) {
      const [step] = stepsFor(result, task);
      assert.ok(step, `${task} step present`);
      assert.equal(step.skipped, true, `${task} skipped`);
      assert.equal(step.passed, true, `${task} does not fail`);
      assert.equal(step.skip_reason, 'needs_credentials');
      assert.equal(step.requirement, 'credentials');
      if (status !== undefined) assert.equal(step.http_status, status, `${task} records its HTTP status`);
    }
    const [discovery] = stepsFor(result, 'get_adcp_capabilities');
    assert.equal(discovery.passed, true);
    assert.equal(discovery.skipped, undefined, 'anonymous discovery is still graded');
    // The skipped tracks name the cause.
    assert.equal(result.summary.tracks_skipped_by_reason?.needs_credentials, 2);
    for (const entry of result.skipped_tracks.filter(track => track.track !== 'core')) {
      assert.equal(entry.skip_reason, 'needs_credentials');
    }
  }

  test('HTTP 401 with a bare signed_out body: protected steps skip as needs_credentials', async () => {
    const result = await run({ status: 401, body: JSON.stringify({ error: 'signed_out' }) });
    assertNotGraded(result, 401);
    assert.ok(
      agent.calls.every(call => call.authorization === undefined),
      'the run sent no credential'
    );
  });

  test('HTTP 403 with a bare signed_out body is the same refusal', async () => {
    assertNotGraded(await run({ status: 403, body: JSON.stringify({ error: 'signed_out' }) }), 403);
  });

  test('an AUTH_REQUIRED code in the error body is a refusal even on HTTP 200', async () => {
    const result = await run({ adcpCode: 'AUTH_REQUIRED' });
    assertNotGraded(result, undefined);
    for (const task of PROTECTED_TOOLS) assert.equal(stepsFor(result, task)[0].http_status, undefined);
  });

  test('a run that carries credentials still fails on HTTP 401', async () => {
    const result = await run(
      { status: 401, body: JSON.stringify({ error: 'signed_out' }) },
      { auth: { type: 'bearer', token: 'owner-token' } }
    );
    assert.equal(result.overall_status, 'partial');
    assert.equal(result.not_graded_reason, undefined);
    assert.ok(!result.notices.some(notice => notice.code === 'needs_credentials'));
    for (const task of PROTECTED_TOOLS) {
      const [step] = stepsFor(result, task);
      assert.equal(step.passed, false, `${task} fails`);
      assert.notEqual(step.skip_reason, 'needs_credentials');
      assert.equal(step.http_status, 401);
    }
    assert.ok(agent.calls.some(call => call.authorization === 'Bearer owner-token'));
  });

  test('HTTP 500 is not an auth refusal, even with signed_out in the body', async () => {
    const result = await run({ status: 500, body: JSON.stringify({ error: 'signed_out' }) });
    assert.notEqual(result.overall_status, 'auth_required');
    assert.equal(result.not_graded_reason, undefined);
    for (const task of PROTECTED_TOOLS) {
      const [step] = stepsFor(result, task);
      assert.equal(step.passed, false, `${task} fails`);
      assert.equal(step.skipped, undefined);
      assert.equal(step.http_status, 500);
    }
    assert.ok(result.summary.steps_failed >= 2);
  });

  test('a genuine failure alongside refusals keeps the run graded', async () => {
    const result = await run(
      { status: 401, body: JSON.stringify({ error: 'signed_out' }) },
      { perTool: { __test_probe: { status: 500, body: JSON.stringify({ error: 'boom' }) } } }
    );
    assert.notEqual(result.overall_status, 'auth_required', 'a refusal must not hide the 500');
    assert.equal(result.not_graded_reason, undefined);
    const [failed] = stepsFor(result, '__test_probe');
    assert.equal(failed.passed, false);
    assert.equal(failed.http_status, 500);
    assert.equal(stepsFor(result, '__test_other')[0].skip_reason, 'needs_credentials');
    assert.ok(result.summary.steps_failed >= 1);
    assert.match(result.summary.headline, /; 1 step\(s\) not graded \(needs credentials\)$/);
  });

  test('an agent that serves one protected call anonymously keeps its grade', async () => {
    const result = await run(
      { status: 401, body: JSON.stringify({ error: 'signed_out' }) },
      { served: ['__test_probe'] }
    );
    assert.notEqual(result.overall_status, 'auth_required');
    assert.equal(result.not_graded_reason, undefined);
    assert.equal(stepsFor(result, '__test_probe')[0].passed, true);
    assert.equal(stepsFor(result, '__test_other')[0].skip_reason, 'needs_credentials');
    assert.match(result.summary.headline, /; 1 step\(s\) not graded \(needs credentials\)$/);
    assert.ok(result.notices.some(notice => notice.code === 'needs_credentials'));
  });
});

describe('runStoryboard(): refused controller seeding on an anonymous run', () => {
  const storyboard = {
    id: 'seeded_sb',
    version: '1.0.0',
    title: 'Seeded',
    category: 'compliance',
    summary: '',
    narrative: '',
    agent: { interaction_model: '*', capabilities: [] },
    caller: { role: 'buyer_agent' },
    prerequisites: { description: 'needs seeds', controller_seeding: true },
    fixtures: { products: [{ product_id: 'sports_display', delivery_type: 'non_guaranteed' }] },
    phases: [
      {
        id: 'buy',
        title: 'buy',
        steps: [{ id: 'list', title: 'list products', task: 'get_products', sample_request: { brief: 'x' } }],
      },
    ],
  };

  function refusingClient() {
    const calls = [];
    return {
      calls,
      client: {
        async executeTask(name, params) {
          calls.push({ name, params });
          return {
            success: false,
            status: 'failed',
            error: 'Streamable HTTP error: Error POSTing to endpoint: {"error":"signed_out"}',
            httpStatus: 401,
          };
        },
        async getAgentInfo() {
          return { name: 'Test', tools: [{ name: 'comply_test_controller' }, { name: 'get_products' }] };
        },
      },
    };
  }

  function runWith(client, extra = {}) {
    return runStoryboard('https://example.invalid/mcp', storyboard, {
      protocol: 'mcp',
      agentTools: ['comply_test_controller', 'get_products'],
      _profile: { name: 'Test', tools: ['comply_test_controller', 'get_products'] },
      _client: client,
      ...extra,
    });
  }

  test('seed refusals skip as needs_credentials and cascade the same way, not controller_seeding_failed', async () => {
    const { client, calls } = refusingClient();
    const result = await runWith(client);

    assert.equal(result.failed_count, 0, 'a refused seed is not a failure');
    const seedPhase = result.phases.find(phase => phase.phase_id === '__controller_seeding__');
    assert.ok(seedPhase);
    for (const step of seedPhase.steps) {
      assert.equal(step.skip_reason, 'needs_credentials');
      assert.equal(step.skip.reason, 'requirement_unmet');
      assert.equal(step.skip.requirement, 'credentials');
      assert.equal(step.http_status, 401);
    }
    const buyPhase = result.phases.find(phase => phase.phase_id === 'buy');
    for (const step of buyPhase.steps) {
      assert.equal(step.skipped, true);
      assert.equal(step.skip_reason, 'needs_credentials');
    }
    assert.equal(calls.filter(call => call.name === 'get_products').length, 0, 'real phases do not run');
    assert.ok(result.notices.some(notice => notice.code === 'needs_credentials'));
  });

  test('with credentials the same refusal stays controller_seeding_failed', async () => {
    const { client } = refusingClient();
    const result = await runWith(client, { auth: { type: 'bearer', token: 'owner-token' } });

    assert.equal(result.overall_passed, false);
    assert.ok(result.failed_count >= 1);
    const buyPhase = result.phases.find(phase => phase.phase_id === 'buy');
    for (const step of buyPhase.steps) assert.equal(step.skip_reason, 'controller_seeding_failed');
  });
});

describe('auth refusal classifier (parity with the hosted registry)', () => {
  test('needs_credentials canonicalizes to requirement_unmet', () => {
    assert.equal(DETAILED_SKIP_TO_CANONICAL.needs_credentials, 'requirement_unmet');
  });

  test('AdCP error codes decide first', () => {
    for (const code of ['AUTH_REQUIRED', 'AUTH_MISSING', 'AUTH_INVALID', 'auth_required']) {
      assert.equal(isAuthenticationRejection({ adcp_error: { code } }), true, code);
    }
    for (const code of ['AUTHORIZATION_REQUIRED', 'PERMISSION_DENIED', 'INVALID_REQUEST']) {
      assert.equal(isAuthenticationRejection({ adcp_error: { code }, http_status: 401 }), false, code);
    }
  });

  test('HTTP status decides next: 401/403 refuse, any other 4xx/5xx does not', () => {
    assert.equal(isAuthenticationRejection({ http_status: 401, error: 'boom' }), true);
    assert.equal(isAuthenticationRejection({ response_record: { status: 403 } }), true);
    assert.equal(isAuthenticationRejection({ http_status: 500, error: 'signed_out' }), false);
    assert.equal(isAuthenticationRejection({ http_status: 429, error: 'unauthorized' }), false);
    assert.equal(isAuthenticationRejection({ error: 'Request failed (HTTP 500): signed_out' }), false);
    // A 200 does not decide: an MCP tool error arrives on one.
    assert.equal(isAuthenticationRejection({ http_status: 200, error: 'invalid_token' }), true);
  });

  test('otherwise the error text must carry a credential-refusal token', () => {
    assert.equal(isAuthenticationRejection({ error: '{"error":"signed_out"}' }), true);
    assert.equal(isAuthenticationRejection({ error: 'missing bearer token' }), true);
    assert.equal(isAuthenticationRejection({ error: 'PRODUCT_NOT_FOUND' }), false);
    assert.equal(isAuthenticationRejection({ error: 'status code: 500 signed_out' }), false);
    assert.equal(isAuthenticationRejection({ error: '{"statusCode":403}' }), true);
  });

  test('stays fast on long agent-controlled error text', () => {
    const started = Date.now();
    isAuthenticationRejection({ error: 'status' + ' '.repeat(100_000) + 'x' });
    isAuthenticationRejection({ error: 'status'.repeat(50_000) });
    assert.ok(Date.now() - started < 1000);
  });

  test('credentials come from auth, per-agent auth, or a credential header', () => {
    assert.equal(storyboardRunHasCredentials({}), false);
    assert.equal(storyboardRunHasCredentials({ headers: { 'x-adcp-tenant': 'acme' } }), false);
    assert.equal(storyboardRunHasCredentials({ auth: { type: 'bearer', token: 't' } }), true);
    assert.equal(storyboardRunHasCredentials({ headers: { 'X-Api-Key': 'k' } }), true);
    assert.equal(
      storyboardRunHasCredentials({ agents: { seller: { url: 'https://a', auth: { type: 'bearer', token: 't' } } } }),
      true
    );
  });

  test('transportHttpStatusOf reads MCP, A2A and wrapped transport errors', () => {
    const mcp = Object.assign(new Error('Streamable HTTP error: Error POSTing to endpoint: {}'), { code: 401 });
    assert.equal(transportHttpStatusOf(mcp), 401);
    assert.equal(
      transportHttpStatusOf(new Error('HTTP error for message/send! Status: 403 Forbidden. Response: {}')),
      403
    );
    assert.equal(transportHttpStatusOf(new Error('wrapped', { cause: { status: 502 } })), 502);
    assert.equal(transportHttpStatusOf(Object.assign(new Error('rpc'), { code: -32001 })), undefined);
    assert.equal(transportHttpStatusOf(new Error('HTTP 401 in prose')), undefined);
  });
});
