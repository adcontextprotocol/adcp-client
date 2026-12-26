/**
 * A seller that lists only AdCP 4 releases: which clients reach it, and what
 * the refusal tells the ones that do not.
 */

process.env.NODE_ENV = 'test';

const { after, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { ADCP_VERSION, SingleAgentClient, VersionUnsupportedError } = require('../../dist/lib/index.js');
const protocols = require('../../dist/lib/protocols');

const RELEASE = '4.0-beta.1';

/** An HTTP MCP seller, so the client runs its real capability discovery. */
async function startSeller(t, supportedVersions) {
  const calls = [];
  const majors = [...new Set(supportedVersions.map(version => Number(version[0])))];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rpc = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    if (req.method !== 'POST') return void res.writeHead(405).end();
    if (rpc.method === 'notifications/initialized') return void res.writeHead(202).end();
    const reply = result => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    };
    if (rpc.method === 'initialize') {
      return reply({ protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'seller', version: '1' } });
    }
    if (rpc.method === 'tools/list') {
      return reply({
        tools: ['get_adcp_capabilities', 'get_media_buys'].map(name => ({ name, inputSchema: { type: 'object' } })),
      });
    }
    if (rpc.method !== 'tools/call') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(
        JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } })
      );
    }
    const args = rpc.params?.arguments ?? {};
    let structured;
    if (rpc.params?.name === 'get_adcp_capabilities') {
      structured = {
        status: 'completed',
        adcp_version: supportedVersions.at(-1),
        adcp: {
          // AdCP 4.0 removed `major_versions`.
          ...(majors.includes(3) && { major_versions: majors }),
          supported_versions: supportedVersions,
          idempotency: { supported: true, replay_ttl_seconds: 86400 },
        },
        supported_protocols: ['media_buy'],
        account: { supported_billing: ['operator'] },
        media_buy: { buying_modes: ['brief'] },
      };
    } else {
      calls.push(args);
      structured = { status: 'completed', adcp_version: args.adcp_version, media_buys: [] };
    }
    return reply({ structuredContent: structured, content: [{ type: 'text', text: JSON.stringify(structured) }] });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise(resolve => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, calls };
}

const clientFor = (url, config = {}) =>
  new SingleAgentClient(
    { id: `seller-${url}`, name: 'seller', agent_uri: url, protocol: 'mcp' },
    {
      allowPrivateIp: true,
      transport: { allowPrivateIp: true },
      validation: { requests: 'strict', responses: 'strict' },
      ...config,
    }
  );

after(() => protocols.closeConnections('mcp'));

describe('a client on AdCP 4 and a seller that lists only 4.x releases', () => {
  for (const [name, config, options] of [
    ['adcpVersion', { adcpVersion: ADCP_VERSION }],
    ['adcpVersion in release precision', { adcpVersion: RELEASE }],
    ['wireAdcpVersion', { wireAdcpVersion: RELEASE }],
    ['wireAdcpVersion on a client pinned to 3.3', { adcpVersion: '3.3', wireAdcpVersion: RELEASE }],
    ['both', { adcpVersion: ADCP_VERSION, wireAdcpVersion: RELEASE }],
    ['wireAdcpVersion on the call', {}, { wireAdcpVersion: RELEASE }],
  ]) {
    test(`${name} reaches it at the release they share`, async t => {
      const seller = await startSeller(t, [RELEASE]);
      const result = await clientFor(seller.url, config).getMediaBuys(
        { status_filter: ['active'] },
        undefined,
        options
      );
      assert.equal(result.success, true, result.error);
      assert.equal(seller.calls.length, 1);
      assert.equal(seller.calls[0].adcp_version, RELEASE);
      assert.equal(Object.hasOwn(seller.calls[0], 'adcp_major_version'), false);
    });
  }

  test('a 4.x release they do not share is refused before anything is sent', async t => {
    const seller = await startSeller(t, ['4.0-beta.2']);
    for (const config of [{ adcpVersion: ADCP_VERSION }, { wireAdcpVersion: RELEASE }]) {
      await assert.rejects(clientFor(seller.url, config).getMediaBuys({ status_filter: ['active'] }));
    }
    assert.equal(seller.calls.length, 0);
  });
});

describe('a client on AdCP 4 and a seller that lists only 3.x releases', () => {
  test('adcpVersion negotiates down to the newest 3.x release the seller lists', async t => {
    const seller = await startSeller(t, ['3.2', '3.3']);
    const result = await clientFor(seller.url, { adcpVersion: ADCP_VERSION }).getMediaBuys({
      status_filter: ['active'],
    });
    assert.equal(result.success, true, result.error);
    assert.equal(seller.calls[0].adcp_version, '3.3');
    assert.equal(seller.calls[0].adcp_major_version, 3);
  });
});

describe('a client that sets no release', () => {
  test('refuses a 4.x-only seller, naming its releases and the opt-in', async t => {
    const seller = await startSeller(t, [RELEASE]);
    await assert.rejects(clientFor(seller.url).getMediaBuys({ status_filter: ['active'] }), error => {
      assert.ok(error instanceof VersionUnsupportedError, String(error));
      assert.equal(error.code, 'VERSION_UNSUPPORTED');
      assert.deepEqual(error.supportedVersions, [RELEASE]);
      assert.match(error.message, /seller lists AdCP 4\.0-beta\.1/);
      assert.match(error.message, /this client speaks AdCP 3\.3 or older/);
      assert.match(error.message, /adcpVersion: '4\.0\.0-beta\.1'/);
      assert.doesNotMatch(error.message, /configured AdCP 3 release/);
      return true;
    });
    assert.equal(seller.calls.length, 0);
  });

  test('points to wireAdcpVersion for a release this SDK carries no schemas for', async t => {
    const seller = await startSeller(t, ['4.0-beta.2']);
    await assert.rejects(clientFor(seller.url).getMediaBuys({ status_filter: ['active'] }), error => {
      assert.match(error.message, /seller lists AdCP 4\.0-beta\.2/);
      assert.match(error.message, /wireAdcpVersion: '4\.0-beta\.2'/);
      return true;
    });
  });
});
