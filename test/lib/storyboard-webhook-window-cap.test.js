/**
 * Per-run cap on webhook observation windows (adcontextprotocol/adcp-client#3752).
 *
 * `maxWebhookWindowSeconds` shortens every webhook observation window to
 * `min(step window, cap)` for local and CI runs. The default is no cap, the
 * run output records the cap, and a capped `comply()` run carries no
 * authoritative bundle verdicts, so it cannot stand in for a full grading run.
 *
 * Each case asserts the window the runner actually applied, as reported in
 * the step's validation text, rather than measuring wall-clock time.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { runStoryboard, comply } = require('../../dist/lib/testing/index.js');
const { ADCP_VERSION } = require('../../dist/lib/version.js');

const CLI = path.resolve(__dirname, '../../bin/adcp.js');

const CAPABILITIES = {
  adcp: {
    major_versions: [3],
    supported_versions: [ADCP_VERSION],
    build_version: ADCP_VERSION,
    idempotency: { supported: false },
  },
  supported_protocols: [],
  specialisms: [],
};

/** Minimal MCP agent: answers discovery and nothing else. It never sends a webhook. */
async function startQuietAgent() {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const rpc = raw ? JSON.parse(raw) : {};
    const reply = result => {
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'window-cap' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    };
    if (rpc.method === 'initialize') {
      return reply({
        protocolVersion: '2025-11-25',
        capabilities: {},
        serverInfo: { name: 'window-cap-agent', version: '1.0.0' },
      });
    }
    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (rpc.method === 'tools/list') {
      return reply({ tools: [{ name: 'get_adcp_capabilities', inputSchema: { type: 'object' } }] });
    }
    if (rpc.params?.name === 'get_adcp_capabilities') {
      return reply({
        structuredContent: CAPABILITIES,
        content: [{ type: 'text', text: JSON.stringify(CAPABILITIES) }],
      });
    }
    return reply({ isError: true, structuredContent: { error: `unknown tool ${rpc.params?.name}` } });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/mcp` };
}

function silenceStep(id, timeoutSeconds) {
  return { id, title: `Silence for ${timeoutSeconds}s`, task: 'expect_no_webhook', timeout_seconds: timeoutSeconds };
}

function storyboardWith(steps) {
  return {
    id: 'webhook_window_cap',
    version: '1.0.0',
    title: 'Webhook window cap',
    category: 'testing',
    track: 'core',
    summary: '',
    narrative: '',
    agent: { interaction_model: '*', capabilities: [] },
    caller: { role: 'buyer_agent' },
    phases: [{ id: 'observe', title: 'Observe', steps }],
  };
}

/** The window the runner applied, in ms, as stated by the passing `expect_no_webhook` validation. */
function appliedWindowMs(step) {
  assert.strictEqual(step.passed, true, JSON.stringify(step));
  const match = /within (\d+(?:\.\d+)?)ms/.exec(step.validations[0]?.description ?? '');
  assert.ok(match, `no window in ${JSON.stringify(step.validations)}`);
  return Number(match[1]);
}

const STORYBOARD_YAML = `id: webhook_window_cap
version: 1.0.0
title: Webhook window cap
category: testing
track: core
summary: ''
narrative: ''
agent:
  interaction_model: '*'
  capabilities: []
caller:
  role: buyer_agent
phases:
  - id: observe
    title: Observe
    steps:
      - id: silence
        title: Silence
        task: expect_no_webhook
        timeout_seconds: 1
`;

function writeComplianceCache() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adcp-webhook-window-cap-'));
  fs.mkdirSync(path.join(dir, 'universal'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'index.json'),
    JSON.stringify({
      adcp_version: ADCP_VERSION,
      generated_at: new Date().toISOString(),
      universal: ['webhook-window-cap'],
      protocols: [],
      specialisms: [],
    })
  );
  fs.writeFileSync(path.join(dir, 'universal', 'webhook-window-cap.yaml'), STORYBOARD_YAML);
  return dir;
}

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ADCP_SKIP_VERSION_CHECK: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

let agent;
let complianceDir;
let storyboardFile;

before(async () => {
  agent = await startQuietAgent();
  complianceDir = writeComplianceCache();
  storyboardFile = path.join(complianceDir, 'webhook-window-cap.yaml');
  fs.writeFileSync(storyboardFile, STORYBOARD_YAML);
});

after(async () => {
  if (typeof agent.server.closeAllConnections === 'function') agent.server.closeAllConnections();
  await new Promise(resolve => agent.server.close(resolve));
  fs.rmSync(complianceDir, { recursive: true, force: true });
});

const RUN_OPTIONS = { protocol: 'mcp', allow_http: true, webhook_receiver: {} };

describe('runStoryboard maxWebhookWindowSeconds', () => {
  test('without a cap, the step window applies unchanged', async () => {
    const result = await runStoryboard(agent.url, storyboardWith([silenceStep('silence', 0.3)]), RUN_OPTIONS);

    assert.strictEqual(appliedWindowMs(result.phases[0].steps[0]), 300);
    assert.strictEqual(result.max_webhook_window_seconds, undefined);
  });

  test('a cap below the step window shortens the wait to the cap', async () => {
    const result = await runStoryboard(agent.url, storyboardWith([silenceStep('silence', 5)]), {
      ...RUN_OPTIONS,
      maxWebhookWindowSeconds: 0.2,
    });

    assert.strictEqual(appliedWindowMs(result.phases[0].steps[0]), 200);
  });

  test('a cap above the step window leaves it unchanged', async () => {
    const result = await runStoryboard(agent.url, storyboardWith([silenceStep('silence', 0.2)]), {
      ...RUN_OPTIONS,
      maxWebhookWindowSeconds: 10,
    });

    assert.strictEqual(appliedWindowMs(result.phases[0].steps[0]), 200);
  });

  test('the result records the cap and marks only the steps it shortened', async () => {
    const result = await runStoryboard(agent.url, storyboardWith([silenceStep('long', 5), silenceStep('short', 0.1)]), {
      ...RUN_OPTIONS,
      maxWebhookWindowSeconds: 0.2,
    });
    const [long, short] = result.phases[0].steps;

    assert.strictEqual(result.max_webhook_window_seconds, 0.2);
    assert.deepStrictEqual(long.webhook_window_capped, { declared_seconds: 5, applied_seconds: 0.2 });
    assert.strictEqual(short.webhook_window_capped, undefined);
  });

  test('rejects a cap that is not a positive finite number of seconds', async () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5']) {
      await assert.rejects(
        runStoryboard(agent.url, storyboardWith([silenceStep('silence', 0.1)]), {
          ...RUN_OPTIONS,
          maxWebhookWindowSeconds: bad,
        }),
        /maxWebhookWindowSeconds/,
        `accepted ${String(bad)}`
      );
    }
  });
});

describe('comply() maxWebhookWindowSeconds', () => {
  test('a capped run records the cap and carries no authoritative bundle verdicts', async () => {
    const full = await comply(agent.url, { ...RUN_OPTIONS, complianceDir });
    assert.ok(full.bundle_results?.length > 0, 'precondition: an uncapped run returns bundle verdicts');

    const capped = await comply(agent.url, { ...RUN_OPTIONS, complianceDir, maxWebhookWindowSeconds: 0.05 });

    assert.strictEqual(capped.max_webhook_window_seconds, 0.05);
    assert.strictEqual(capped.bundle_results, undefined);
  });
});

describe('adcp storyboard run --max-webhook-window-seconds', () => {
  test('rejects a value that is not a positive number of seconds', async () => {
    for (const bad of ['0', '-3', 'abc']) {
      const result = await runCli([
        'storyboard',
        'run',
        agent.url,
        '--file',
        storyboardFile,
        '--allow-http',
        '--dry-run',
        '--max-webhook-window-seconds',
        bad,
      ]);
      assert.strictEqual(result.status, 2, `accepted ${bad}: ${result.stderr}`);
      assert.match(result.stderr, /--max-webhook-window-seconds/);
    }
  });

  test('threads the cap into a --file run and records it in the JSON result', async () => {
    const result = await runCli([
      'storyboard',
      'run',
      agent.url,
      '--protocol',
      'mcp',
      '--allow-http',
      '--file',
      storyboardFile,
      '--webhook-receiver',
      '--max-webhook-window-seconds',
      '0.2',
      '--json',
    ]);
    const parsed = JSON.parse(result.stdout);

    assert.strictEqual(parsed.max_webhook_window_seconds, 0.2, result.stderr);
    assert.deepStrictEqual(parsed.phases[0].steps[0].webhook_window_capped, {
      declared_seconds: 1,
      applied_seconds: 0.2,
    });
  });

  test('threads the cap into an assessment run and records it in the JSON result', async () => {
    const result = await runCli([
      'storyboard',
      'run',
      agent.url,
      '--protocol',
      'mcp',
      '--allow-http',
      '--compliance-dir',
      complianceDir,
      '--webhook-receiver',
      '--max-webhook-window-seconds',
      '0.2',
      '--json',
    ]);
    const parsed = JSON.parse(result.stdout);

    assert.strictEqual(parsed.max_webhook_window_seconds, 0.2, result.stderr);
  });
});
