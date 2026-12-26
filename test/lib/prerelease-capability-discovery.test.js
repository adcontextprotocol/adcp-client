/**
 * Capability discovery never sends a preview pin to a seller that has not
 * advertised it.
 *
 * Reported in AdCP Slack: a registration check on the 3.3 beta SDK kept saying
 * a 3.0-only seller "does not look like an AdCP agent". The check called
 * `get_adcp_capabilities` pinned to `adcp_version: "3.3-beta.5"`, the seller
 * correctly answered `VERSION_UNSUPPORTED` with `supported_versions: ["3.0"]`,
 * and nothing retried.
 *
 * The rule: discovery is the call that establishes the version, so it goes
 * out unpinned for every client pin, stable or preview (adcp-client#3856: a
 * strict 3.0 seller refuses a versioned discovery call outright). A pin the
 * caller chose (version fields in params, or an explicit envelope such as
 * `versionEnvelope: 'auto'`) is left alone, and the seller's refusal comes
 * back with its supported_versions.
 */

const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { ADCPMultiAgentClient } = require('../../dist/lib/core/ADCPMultiAgentClient.js');
const { closeMCPConnections } = require('../../dist/lib/protocols/mcp.js');
const { capabilityDiscoveryEnvelope } = require('../../dist/lib/adapters/version/negotiate.js');
const {
  createTestClient,
  discoverAgentProfile,
  testClientDiscoveryWireAdcpVersion,
} = require('../../dist/lib/testing/client.js');
const { executeStoryboardTask } = require('../../dist/lib/testing/storyboard/task-map.js');
const { comply } = require('../../dist/lib/testing/compliance/comply.js');

const { SYNTHETIC_PREVIEW_PIN, registerSyntheticPreviewRoot } = require('../helpers/synthetic-preview-root.js');

// SDK 17 pins the 3.3.0 GA release, so the preview pin is served from a
// relabelled external schema root (see test/helpers/synthetic-preview-root.js).
const PREVIEW_PIN = SYNTHETIC_PREVIEW_PIN;
const PREVIEW_WIRE = '3.3-rc.3';
let removeSyntheticPreviewRoot;
before(() => {
  removeSyntheticPreviewRoot = registerSyntheticPreviewRoot(PREVIEW_PIN);
});
after(() => removeSyntheticPreviewRoot?.());

const CAPABILITIES = {
  adcp: {
    major_versions: [3],
    supported_versions: ['3.0'],
    idempotency: { supported: true, replay_ttl_seconds: 86400 },
  },
  supported_protocols: ['media_buy'],
};

/**
 * A seller that implements AdCP 3.0 only. Any `adcp_version` it does not
 * support is refused with the spec's VERSION_UNSUPPORTED error. Records the
 * arguments of every `get_adcp_capabilities` call.
 *
 * @param options.failUnpinnedDiscovery when true, an unpinned
 *   `get_adcp_capabilities` fails with INVALID_REQUEST.
 */
