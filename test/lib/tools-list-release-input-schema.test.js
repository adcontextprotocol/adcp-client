/**
 * `tools/list` input schemas follow the release the listing is served at,
 * under the `all` tool profile as well as `media-buy` (adcp-client#3598).
 *
 * With `exposeToolSchemas`, the `all` profile used to pass every tool's input
 * hints through at the SDK's newest release, so a listing stamped 3.2 still
 * advertised 3.3 request fields such as `include_collections`, which the 3.2
 * request schema rejects.
 *
 * The oracle for "added in 3.3" is the `x-added-in` marker on the 3.3.0 MCP
 * input projection the SDK bundles.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');

const { createAdcpServer } = require('../../dist/lib/server/create-adcp-server.js');
const { createModernMcpServerAdapter } = require('../../dist/lib/server/mcp-modern-server.js');
const { getMcpToolSchema } = require('../../dist/lib/validation/schema-loader.js');

function buildServer(options = {}) {
  return createAdcpServer({
    name: 'release-input-schema-seller',
    version: '1.0.0',
    idempotency: 'disabled',
    defaultAdcpVersion: '3.2',
    capabilities: { supported_versions: ['3.1', '3.2', '3.3'] },
    exposeToolSchemas: true,
    mcpToolProfile: 'all',
    ...options,
    mediaBuy: {
      getProducts: async () => ({ products: [] }),
      listProducts: async () => ({ outcome: 'listed', products: [], feed_version: 'f1', pricing_version: 'p1' }),
      requestProposals: async () => ({ outcome: 'proposed', proposals: [] }),
      getMediaBuys: async () => ({ media_buys: [] }),
      listCollections: async () => ({
        outcome: 'listed',
        collections: [],
        collections_version: 'v1',
        cache_scope: 'public',
      }),
    },
    accounts: {
      listAccounts: async () => ({ accounts: [] }),
    },
  });
}

function listTools(server, pin) {
  if (pin === undefined) return server.dispatchTestRequest({ method: 'tools/list' });
  return server.dispatchTestRequest({ method: 'tools/list', params: { _meta: { adcp_version: pin } } });
}

// Request properties the 3.3.0 schema marks as added in 3.3, per tool.
function addedIn33(toolName) {
  const projection = getMcpToolSchema(toolName, 'input', { protocolVersion: '2026-07-28' }, '3.3.0');
  return Object.entries(projection?.properties ?? {})
    .filter(([, schema]) => /^3\.3\./.test(String(schema?.['x-added-in'] ?? '')))
    .map(([name]) => name);
}

const properties = tool => Object.keys(tool.inputSchema?.properties ?? {});
const toolNamed = (listed, name) => listed.tools.find(tool => tool.name === name);

function assertNo33Fields(listed, label) {
  let checked = 0;
  for (const tool of listed.tools) {
    const leaked = addedIn33(tool.name).filter(field => properties(tool).includes(field));
    assert.deepEqual(leaked, [], `${label}: ${tool.name} advertises fields added in 3.3`);
    if (addedIn33(tool.name).length > 0) checked += 1;
  }
  assert.ok(checked >= 2, `${label}: fixture lists tools that gained fields in 3.3 (${checked})`);
}

describe('tools/list input schemas follow the listing release (legacy MCP transport)', () => {
  for (const profile of ['all', 'media-buy']) {
    test(`${profile} profile: a 3.2 listing, pinned or unpinned, advertises no 3.3 request field`, async () => {
      const server = buildServer({ mcpToolProfile: profile });
      for (const pin of ['3.2', undefined]) {
        const listed = await listTools(server, pin);
        assert.equal(listed._meta.adcp_version, '3.2');
        assert.equal(listed._meta.adcp_profile, profile);
        assertNo33Fields(listed, `${profile} ${pin ?? 'unpinned'}`);
      }
    });

    test(`${profile} profile: a 3.3 listing keeps the 3.3 request fields`, async () => {
      const server = buildServer({ mcpToolProfile: profile });
      const listed = await listTools(server, '3.3');
      assert.equal(listed._meta.adcp_version, '3.3');
      for (const name of ['list_products', 'request_proposals']) {
        assert.ok(properties(toolNamed(listed, name)).includes('include_collections'), name);
      }
    });
  }

  test('all profile: the 3.3-rc.3 alias lists the 3.3 input schemas', async () => {
    const server = buildServer();
    const target = await listTools(server, '3.3');
    const aliased = await listTools(server, '3.3-rc.3');
    assert.deepEqual(aliased, target);
    assert.ok(properties(toolNamed(aliased, 'list_products')).includes('include_collections'));
  });

  test('all profile: a 3.1 listing drops request fields its release does not define', async () => {
    const server = buildServer();
    const listed = await listTools(server, '3.1');
    assert.equal(listed._meta.adcp_version, '3.1');
    const getProducts = properties(toolNamed(listed, 'get_products'));
    assert.ok(getProducts.includes('brief'), 'fixture: 3.1 get_products keeps its own fields');
    assert.ok(!getProducts.includes('acceptance_context'), 'acceptance_context is not a 3.1 request field');
  });

  test('all profile: a 3.x listing keeps the request fields AdCP 4.0 removed, and a 4.0 one leaves them out', async () => {
    const server = createAdcpServer({
      name: 'removed-in-4-0',
      version: '1.0.0',
      idempotency: 'disabled',
      capabilities: { supported_versions: ['3.0', '3.1', '3.2', '3.3', '4.0-beta.1'] },
      exposeToolSchemas: true,
      mcpToolProfile: 'all',
      mediaBuy: {
        getProducts: async () => ({ products: [] }),
        createMediaBuy: async () => ({}),
        listCreativeFormats: async () => ({ formats: [] }),
      },
      signals: { getSignals: async () => ({ signals: [] }) },
    });
    for (const [tool, field] of [
      ['create_media_buy', 'plan_id'],
      ['get_signals', 'max_results'],
      ['list_creative_formats', 'format_ids'],
    ]) {
      for (const release of ['3.0', '3.1', '3.2', '3.3']) {
        const listed = toolNamed(await listTools(server, release), tool);
        assert.ok(properties(listed).includes(field), `${tool} ${field} at ${release}`);
        assert.ok(properties(listed).includes('adcp_version') || release === '3.0', 'keeps the shared fields');
      }
      const listed = toolNamed(await listTools(server, '4.0-beta.1'), tool);
      assert.ok(!properties(listed).includes(field), `${tool} ${field} at 4.0-beta.1`);
    }
    // A listing that names no release is served at the default one.
    assert.ok(properties(toolNamed(await listTools(server), 'get_signals')).includes('max_results'));
  });

  test('all profile: the 3.2 listing keeps every field the 3.2 schema defines', async () => {
    const server = buildServer();
    const listed = await listTools(server, '3.2');
    const listProducts = properties(toolNamed(listed, 'list_products'));
    const declared = Object.keys(
      getMcpToolSchema('list_products', 'input', { protocolVersion: '2026-07-28' }, '3.2.8').properties
    );
    assert.deepEqual(
      listProducts.filter(field => !declared.includes(field)),
      [],
      'no field outside the 3.2 schema'
    );
    assert.ok(listProducts.length > 5, 'fixture: the 3.2 listing still carries hints');
  });

  test('without exposeToolSchemas the listing is unchanged', async () => {
    const server = buildServer({ exposeToolSchemas: false });
    for (const pin of ['3.2', '3.3']) {
      const listed = await listTools(server, pin);
      assert.deepEqual(properties(toolNamed(listed, 'list_products')), []);
    }
  });
});

async function listen(httpServer) {
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${httpServer.address().port}/mcp`;
}

describe('tools/list input schemas follow the listing release (MCP 2026-07-28 transport)', () => {
  test('all profile: 3.2 lists no 3.3 request field; 3.3 keeps them', async t => {
    const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client');
    const adapter = createModernMcpServerAdapter(buildServer());
    const httpServer = createServer((req, res) => void adapter.handle(req, res));
    const url = await listen(httpServer);
    const client = new Client(
      { name: 'release-input-schema-client', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } }
    );
    t.after(async () => {
      await client.close().catch(() => {});
      await adapter.close();
      await new Promise(resolve => httpServer.close(resolve));
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));

    assertNo33Fields(await client.listTools({ _meta: { adcp_version: '3.2' } }), 'modern 3.2');
    const newer = await client.listTools({ _meta: { adcp_version: '3.3' } });
    assert.ok(properties(toolNamed(newer, 'list_products')).includes('include_collections'));
  });
});

/** Every framework tool, from the SDK's own domain tables, with a handler that is never called. */
function serverWithEveryTool(options = {}) {
  const handler = async () => ({});
  const domains = {
    mediaBuy:
      'getProducts listProducts listCollections requestProposals refineProposals declineProposals buyProducts acceptProposal controlMediaBuy listProposals createMediaBuy updateMediaBuy getMediaBuys getMediaBuyDelivery providePerformanceFeedback listCreativeFormats syncCreatives listCreatives',
    signals: 'getSignals activateSignal',
    creative:
      'listCreativeFormats listTransformers buildCreative previewCreative validateInput syncCreatives listCreatives getCreativeDelivery getCreativeFeatures',
    governance:
      'createPropertyList updatePropertyList getPropertyList listPropertyLists deletePropertyList createCollectionList updateCollectionList getCollectionList listCollectionLists deleteCollectionList listContentStandards getContentStandards createContentStandards updateContentStandards calibrateContent validateContentDelivery getMediaBuyArtifacts syncPlans checkGovernance reportPlanOutcome getPlanAuditLogs',
    accounts: 'listAccounts syncAccounts syncGovernance reportUsage getAccountFinancials',
    brandRights: 'getBrandIdentity getRights acquireRights updateRights',
    eventTracking: 'syncEventSources logEvent syncAudiences syncCatalogs',
    sponsoredIntelligence: 'getOffering initiateSession sendMessage terminateSession',
  };
  const config = Object.fromEntries(
    Object.entries(domains).map(([domain, names]) => [
      domain,
      Object.fromEntries(names.split(' ').map(name => [name, handler])),
    ])
  );
  return createAdcpServer({ name: 'every-tool', version: '1.0.0', idempotency: 'disabled', ...config, ...options });
}

describe('without exposeToolSchemas, the default', () => {
  test('every tool lists the same open schema at every release', async () => {
    const server = serverWithEveryTool();
    for (const release of [undefined, '3.0', '3.1', '3.2', '3.3']) {
      for (const mcpToolProfile of [undefined, 'all']) {
        const listed = await listTools(mcpToolProfile ? serverWithEveryTool({ mcpToolProfile }) : server, release);
        assert.ok(listed.tools.length > 15, `${release}: ${listed.tools.length} tools`);
        if (mcpToolProfile !== 'all') continue;
        assert.ok(listed.tools.length > 40, `${release}: ${listed.tools.length} tools`);
        const closed = listed.tools.filter(tool => Object.keys(tool.inputSchema.properties ?? {}).length > 0);
        assert.deepEqual(
          closed.map(tool => `${tool.name}: ${properties(tool)}`),
          [],
          `a ${release ?? 'versionless'} caller sees a schema that names only some fields`
        );
      }
    }
  });
});
