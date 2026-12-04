/**
 * Preview-pin negotiation against an older seller.
 *
 * SDK 17 pins the AdCP 3.3.0 GA release and packages no prerelease bundle, so
 * these cases pin a 3.3 prerelease served from a relabelled external schema
 * root (test/helpers/synthetic-preview-root.js). A buyer on a preview pin uses
 * the preview only with a seller that advertises that exact release.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const {
  SingleAgentClient,
  AgentClient,
  ProtocolClient,
  ProtocolFeatureUnsupportedError,
} = require('../../dist/lib/index.js');
const { toReleasePrecisionVersion } = require('../../dist/lib/version.js');
const {
  SYNTHETIC_PREVIEW_PIN: PREVIEW_PIN,
  registerSyntheticPreviewRoot,
} = require('../helpers/synthetic-preview-root.js');

const PREVIEW_WIRE = toReleasePrecisionVersion(PREVIEW_PIN);

function caps(supportedVersions, overrides = {}) {
  return {
    version: 'v3',
    majorVersions: [3],
    ...(supportedVersions !== undefined && { supportedVersions }),
    protocols: ['media_buy'],
    features: {},
    extensions: [],
    idempotency: { replayTtlSeconds: 86400 },
    _synthetic: false,
    ...overrides,
  };
}

function makeClient(sellerCapabilities, config = {}) {
  const client = new SingleAgentClient(
    { id: 'legacy-seller', name: 'Legacy seller', agent_uri: 'https://seller.example/mcp', protocol: 'mcp' },
    {
      validateFeatures: false,
      validation: { requests: 'off', responses: 'off' },
      ...config,
    }
  );
  client.ensureEndpointDiscovered = async () => client.agent;
  client.getCapabilities = async () => sellerCapabilities;
  return client;
}

function captureDispatch(t, response = { status: 'completed' }) {
  const calls = [];
  t.mock.method(ProtocolClient, 'callTool', async (_agent, taskName, params, options) => {
    calls.push({ taskName, params, options });
    return typeof response === 'function' ? response(params) : response;
  });
  return calls;
}

describe('a preview-pinned buyer against an older seller', () => {
  let removeSyntheticPreviewRoot;
  before(() => {
    removeSyntheticPreviewRoot = registerSyntheticPreviewRoot(PREVIEW_PIN);
  });
  after(() => removeSyntheticPreviewRoot?.());

  test('both public buyers refuse an unadvertised beta before any tool dispatch', async t => {
    const calls = captureDispatch(t);
    for (const evidence of [
      caps(['3.3-beta.1']),
      caps(undefined, { servedVersion: PREVIEW_WIRE }),
      caps([PREVIEW_WIRE], { _synthetic: true }),
    ]) {
      for (const useWrapper of [false, true]) {
        const client = makeClient(evidence, { adcpVersion: PREVIEW_PIN });
        let buyer = client;
        if (useWrapper) {
          buyer = new AgentClient(client.agent, { adcpVersion: PREVIEW_PIN });
          buyer.client = client;
        }
        await assert.rejects(() => buyer.listCollections(), ProtocolFeatureUnsupportedError);
      }
    }
    assert.deepEqual(calls, []);
  });

  test('a beta buyer retains the 3.0 downgrade for real metadata-free v3 discovery', async t => {
    const calls = captureDispatch(t);
    const client = makeClient(caps(undefined), { adcpVersion: PREVIEW_PIN });
    await assert.rejects(() => client.listCollections(), ProtocolFeatureUnsupportedError);
    assert.deepEqual(calls, []);
    const negotiated = client.negotiateCallRelease(caps(undefined), undefined);
    assert.equal(negotiated.version, '3.0');
    assert.equal(negotiated.downgraded, true);
  });
});
