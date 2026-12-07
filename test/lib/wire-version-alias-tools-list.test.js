/**
 * MCP `tools/list` resolves a wire-version alias the way a tool call does
 * (adcp-client#3861). A buyer pinned to `3.3-rc.3` gets 3.3-shaped tool
 * calls, so discovery must list 3.3's tools and schemas too, not fall back to
 * the server's default release.
 *
 * The seller here defaults unpinned callers to 3.2 and also serves 3.3, the
 * configuration where the alias used to list 3.2. `list_collections` exists
 * only from 3.3, so it tells the two catalogs apart.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');

const { createAdcpServer } = require('../../dist/lib/server/create-adcp-server.js');
const { createModernMcpServerAdapter } = require('../../dist/lib/server/mcp-modern-server.js');

const ALIAS = '3.3-rc.3';

function buildServer(options = {}) {
  return createAdcpServer({
    name: 'alias-discovery-seller',
    version: '1.0.0',
    idempotency: 'disabled',
    defaultAdcpVersion: '3.2',
    capabilities: { supported_versions: ['3.2', '3.3'] },
    exposeToolSchemas: true,
    ...options,
    mediaBuy: {
      getProducts: async () => ({ products: [] }),
      listCollections: async () => ({
        outcome: 'listed',
        collections: [],
        collections_version: 'v1',
        cache_scope: 'public',
      }),
    },
  });
}

function listTools(server, pin, carrier = '_meta') {
  if (pin === undefined) return server.dispatchTestRequest({ method: 'tools/list' });
  const params = carrier === '_meta' ? { _meta: { adcp_version: pin } } : { adcp_version: pin };
  return server.dispatchTestRequest({ method: 'tools/list', params });
}

const names = listed => listed.tools.map(tool => tool.name).sort();

describe('tools/list pinned to the 3.3-rc.3 alias (legacy MCP transport)', () => {
  test('lists exactly the 3.3 catalog, under either version carrier', async () => {
    const server = buildServer();
    const target = await listTools(server, '3.3');
    assert.ok(names(target).includes('list_collections'), 'fixture: 3.3 lists list_collections');

    for (const carrier of ['_meta', 'params']) {
      const aliased = await listTools(server, ALIAS, carrier);
      assert.deepEqual(aliased, target, carrier);
    }
  });

  test('a 3.2 pin, and an unpinned caller, still get the 3.2 catalog', async () => {
    const server = buildServer();
    const target = await listTools(server, '3.3');
    for (const listed of [await listTools(server, '3.2'), await listTools(server, undefined)]) {
      assert.equal(listed._meta.adcp_version, '3.2');
      assert.ok(!names(listed).includes('list_collections'));
      assert.notDeepEqual(listed, target);
    }
  });

  test('the listed catalog matches the release an alias-pinned call is served', async () => {
    const server = buildServer();
    const call = await server.invoke({ toolName: 'list_collections', args: { adcp_version: ALIAS } });
    assert.notEqual(call.isError, true, JSON.stringify(call.structuredContent));
    assert.equal(call.structuredContent.adcp_version, ALIAS);
    assert.ok(names(await listTools(server, ALIAS)).includes('list_collections'));
  });

  test('wireVersionAliases: false does not alias discovery, as calls refuse the alias', async () => {
    const server = buildServer({ wireVersionAliases: false });
    const call = await server.invoke({ toolName: 'get_products', args: { adcp_version: ALIAS, brief: 'x' } });
    assert.equal(call.structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED');

    // An unaccepted prerelease pin lists the default catalog, exactly as an
    // unknown release candidate such as 3.3-rc.2 does.
    const aliased = await listTools(server, ALIAS);
    assert.deepEqual(aliased, await listTools(server, '3.3-rc.2'));
    assert.deepEqual(aliased, await listTools(server, undefined));
    assert.ok(!names(aliased).includes('list_collections'));
  });
});

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}/mcp`;
}

describe('tools/list pinned to the 3.3-rc.3 alias (MCP 2026-07-28 transport)', () => {
  async function connect(t, options) {
    const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client');
    const adapter = createModernMcpServerAdapter(buildServer(options));
    const httpServer = createServer((req, res) => void adapter.handle(req, res));
    const url = await listen(httpServer);
    const client = new Client(
      { name: 'alias-discovery-client', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } }
    );
    t.after(async () => {
      await client.close().catch(() => {});
      await adapter.close();
      await new Promise(resolve => httpServer.close(resolve));
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    return client;
  }

  test('lists exactly the 3.3 catalog; a 3.2 pin still lists 3.2', async t => {
    const client = await connect(t);
    const target = await client.listTools({ _meta: { adcp_version: '3.3' } });
    assert.ok(names(target).includes('list_collections'));
    assert.deepEqual(await client.listTools({ _meta: { adcp_version: ALIAS } }), target);

    const older = await client.listTools({ _meta: { adcp_version: '3.2' } });
    assert.equal(older._meta.adcp_version, '3.2');
    assert.ok(!names(older).includes('list_collections'));
  });

  test('wireVersionAliases: false does not alias discovery', async t => {
    const client = await connect(t, { wireVersionAliases: false });
    const aliased = await client.listTools({ _meta: { adcp_version: ALIAS } });
    assert.deepEqual(aliased, await client.listTools({ _meta: { adcp_version: '3.3-rc.2' } }));
    assert.ok(!names(aliased).includes('list_collections'));
  });
});