async function startSeller30({ failUnpinnedDiscovery = false, strict = false } = {}) {
  const discoveryCalls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    let rpc;
    try {
      rpc = body ? JSON.parse(body) : undefined;
    } catch {
      rpc = undefined;
    }
    const reply = result => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    };
    const toolResult = (payload, isError = false) => ({
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
      ...(isError && { isError: true }),
    });
    if (!rpc || rpc.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    if (rpc.method === 'initialize') {
      return reply({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'seller-3.0', version: '1.0.0' },
      });
    }
    if (rpc.method === 'tools/list') {
      return reply({
        tools: [
          { name: 'get_adcp_capabilities', inputSchema: { type: 'object' } },
          { name: 'get_products', inputSchema: { type: 'object' } },
        ],
      });
    }
    if (rpc.method === 'tools/call') {
      const args = rpc.params?.arguments ?? {};
      if (rpc.params?.name === 'get_adcp_capabilities') discoveryCalls.push(args);
      const version = args.adcp_version;
      if (
        strict &&
        rpc.params?.name === 'get_adcp_capabilities' &&
        (version !== undefined || args.adcp_major_version !== undefined)
      ) {
        // A strict 3.0 seller: its 3.0 request schema predates the version
        // envelope on discovery, so any versioned discovery call is refused.
        return reply(
          toolResult(
            {
              adcp_error: {
                code: 'INVALID_REQUEST',
                message: 'unknown field on get_adcp_capabilities',
                recovery: 'correctable',
              },
            },
            true
          )
        );
      }
      if (version !== undefined && !String(version).startsWith('3.0')) {
        return reply(
          toolResult(
            {
              adcp_error: {
                code: 'VERSION_UNSUPPORTED',
                message: `AdCP ${version} is not supported`,
                recovery: 'correctable',
                details: { supported_versions: ['3.0'] },
              },
            },
            true
          )
        );
      }
      if (rpc.params?.name === 'get_adcp_capabilities' && failUnpinnedDiscovery && version === undefined) {
        return reply(
          toolResult({ adcp_error: { code: 'INVALID_REQUEST', message: 'unavailable', recovery: 'terminal' } }, true)
        );
      }
      if (rpc.params?.name === 'get_adcp_capabilities') return reply(toolResult(CAPABILITIES));
      return reply(toolResult({ products: [] }));
    }
    // `server/discover` and anything else: not this legacy seller's method.
    res.writeHead(400).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    discoveryCalls,
    stop: () => new Promise(resolve => server.close(resolve)),
  };
}

function agentFor(url, config = {}) {
  return new ADCPMultiAgentClient([{ id: 'seller', name: 'Seller', agent_uri: url, protocol: 'mcp' }], {
    validation: { requests: 'warn', responses: 'warn' },
    ...config,
  }).agent('seller');
}

describe('capabilityDiscoveryEnvelope', () => {
  test('a preview wire release discovers unpinned', () => {
    assert.equal(capabilityDiscoveryEnvelope(undefined, PREVIEW_PIN), 'none');
    assert.equal(capabilityDiscoveryEnvelope(undefined, '3.2.0-rc.7'), 'none');
  });

  test('a stable wire release discovers unpinned too', () => {
    assert.equal(capabilityDiscoveryEnvelope(undefined, '3.1'), 'none');
    assert.equal(capabilityDiscoveryEnvelope(undefined, '3.2.1'), 'none');
    assert.equal(capabilityDiscoveryEnvelope(undefined, '3.3'), 'none');
    assert.equal(capabilityDiscoveryEnvelope(undefined), 'none');
  });

  test('an explicit envelope always wins', () => {
    assert.equal(capabilityDiscoveryEnvelope('auto', PREVIEW_PIN), 'auto');
    assert.equal(capabilityDiscoveryEnvelope('major-only', PREVIEW_PIN), 'major-only');
    assert.equal(capabilityDiscoveryEnvelope('auto', '3.3'), 'auto');
  });
});

