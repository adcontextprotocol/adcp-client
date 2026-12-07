/**
 * `refine_proposals` is defined from AdCP 3.2. A caller pinned to 3.0 or 3.1
 * must be refused with VERSION_UNSUPPORTED, as every other 3.2 lifecycle tool
 * is, and discovery at those pins must not list it (adcp-client#3599).
 *
 * The server used to treat `refine_proposals` as defined in every release, so
 * a 3.1 call reached the platform handler and 3.0/3.1 tools/list advertised it.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');

const { createAdcpServer } = require('../../dist/lib/server/create-adcp-server.js');
const { createModernMcpServerAdapter } = require('../../dist/lib/server/mcp-modern-server.js');
const { InMemoryStateStore } = require('../../dist/lib/server/index.js');

const AUTH = { authInfo: { token: 'redacted', clientId: 'buyer-a', scopes: [] } };

function buildServer() {
  const refineCalls = [];
  const server = createAdcpServer({
    name: 'refine-version-gate-seller',
    version: '1.0.0',
    stateStore: new InMemoryStateStore(),
    idempotency: 'disabled',
    capabilities: { supported_versions: ['3.0', '3.1', '3.2', '3.3'] },
    mediaBuy: {
      getProducts: async () => ({ products: [] }),
    },
    proposalNegotiation: {
      capabilities: { supported_dimensions: ['total_budget'] },
      resolveScope: ctx => ({ tenant_id: 'seller-tenant', principal_id: ctx.authInfo?.clientId ?? 'buyer' }),
      refineProposals: async params => {
        refineCalls.push(params);
        return {
          status: 'completed',
          results: params.refinements.map(entry => ({
            source_proposal_id: entry.proposal_id,
            outcome: 'unable',
            reason_code: 'source_unavailable',
            reason: 'not present',
          })),
          products: [],
        };
      },
    },
  });
  return { server, refineCalls };
}

function refine(server, adcpVersion) {
  return server.dispatchTestRequest(
    {
      method: 'tools/call',
      params: {
        name: 'refine_proposals',
        arguments: {
          adcp_version: adcpVersion,
          adcp_major_version: 3,
          idempotency_key: `refine-version-gate-${adcpVersion}-0001`,
          refinements: [{ proposal_id: 'source-1', action: 'finalize' }],
        },
      },
    },
    AUTH
  );
}

const names = listed => listed.tools.map(tool => tool.name);

describe('refine_proposals at releases that do not define it', () => {
  for (const pin of ['3.0', '3.1']) {
    test(`a ${pin} call is refused with VERSION_UNSUPPORTED and never reaches the handler`, async () => {
      const { server, refineCalls } = buildServer();
      const response = await refine(server, pin);
      assert.equal(response.isError, true, JSON.stringify(response.structuredContent));
      assert.equal(response.structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED');
      assert.match(response.structuredContent.adcp_error.message, /refine_proposals is not defined/);
      assert.equal(refineCalls.length, 0);
    });

    test(`tools/list at ${pin} does not list refine_proposals`, async () => {
      const { server } = buildServer();
      const listed = await server.dispatchTestRequest({
        method: 'tools/list',
        params: { _meta: { adcp_version: pin } },
      });
      assert.equal(listed._meta.adcp_version.startsWith(pin), true, listed._meta.adcp_version);
      assert.ok(names(listed).includes('get_products'), 'fixture: the listing is populated');
      assert.ok(!names(listed).includes('refine_proposals'));
    });
  }

  test('3.2 and 3.3 calls still reach the handler, and their listings include the tool', async () => {
    const { server, refineCalls } = buildServer();
    for (const pin of ['3.2', '3.3']) {
      const response = await refine(server, pin);
      assert.notEqual(response.isError, true, JSON.stringify(response.structuredContent));
      assert.equal(response.structuredContent.results[0].outcome, 'unable');
      const listed = await server.dispatchTestRequest({
        method: 'tools/list',
        params: { _meta: { adcp_version: pin } },
      });
      assert.ok(names(listed).includes('refine_proposals'), pin);
    }
    assert.equal(refineCalls.length, 2);
  });
});

async function listen(httpServer) {
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${httpServer.address().port}/mcp`;
}

describe('refine_proposals discovery on the MCP 2026-07-28 transport', () => {
  test('3.0 and 3.1 listings omit refine_proposals; 3.2 and 3.3 list it', async t => {
    const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client');
    const adapter = createModernMcpServerAdapter(buildServer().server);
    const httpServer = createServer((req, res) => void adapter.handle(req, res));
    const url = await listen(httpServer);
    const client = new Client(
      { name: 'refine-version-gate-client', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } }
    );
    t.after(async () => {
      await client.close().catch(() => {});
      await adapter.close();
      await new Promise(resolve => httpServer.close(resolve));
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));

    for (const pin of ['3.0', '3.1']) {
      const listed = await client.listTools({ _meta: { adcp_version: pin } });
      assert.ok(names(listed).includes('get_products'), `fixture: the ${pin} listing is populated`);
      assert.ok(!names(listed).includes('refine_proposals'), pin);
    }
    for (const pin of ['3.2', '3.3']) {
      const listed = await client.listTools({ _meta: { adcp_version: pin } });
      assert.ok(names(listed).includes('refine_proposals'), pin);
    }
  });
});
