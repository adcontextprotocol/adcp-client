const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { extractWebhookSigningOptions } = require('../../bin/adcp-storyboard-options.js');
const {
  StaticJwksResolver,
  HttpsJwksResolver,
  ResolvedAgentJwksResolver,
} = require('../../dist/lib/signing/server.js');

const CLI = path.resolve(__dirname, '../../bin/adcp.js');
const agentUrl = 'https://seller.example.com/mcp';
const key = { kid: 'cli-key', kty: 'OKP', crv: 'Ed25519', x: 'public-key' };

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'adcp-cli-webhook-signing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const jwks = path.join(dir, 'public keys.json');
  writeFileSync(jwks, JSON.stringify({ keys: [key] }));
  return { dir, jwks };
}

test('selects file over URL and discovery, and URL over discovery', async t => {
  const { jwks } = fixture(t);
  const context = { protocol: 'mcp', receiverActive: true };
  const url = '--webhook-signing-jwks-url=https://seller.example.com/jwks';
  const { webhook_signing: file } = extractWebhookSigningOptions(
    [url, '--webhook-signing-jwks-file', jwks],
    agentUrl,
    context
  );
  assert.ok(file.jwks instanceof StaticJwksResolver);
  assert.deepEqual(await file.jwks.resolve(key.kid), key);
  assert.equal(file.webBotAuth, undefined);
  const { webhook_signing: https } = extractWebhookSigningOptions([url], agentUrl, context);
  assert.ok(https.jwks instanceof HttpsJwksResolver);
  assert.equal(https.webBotAuth, undefined);
});

test('automatic discovery requires an active receiver and a single URL', () => {
  assert.equal(extractWebhookSigningOptions([], agentUrl), null);
  assert.equal(extractWebhookSigningOptions(['--webhook-signing-agent-type=signals'], agentUrl), null);
  assert.equal(extractWebhookSigningOptions([], undefined, { receiverActive: true }), null);

  for (const [protocol, args, expectedType] of [
    ['mcp', [], 'sales'],
    ['a2a', ['--webhook-signing-agent-type', 'signals'], 'signals'],
  ]) {
    const { webhook_signing } = extractWebhookSigningOptions(args, agentUrl, { receiverActive: true, protocol });
    assert.ok(webhook_signing.jwks instanceof ResolvedAgentJwksResolver);
    assert.equal(webhook_signing.jwks.protocol, protocol);
    assert.equal(webhook_signing.jwks.options.agentType, expectedType);
    assert.ok(webhook_signing.webBotAuth.directory);
  }
});

test('the URL override uses the SDK SSRF guard even with --allow-http', async () => {
  const { webhook_signing } = extractWebhookSigningOptions([
    '--allow-http',
    '--webhook-signing-jwks-url',
    'https://127.0.0.1/jwks.json',
  ]);
  await assert.rejects(webhook_signing.jwks.resolve(key.kid), { code: 'private_address' });
  assert.throws(
    () => extractWebhookSigningOptions(['--webhook-signing-jwks-url=http://example.com/jwks']),
    /requires an HTTPS URL/
  );
});

test('rejects missing values and malformed selected JWKS files', t => {
  const { dir } = fixture(t);
  const malformed = path.join(dir, 'malformed.json');
  writeFileSync(malformed, '{}');
  assert.throws(() => extractWebhookSigningOptions(['--webhook-signing-agent-type=']), /requires a value/);
  assert.throws(
    () => extractWebhookSigningOptions(['--webhook-signing-jwks-file', malformed]),
    /requires a JWKS object/
  );
});