describe('preview-pinned client against a 3.0-only seller', () => {
  let seller;

  before(async () => {
    seller = await startSeller30();
  });
  after(async () => {
    await closeMCPConnections();
    await seller.stop();
  });
  beforeEach(() => {
    seller.discoveryCalls.length = 0;
  });

  test('getAdcpCapabilities() discovers unpinned and succeeds', async () => {
    const result = await agentFor(seller.url, { adcpVersion: PREVIEW_PIN }).getAdcpCapabilities({});

    assert.equal(result.success, true, String(result.error));
    assert.deepEqual(result.data.adcp.supported_versions, ['3.0']);
    assert.deepEqual(seller.discoveryCalls, [{}], 'discovery must not carry the preview pin');
  });

  test('getCapabilities() discovers unpinned and succeeds', async () => {
    const capabilities = await agentFor(seller.url, { adcpVersion: PREVIEW_PIN }).getCapabilities();

    assert.equal(capabilities._synthetic, false);
    assert.deepEqual(capabilities.supportedVersions, ['3.0']);
    assert.ok(
      seller.discoveryCalls.every(args => args.adcp_version === undefined),
      JSON.stringify(seller.discoveryCalls)
    );
  });

  test('an adcp_version the caller passes is sent as-is and the refusal carries supported_versions', async () => {
    const result = await agentFor(seller.url, { adcpVersion: PREVIEW_PIN }).getAdcpCapabilities({
      adcp_version: PREVIEW_WIRE,
    });

    assert.equal(result.success, false);
    assert.equal(result.adcpError?.code, 'VERSION_UNSUPPORTED');
    assert.deepEqual(result.adcpError?.details?.supported_versions, ['3.0']);
    assert.equal(seller.discoveryCalls.length, 1, 'an explicit caller pin is not retried');
    assert.equal(seller.discoveryCalls[0].adcp_version, PREVIEW_WIRE);
  });

  test('an explicit versionEnvelope keeps discovery pinned', async () => {
    for (const config of [{ versionEnvelope: 'auto' }, {}]) {
      seller.discoveryCalls.length = 0;
      const options = config.versionEnvelope ? undefined : { versionEnvelope: 'auto' };
      const result = await agentFor(seller.url, { adcpVersion: PREVIEW_PIN, ...config }).getAdcpCapabilities(
        {},
        undefined,
        options
      );

      assert.equal(result.adcpError?.code, 'VERSION_UNSUPPORTED');
      assert.deepEqual(result.adcpError?.details?.supported_versions, ['3.0']);
      assert.deepEqual(
        seller.discoveryCalls.map(args => args.adcp_version),
        [PREVIEW_WIRE]
      );
    }
  });

  test('a stable pin discovers unpinned and succeeds', async () => {
    for (const adcpVersion of ['3.1', '3.3']) {
      seller.discoveryCalls.length = 0;
      const result = await agentFor(seller.url, { adcpVersion }).getAdcpCapabilities({});

      assert.equal(result.success, true, String(result.error));
      assert.deepEqual(seller.discoveryCalls, [{}], `${adcpVersion} discovery must carry no version fields`);
    }
  });

  test('the internal probe discovers unpinned for a stable pin', async () => {
    const capabilities = await agentFor(seller.url, { adcpVersion: '3.1' }).getCapabilities();

    assert.equal(capabilities._synthetic, false);
    assert.deepEqual(capabilities.supportedVersions, ['3.0']);
    assert.ok(
      seller.discoveryCalls.every(args => args.adcp_version === undefined && args.adcp_major_version === undefined),
      JSON.stringify(seller.discoveryCalls)
    );
  });

  test('a stable wire override discovers unpinned', async () => {
    const result = await agentFor(seller.url, { adcpVersion: PREVIEW_PIN, wireAdcpVersion: '3.2' }).getAdcpCapabilities(
      {}
    );

    assert.equal(result.success, true, String(result.error));
    assert.deepEqual(seller.discoveryCalls, [{}]);
  });

  test('an explicit versionEnvelope pins a stable discovery and leaves the refusal to the caller', async () => {
    const result = await agentFor(seller.url, { adcpVersion: '3.1', versionEnvelope: 'auto' }).getAdcpCapabilities({});

    assert.equal(result.adcpError?.code, 'VERSION_UNSUPPORTED');
    assert.deepEqual(result.adcpError?.details?.supported_versions, ['3.0']);
    assert.deepEqual(
      seller.discoveryCalls.map(args => args.adcp_version),
      ['3.1']
    );
  });

  test('a caller operationId keeps its single dispatch', async () => {
    const result = await agentFor(seller.url, { adcpVersion: '3.1' }).getAdcpCapabilities({}, undefined, {
      operationId: 'discovery-op-1',
    });

    assert.equal(result.success, true, String(result.error));
    assert.equal(result.metadata?.taskId, 'discovery-op-1');
    assert.deepEqual(seller.discoveryCalls, [{}]);
  });
});

