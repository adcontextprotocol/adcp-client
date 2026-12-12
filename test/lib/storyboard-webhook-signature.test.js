/**
 * End-to-end signing conformance: runStoryboard + a signed publisher.
 *
 * Generates an Ed25519 keypair, exposes the public half via a
 * `StaticJwksResolver`, stands up a fake publisher that signs an outbound
 * webhook with `signWebhook`, and runs a storyboard whose
 * `expect_webhook_signature_valid` step delegates to the 9421 verifier.
 *
 * Also exercises the negative path — a publisher emitting the wrong tag
 * must fail with `signature_tag_invalid`.
 */

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { generateKeyPairSync } = require('node:crypto');
const { execFile } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { stringify } = require('yaml');

const { runStoryboard } = require('../../dist/lib/testing/storyboard/runner.js');
const { signWebhook } = require('../../dist/lib/signing/signer.js');
const { StaticJwksResolver } = require('../../dist/lib/signing/jwks.js');
const {
  SignatureDirectoryResolver,
  createSignedSignatureDirectory,
  signWebBotAuth,
} = require('../../dist/lib/signing/web-bot-auth.js');
const { createRunnerVariables } = require('../../dist/lib/testing/storyboard/context.js');
const { executeWebhookAssertionStep } = require('../../dist/lib/testing/storyboard/webhook-assertions.js');

// ────────────────────────────────────────────────────────────
// Key + JWKS setup
// ────────────────────────────────────────────────────────────

function generateEd25519Keypair(kid) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'jwk' });
  const pub = publicKey.export({ format: 'jwk' });
  const privateJwk = {
    ...priv,
    kid,
    alg: 'ed25519',
    adcp_use: 'webhook-signing',
    key_ops: ['sign'],
  };
  const publicJwk = {
    ...pub,
    kid,
    alg: 'ed25519',
    adcp_use: 'webhook-signing',
    key_ops: ['verify'],
  };
  return { privateJwk, publicJwk };
}

// ────────────────────────────────────────────────────────────
// Signed fake publisher
// ────────────────────────────────────────────────────────────