test('storyboard help includes the three signing flags', () => {
  const result = spawnSync(process.execPath, [CLI, 'storyboard', 'run', '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  for (const flag of ['agent-type', 'jwks-url', 'jwks-file']) {
    assert.ok(result.stdout.includes(`--webhook-signing-${flag}`));
  }
});

test('CLI resolves the signing flags and passes the resolver at all five entry points', async t => {
  const { dir, jwks } = fixture(t);
  const storyboard = path.join(dir, 'storyboard.yaml');
  const localAgent = path.join(dir, 'agent.cjs');
  const loader = path.join(dir, 'capture-options.mjs');
  writeFileSync(
    storyboard,
    'id: webhook-cli-test\ntitle: Webhook CLI test\nprotocol: media-buy\nphases:\n' +
      '  - id: discover\n    title: Discover\n    steps:\n' +
      '      - id: capabilities\n        title: Capabilities\n        task: get_adcp_capabilities\n'
  );
  writeFileSync(localAgent, 'module.exports = () => {};\n');
  const shims = {};
  for (const [name, modulePath, exports] of [
    [
      'storyboard',
      'testing/storyboard/index.js',
      `const storyboard = { id: 'capability_discovery' };
export const getComplianceStoryboardById = () => storyboard;
export const listAllComplianceStoryboards = () => [storyboard];
export const listBundles = () => [];
export const resolveBundleOrStoryboard = () => [storyboard];
export const runStoryboard = (_url, _storyboard, options) => capture('runStoryboard', options);
export const runStoryboardStep = (_url, _storyboard, _step, options) => capture('runStoryboardStep', options);`,
    ],
    ['comply', 'testing/compliance/index.js', "export const comply = (_url, options) => capture('comply', options);"],
    [
      'local',
      'testing/index.js',
      "export const runAgainstLocalAgent = options => capture('runAgainstLocalAgent', options.runStoryboardOptions);",
    ],
  ]) {
    const shim = path.join(dir, `${name}.mjs`);
    const real = pathToFileURL(path.resolve(__dirname, '../../dist/lib', modulePath)).href;
    writeFileSync(
      shim,
      `export * from ${JSON.stringify(real)};
import { writeSync } from 'node:fs';
async function capture(entry, options) {
  const key = await options.webhook_signing?.jwks.resolve('cli-key');
  writeSync(1, JSON.stringify({ entry, key }));
  process.exit(0);
}
${exports}\n`
    );
    shims[`../dist/lib/${modulePath}`] = pathToFileURL(shim).href;
  }
  writeFileSync(
    loader,
    `const shims = ${JSON.stringify(shims)};
export function resolve(specifier, context, nextResolve) {
  if (context.parentURL === ${JSON.stringify(pathToFileURL(CLI).href)} && shims[specifier]) {
    return { url: shims[specifier], shortCircuit: true };
  }
  return nextResolve(specifier, context);
}\n`
  );

  for (const [label, entry, args] of [
    ['single-instance', 'runStoryboard', ['storyboard', 'run', agentUrl, '--file', storyboard]],
    [
      'multi-instance',
      'runStoryboard',
      ['storyboard', 'run', '--url', agentUrl, '--url', 'https://replica.example.com/mcp', '--file', storyboard],
    ],
    ['local-agent', 'runAgainstLocalAgent', ['storyboard', 'run', '--local-agent', localAgent, 'capability_discovery']],
    ['comply', 'comply', ['comply', agentUrl, 'capability_discovery']],
    [
      'storyboard step',
      'runStoryboardStep',
      ['storyboard', 'step', agentUrl, 'capability_discovery', 'get_capabilities'],
    ],
  ]) {
    await t.test(label, () => {
      const result = spawnSync(
        process.execPath,
        [
          '--experimental-loader',
          pathToFileURL(loader).href,
          CLI,
          ...args,
          '--protocol',
          'mcp',
          '--json',
          '--webhook-signing-jwks-file',
          jwks,
        ],
        { encoding: 'utf8', timeout: 20_000 }
      );
      assert.equal(result.status, 0, result.stderr || String(result.error));
      const actual = JSON.parse(result.stdout);
      assert.equal(actual.entry, entry);
      assert.deepEqual(actual.key, key);
    });
  }
});