describe('a GA client against a strict 3.0 seller that refuses versioned discovery', () => {
  let seller;

  before(async () => {
    seller = await startSeller30({ strict: true });
  });
  after(async () => {
    await closeMCPConnections();
    await seller.stop();
  });
  beforeEach(() => {
    seller.discoveryCalls.length = 0;
  });

  test('getAdcpCapabilities() on the SDK default pin succeeds with one unpinned call', async () => {
    const result = await agentFor(seller.url).getAdcpCapabilities({});

    assert.equal(result.success, true, String(result.error));
    assert.deepEqual(result.data.adcp.supported_versions, ['3.0']);
    assert.deepEqual(seller.discoveryCalls, [{}]);
  });

  test('getCapabilities() on a 3.3 pin establishes the 3.0 seller', async () => {
    const agent = agentFor(seller.url, { adcpVersion: '3.3' });
    const capabilities = await agent.getCapabilities();

    assert.equal(capabilities._synthetic, false);
    assert.deepEqual(capabilities.supportedVersions, ['3.0']);
    assert.ok(
      seller.discoveryCalls.every(args => args.adcp_version === undefined && args.adcp_major_version === undefined),
      JSON.stringify(seller.discoveryCalls)
    );
  });

  test('the explicit versioned probe is still available, and the strict seller refuses it', async () => {
    const result = await agentFor(seller.url, { adcpVersion: '3.3' }).getAdcpCapabilities({}, undefined, {
      versionEnvelope: 'auto',
    });

    assert.equal(result.success, false);
    assert.equal(result.adcpError?.code, 'INVALID_REQUEST');
    assert.deepEqual(
      seller.discoveryCalls.map(args => args.adcp_version),
      ['3.3']
    );
  });
});

/**
 * A seller listing `supported` that serves an unpinned call at `unpinnedServes`
 * and a pinned call at the pinned release (a major-only call at the oldest
 * listed release, DR-0034). `failPinnedWith` answers every pinned call with
 * that HTTP status instead.
 */
async function startWindowSeller({ supported, unpinnedServes, failPinnedWith }) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const rpc = body ? JSON.parse(body) : undefined;
    if (!rpc || rpc.id === undefined) return res.writeHead(202).end();
    const reply = result => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    };
    if (rpc.method === 'initialize') {
      return reply({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 's', version: '1' },
      });
    }
    if (rpc.method === 'tools/list') {
      return reply({ tools: [{ name: 'get_adcp_capabilities', inputSchema: { type: 'object' } }] });
    }
    if (rpc.method === 'tools/call') {
      const args = rpc.params?.arguments ?? {};
      calls.push(args);
      const pinned = args.adcp_version !== undefined || args.adcp_major_version !== undefined;
      if (pinned && failPinnedWith) {
        res.writeHead(failPinnedWith, { 'content-type': 'text/plain' });
        return res.end('slow down');
      }
      const served = args.adcp_version ?? (args.adcp_major_version !== undefined ? supported[0] : unpinnedServes);
      const payload = {
        adcp_version: served,
        adcp: { major_versions: [3], supported_versions: supported, idempotency: { supported: false } },
        supported_protocols: ['media_buy'],
      };
      return reply({ content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload });
    }
    res.writeHead(400).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    calls,
    stop: () => new Promise(resolve => server.close(resolve)),
  };
}