async function startSignedPublisher({ signerKey, tag, duplicateBody = false } = {}) {
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' }).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const toolName = rpc.params?.name;
    const args = rpc.params?.arguments ?? {};

    if (rpc.method === 'initialize') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            serverInfo: { name: 'signed-webhook-test-agent', version: '1.0.0' },
          },
        })
      );
      return;
    }

    if (rpc.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }

    if (rpc.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [{ name: '__test_fire_webhook', inputSchema: { type: 'object' } }],
          },
        })
      );
      return;
    }

    if (toolName === '__test_fire_webhook') {
      const url = args.push_notification_config?.url;
      let body = JSON.stringify({
        idempotency_key: 'evt_signed_' + '0123456789abcdef'.slice(0, 16),
        task: { task_id: args.task_id ?? 'mb-1', status: 'completed' },
      });
      if (duplicateBody) body = body.replace('"task":', '"task":{},"task":');
      // Pass `tag` through when the test wants a deliberately wrong tag —
      // exercises the receiver's tag-mismatch rejection without
      // post-signing header mutation.
      const signOpts = tag !== undefined ? { tag } : {};
      const signed = signWebhook(
        { method: 'POST', url, headers: { 'content-type': 'application/json' }, body },
        signerKey,
        signOpts
      );
      try {
        await fetch(url, { method: 'POST', headers: signed.headers, body });
      } catch {
        // Swallow — test asserts via the expect_webhook* step's outcome.
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { structuredContent: { fired: true } },
        })
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${server.address().port}/mcp` };
}

function stop(p) {
  return new Promise(r => p.server.close(r));
}

function storyboardWith(steps) {
  return {
    id: 'webhook_signing_sb',
    version: '1.0.0',
    title: 'Webhook signing test',
    category: 'testing',
    summary: '',
    narrative: '',
    agent: { interaction_model: '*', capabilities: [] },
    caller: { role: 'compliance_runner' },
    phases: [{ id: 'p', title: 'sign', steps }],
  };
}

const AGENT_TOOLS = ['__test_fire_webhook'];
const RUN_OPTIONS_BASE = {
  protocol: 'mcp',
  allow_http: true,
  agentTools: AGENT_TOOLS,
  _profile: { name: 'fake', tools: AGENT_TOOLS.map(name => ({ name })) },
};

const signatureStep = {
  id: 'assert_sig',
  title: 'Assert webhook signature',
  task: 'expect_webhook_signature_valid',
  timeout_seconds: 1,
};

test('reports inactive grading only on webhook signing capability claims and deduplicates notices', async () => {
  const storyboard = storyboardWith([signatureStep, { ...signatureStep, id: 'assert_again' }]);
  for (const supported of [true, false, undefined]) {
    const result = await runStoryboard('http://127.0.0.1:1/mcp', storyboard, {
      ...RUN_OPTIONS_BASE,
      _client: { executeTask: () => assert.fail('Unexpected tool call') },
      _profile: {
        ...RUN_OPTIONS_BASE._profile,
        raw_capabilities: { webhook_signing: { supported } },
      },
      webhook_receiver: {},
    });
    const notices = result.notices.filter(notice => notice.code === 'webhook_signature_grading_inactive');
    assert.equal(notices.length, supported === true ? 1 : 0);
    if (supported) assert.deepEqual(notices[0].storyboard_ids, [storyboard.id]);
    assert.equal(result.skipped_count, 2);
    assert.equal(result.passed_count, 0);
    for (const step of result.phases[0].steps) {
      assert.equal(step.skip.reason, 'unsatisfied_contract');
      for (const hint of [
        'webhook_signing',
        '--webhook-receiver',
        '--webhook-signing-jwks-url',
        '--webhook-signing-jwks-file',
      ]) {
        assert.ok(step.skip.detail.includes(hint), step.skip.detail);
      }
    }
  }
});

test('does not report inactive grading when a webhook trigger failed to run', async () => {
  const result = await runStoryboard(
    'http://127.0.0.1:1/mcp',
    storyboardWith([{ ...signatureStep, triggered_by: 'trigger' }]),
    {
      ...RUN_OPTIONS_BASE,
      _client: { executeTask: () => assert.fail('Unexpected tool call') },
      _profile: { ...RUN_OPTIONS_BASE._profile, raw_capabilities: { webhook_signing: { supported: true } } },
      webhook_receiver: {},
    }
  );
  assert.equal(result.phases[0].steps[0].skip_reason, 'prerequisite_failed');
  assert.ok(!result.notices.some(notice => notice.code === 'webhook_signature_grading_inactive'));
});

test('grades Web Bot Auth with signed directories and honors explicit RFC 9421 tags', async () => {
  const origin = 'https://seller.example.com';
  const signingKey = { privateKey: generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }) };
  const baseUrl = 'https://receiver.example.com';
  const body = '{"idempotency_key":"evt_test"}';
  const signed = await signWebBotAuth(
    { method: 'POST', url: `${baseUrl}/step/trigger/op`, headers: { 'content-type': 'application/json' }, body },
    signingKey,
    { origin }
  );
  const proof = await createSignedSignatureDirectory(origin, [signingKey]);
  let directoryRequests = 0;
  const directory = new SignatureDirectoryResolver({
    fetchOptions: {
      trustedFetchFn: async () => {
        directoryRequests++;
        return new Response(proof.body, { headers: proof.headers });
      },
    },
  });
  const options = {
    adcpVersion: '3.3.0',
    webhook_signing: {
      jwks: new StaticJwksResolver([]),
      webBotAuth: { directory, revocation: { status: async () => 'current' } },
    },
  };
  const grade = (agentUrl, step) =>
    executeWebhookAssertionStep(step, 'p', {}, [], options, {
      agentUrl,
      agentProfile: { raw_capabilities: { webhook_signing: { supported: true, profiles: ['web-bot-auth'] } } },
      contributions: new Set(),
      priorStepResults: new Map(),
      priorProbes: new Map(),
      runnerVars: createRunnerVariables(),
      webhookReceiver: {
        base_url: baseUrl,
        wait: async () => ({
          timed_out: false,
          webhook: { step_id: 'trigger', operation_id: 'op', method: 'POST', raw_body: body, headers: signed },
        }),
      },
    });

  const wrongOrigin = await grade('https://other.example.com/mcp', signatureStep);
  assert.equal(wrongOrigin.passed, false);
  assert.equal(directoryRequests, 0);
  const pinned = await grade(`${origin}/mcp`, { ...signatureStep, require_tag: 'adcp/webhook-signing/v1' });
  assert.equal(pinned.passed, false);
  assert.equal(directoryRequests, 0);
  const valid = await grade(`${origin}/mcp`, signatureStep);
  assert.equal(valid.passed, true, JSON.stringify(valid.validations));
  assert.match(valid.validations[0].description, /web-bot-auth/);
  assert.equal(directoryRequests, 1);
});

test('the CLI grades an actual signed delivery with a local JWKS override', async t => {
  const { privateJwk, publicJwk } = generateEd25519Keypair('cli-webhook');
  const publisher = await startSignedPublisher({
    signerKey: { keyid: publicJwk.kid, alg: 'ed25519', privateKey: privateJwk },
  });
  t.after(() => stop(publisher));
  const dir = mkdtempSync(path.join(tmpdir(), 'adcp-signed-webhook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scenario = path.join(dir, 'scenario.yaml');
  const jwks = path.join(dir, 'keys.json');
  writeFileSync(jwks, JSON.stringify({ keys: [publicJwk] }));
  writeFileSync(
    scenario,
    stringify(
      storyboardWith([
        {
          id: 'trigger',
          title: 'Trigger signed webhook',
          task: '__test_fire_webhook',
          auth: 'none',
          sample_request: { push_notification_config: { url: '{{runner.webhook_url:trigger}}' } },
        },
        { ...signatureStep, triggered_by: 'trigger', timeout_seconds: 2 },
      ])
    )
  );
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      path.resolve(__dirname, '../../bin/adcp.js'),
      'storyboard',
      'run',
      publisher.url,
      '--file',
      scenario,
      '--protocol',
      'mcp',
      '--allow-http',
      '--webhook-receiver',
      '--webhook-signing-jwks-file',
      jwks,
      '--json',
    ],
    { timeout: 25_000 }
  );
  const result = JSON.parse(stdout);
  const step = result.phases[0].steps[1];
  assert.equal(step.validations[0].check, 'expect_webhook_signature_valid');
  assert.equal(step.validations[0].passed, true);
});

describe('runStoryboard: expect_webhook_signature_valid (E2E with signed publisher)', () => {
  let publisher;
  afterEach(async () => {
    if (publisher) await stop(publisher);
    publisher = undefined;
  });

  test('passes when publisher signs with the correct 9421 webhook tag + key', async () => {
    const { privateJwk, publicJwk } = generateEd25519Keypair('key_webhook_v1');
    publisher = await startSignedPublisher({
      signerKey: { keyid: 'key_webhook_v1', alg: 'ed25519', privateKey: privateJwk },
    });
    const jwks = new StaticJwksResolver([publicJwk]);

    const storyboard = storyboardWith([
      {
        id: 'trigger',
        title: 'Trigger signed webhook',
        task: '__test_fire_webhook',
        auth: 'none',
        sample_request: {
          task_id: 'mb-signed',
          push_notification_config: { url: '{{runner.webhook_url:trigger}}' },
        },
      },
      {
        id: 'assert_sig',
        title: 'Assert 9421 signature verifies',
        task: 'expect_webhook_signature_valid',
        triggered_by: 'trigger',
        timeout_seconds: 2,
      },
    ]);

    const result = await runStoryboard(publisher.url, storyboard, {
      ...RUN_OPTIONS_BASE,
      _profile: {
        ...RUN_OPTIONS_BASE._profile,
        raw_capabilities: { webhook_signing: { supported: true } },
      },
      webhook_receiver: {},
      webhook_signing: { jwks },
    });

    const assertStep = result.phases[0].steps[1];
    assert.strictEqual(
      assertStep.passed,
      true,
      `expected pass; got: ${JSON.stringify(assertStep.validations)} skip: ${JSON.stringify(assertStep.skip)}`
    );
    assert.strictEqual(assertStep.validations[0].check, 'expect_webhook_signature_valid');
    assert.ok(!result.notices.some(notice => notice.code === 'webhook_signature_grading_inactive'));
  });

  test('grades a signed duplicate-key body as schema_violation', async () => {
    const { privateJwk, publicJwk } = generateEd25519Keypair('key_webhook_v1');
    publisher = await startSignedPublisher({
      signerKey: { keyid: 'key_webhook_v1', alg: 'ed25519', privateKey: privateJwk },
      duplicateBody: true,
    });
    const storyboard = storyboardWith([
      {
        id: 'trigger',
        title: 'Trigger signed duplicate JSON',
        task: '__test_fire_webhook',
        auth: 'none',
        sample_request: { push_notification_config: { url: '{{runner.webhook_url:trigger}}' } },
      },
      {
        id: 'assert_sig',
        title: 'Reject duplicate JSON',
        task: 'expect_webhook_signature_valid',
        triggered_by: 'trigger',
        timeout_seconds: 2,
      },
    ]);
    const result = await runStoryboard(publisher.url, storyboard, {
      ...RUN_OPTIONS_BASE,
      webhook_receiver: {},
      webhook_signing: { jwks: new StaticJwksResolver([publicJwk]) },
    });
    const step = result.phases[0].steps[1];
    assert.equal(step.passed, false);
    assert.equal(step.validations[0].actual.code, 'schema_violation');
  });

  test('fails with signature_tag_invalid when publisher uses the wrong tag', async () => {
    const { privateJwk, publicJwk } = generateEd25519Keypair('key_webhook_v1');
    publisher = await startSignedPublisher({
      signerKey: { keyid: 'key_webhook_v1', alg: 'ed25519', privateKey: privateJwk },
      tag: 'adcp/request-signing/v1', // wrong tag on purpose
    });
    const jwks = new StaticJwksResolver([publicJwk]);

    const storyboard = storyboardWith([
      {
        id: 'trigger',
        title: 'Trigger wrong-tag signed webhook',
        task: '__test_fire_webhook',
        auth: 'none',
        sample_request: {
          task_id: 'mb-wrong-tag',
          push_notification_config: { url: '{{runner.webhook_url:trigger}}' },
        },
      },
      {
        id: 'assert_sig',
        title: 'Assert signature fails with tag_invalid',
        task: 'expect_webhook_signature_valid',
        triggered_by: 'trigger',
        timeout_seconds: 2,
      },
    ]);

    const result = await runStoryboard(publisher.url, storyboard, {
      ...RUN_OPTIONS_BASE,
      webhook_receiver: {},
      webhook_signing: { jwks },
    });

    const assertStep = result.phases[0].steps[1];
    assert.strictEqual(assertStep.passed, false);
    assert.strictEqual(assertStep.validations[0].actual.code, 'signature_tag_invalid');
  });

  test('fails with signature_key_unknown when JWKS has no matching kid', async () => {
    const { privateJwk } = generateEd25519Keypair('key_webhook_v1');
    const { publicJwk: otherPublic } = generateEd25519Keypair('some_other_key');
    publisher = await startSignedPublisher({
      signerKey: { keyid: 'key_webhook_v1', alg: 'ed25519', privateKey: privateJwk },
    });
    const jwks = new StaticJwksResolver([otherPublic]); // mismatching kid

    const storyboard = storyboardWith([
      {
        id: 'trigger',
        title: 'Trigger',
        task: '__test_fire_webhook',
        auth: 'none',
        sample_request: {
          task_id: 'mb-unknown-key',
          push_notification_config: { url: '{{runner.webhook_url:trigger}}' },
        },
      },
      {
        id: 'assert_sig',
        title: 'Assert unknown key fails',
        task: 'expect_webhook_signature_valid',
        triggered_by: 'trigger',
        timeout_seconds: 2,
      },
    ]);

    const result = await runStoryboard(publisher.url, storyboard, {
      ...RUN_OPTIONS_BASE,
      webhook_receiver: {},
      webhook_signing: { jwks },
    });

    const assertStep = result.phases[0].steps[1];
    assert.strictEqual(assertStep.passed, false);
    assert.strictEqual(assertStep.validations[0].actual.code, 'signature_key_unknown');
  });
});