describe('discovery re-probes at the release negotiated from the unpinned answer', () => {
  async function withWindowSeller(t, options) {
    const seller = await startWindowSeller(options);
    t.after(async () => {
      await closeMCPConnections();
      await seller.stop();
    });
    return seller;
  }

  test('a 3.3 client and a seller listing 3.2 and 4.0 settle on the 3.2 answer, never the 4.0 one', async t => {
    const seller = await withWindowSeller(t, { supported: ['3.2', '4.0'], unpinnedServes: '4.0' });

    const result = await agentFor(seller.url, { adcpVersion: '3.3' }).getAdcpCapabilities({});
    assert.equal(result.success, true, String(result.error));
    assert.equal(result.data.adcp_version, '3.2');
    assert.deepEqual(
      seller.calls.map(args => args.adcp_version),
      [undefined, '3.2']
    );

    seller.calls.length = 0;
    const capabilities = await agentFor(seller.url, { adcpVersion: '3.3' }).getCapabilities();
    assert.equal(capabilities.servedVersion, '3.2', 'the cached capabilities are the 3.2 answer');
    assert.deepEqual(
      seller.calls.map(args => args.adcp_version),
      [undefined, '3.2']
    );
  });

  test('a 3.1 client and a seller listing 3.0, 3.2 and 3.3 settle on the 3.0 answer', async t => {
    const seller = await withWindowSeller(t, { supported: ['3.0', '3.2', '3.3'], unpinnedServes: '3.3' });

    const result = await agentFor(seller.url, { adcpVersion: '3.1' }).getAdcpCapabilities({});
    assert.equal(result.success, true, String(result.error));
    assert.equal(result.data.adcp_version, '3.0');
    // A 3.0 pin goes out major-only.
    assert.deepEqual(seller.calls, [{}, { adcp_major_version: 3 }]);
  });

  test('a stable pin the seller listed but did not serve unpinned is re-probed at the pin', async t => {
    const seller = await withWindowSeller(t, { supported: ['3.0', '3.1', '3.3'], unpinnedServes: '3.3' });

    const older = await agentFor(seller.url, { adcpVersion: '3.1' }).getAdcpCapabilities({});
    assert.equal(older.data.adcp_version, '3.1');
    assert.deepEqual(
      seller.calls.map(args => args.adcp_version),
      [undefined, '3.1']
    );

    seller.calls.length = 0;
    const current = await agentFor(seller.url, { adcpVersion: '3.3' }).getAdcpCapabilities({});
    assert.equal(current.data.adcp_version, '3.3');
    assert.deepEqual(seller.calls, [{}], 'an unpinned answer already at the negotiated release is used as-is');
  });

  test('a throttled re-probe keeps the unpinned answer, in at most two calls', async t => {
    const seller = await withWindowSeller(t, {
      supported: ['3.2', '3.3'],
      unpinnedServes: '3.3',
      failPinnedWith: 429,
    });

    const result = await agentFor(seller.url, { adcpVersion: '3.2' }).getAdcpCapabilities({});
    assert.equal(result.success, true, String(result.error));
    assert.equal(result.data.adcp_version, '3.3');
    assert.deepEqual(
      seller.calls.map(args => args.adcp_version),
      [undefined, '3.2']
    );
  });

  test('no common release means no re-probe', async t => {
    const seller = await withWindowSeller(t, { supported: ['4.0'], unpinnedServes: '4.0' });

    await agentFor(seller.url, { adcpVersion: '3.3' }).getAdcpCapabilities({});
    assert.deepEqual(seller.calls, [{}]);
  });
});

describe('testing discovery with a preview pin against a 3.0-only seller', () => {
  let seller;

  before(async () => {
    seller = await startSeller30();
  });
  after(async () => {
    await closeMCPConnections();
    await seller.stop();
  });
  beforeEach(() => {
    seller.discoveryCalls.length = 0;
  });

  test('discoverAgentProfile reads the seller profile instead of a VERSION_UNSUPPORTED', async () => {
    const client = createTestClient(seller.url, 'mcp', { adcpVersion: PREVIEW_PIN, allow_http: true });
    const { profile, step } = await discoverAgentProfile(client, undefined, PREVIEW_PIN);

    assert.equal(step.passed, true, String(step.error));
    assert.equal(profile.capabilities_probe_error, undefined);
    assert.deepEqual(profile.adcp_supported_versions, ['3.0']);
    assert.deepEqual(seller.discoveryCalls, [{}]);
  });

  test('a test that pins the envelope still probes VERSION_UNSUPPORTED with the pin', async () => {
    const client = createTestClient(seller.url, 'mcp', { adcpVersion: PREVIEW_PIN, versionEnvelope: 'auto' });
    const { profile } = await discoverAgentProfile(client, undefined, PREVIEW_PIN);

    assert.equal(
      profile.capabilities_probe_error,
      `VERSION_UNSUPPORTED: requested "${PREVIEW_WIRE}"; seller supports "3.0"`
    );
    assert.deepEqual(
      seller.discoveryCalls.map(args => args.adcp_version),
      [PREVIEW_WIRE]
    );
  });

  // universal/version-negotiation grades the seller's answer to the runner's
  // configured pin, so an authored get_adcp_capabilities step stays pinned.
  test('a storyboard get_adcp_capabilities step still sends the configured pin', async () => {
    const client = createTestClient(seller.url, 'mcp', { adcpVersion: PREVIEW_PIN });
    await executeStoryboardTask(client, 'get_adcp_capabilities', {});

    assert.deepEqual(
      seller.discoveryCalls.map(args => args.adcp_version),
      [PREVIEW_WIRE]
    );
  });

  test('a storyboard step follows an envelope the run chose', async () => {
    const client = createTestClient(seller.url, 'mcp', { adcpVersion: PREVIEW_PIN, versionEnvelope: 'major-only' });
    await executeStoryboardTask(client, 'get_adcp_capabilities', {});

    assert.deepEqual(seller.discoveryCalls, [{ adcp_major_version: 3 }]);
  });

  test('diagnostics name a requested release only when discovery sent one', () => {
    const unpinned = createTestClient('https://seller.example/mcp', 'mcp', { adcpVersion: PREVIEW_PIN });
    const pinned = createTestClient('https://seller.example/mcp', 'mcp', {
      adcpVersion: PREVIEW_PIN,
      versionEnvelope: 'auto',
    });
    const stable = createTestClient('https://seller.example/mcp', 'mcp', { adcpVersion: '3.2.1' });
    const stablePinned = createTestClient('https://seller.example/mcp', 'mcp', {
      adcpVersion: '3.2.1',
      versionEnvelope: 'auto',
    });

    assert.equal(testClientDiscoveryWireAdcpVersion(unpinned), undefined);
    assert.equal(testClientDiscoveryWireAdcpVersion(pinned), PREVIEW_WIRE);
    assert.equal(testClientDiscoveryWireAdcpVersion(stable), undefined);
    assert.equal(testClientDiscoveryWireAdcpVersion(stablePinned), '3.2');
  });

  // Discovery now reads the seller's release window, so comply reaches its
  // version check instead of reporting "Agent unreachable — VERSION_UNSUPPORTED".
  test('comply reports the version mismatch, not an unreachable agent', async () => {
    await assert.rejects(
      comply(seller.url, { allow_http: true, adcpVersion: PREVIEW_PIN, timeout_ms: 30_000 }),
      error => {
        assert.equal(error.name, 'CapabilityResolutionError');
        assert.equal(error.code, 'unsupported_adcp_version');
        // The synthetic preview has a schema root but no compliance corpus, so
        // comply runs the packaged 3.3 corpus.
        assert.equal(error.complianceVersion, require('../../dist/lib/version.js').DEFAULT_ADCP_VERSION);
        assert.deepEqual(error.supportedVersions, ['3.0']);
        return true;
      }
    );
    assert.ok(seller.discoveryCalls.length > 0, 'comply should have discovered capabilities');
    assert.ok(
      seller.discoveryCalls.every(args => args.adcp_version === undefined),
      `comply discovery must not carry the preview pin: ${JSON.stringify(seller.discoveryCalls)}`
    );
  });
});
