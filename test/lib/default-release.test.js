/**
 * The default AdCP release while the SDK is generated from a 4.0 prerelease:
 * what a client or server that names no release speaks, how a server opts into
 * the prerelease, and the two fields 4.0 requires that the types leave optional.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { z } = require('zod');

const {
  ADCP_VERSION,
  AgentClient,
  DEFAULT_ADCP_VERSION,
  LegacyContentStandardsAdapter,
} = require('../../dist/lib/index.js');
const { toReleasePrecisionVersion } = require('../../dist/lib/version.js');
const { createAdcpServer } = require('../../dist/lib/server/create-adcp-server.js');
const { getValidator } = require('../../dist/lib/validation/schema-loader.js');
const { validateResponse } = require('../../dist/lib/validation/schema-validator.js');
const { createTestProduct } = require('./test-fixtures');

const PRERELEASE = toReleasePrecisionVersion(ADCP_VERSION);
const DEFAULT = toReleasePrecisionVersion(DEFAULT_ADCP_VERSION);

test('the default release is the last AdCP 3.3 patch until AdCP 4.0 is GA', () => {
  assert.equal(ADCP_VERSION, '4.0.0-beta.1');
  assert.equal(DEFAULT_ADCP_VERSION, '3.3.7');
});

test('examples and the release worksheet name the default release, not the prerelease', () => {
  const root = path.join(__dirname, '../..');
  const examples = fs
    .readdirSync(path.join(root, 'examples'), { recursive: true })
    .filter(file => /\.[cm]?[jt]s$/.test(file));
  assert.ok(examples.length > 5);
  for (const file of examples) {
    const source = fs.readFileSync(path.join(root, 'examples', file), 'utf8');
    assert.doesNotMatch(source, /adcpVersion:\s*ADCP_VERSION\b/, `${file} opts into the prerelease`);
  }
  const worksheet = fs.readFileSync(path.join(root, 'docs/migration-14.x-rc-worksheet.md'), 'utf8');
  assert.ok(worksheet.includes(`| Default AdCP wire release | \`${DEFAULT_ADCP_VERSION}\` |`));
});

test('LegacyContentStandardsAdapter answers with a verdict every 3.x release accepts', async () => {
  const adapter = new (class extends LegacyContentStandardsAdapter {
    isSupported() {
      return true;
    }
  })();
  const answer = await adapter.validateContentDelivery({ standards_id: 's', records: [{ record_id: 'r1' }] });
  for (const release of ['3.0', '3.1', '3.2', '3.3']) {
    const outcome = validateResponse('validate_content_delivery', JSON.parse(JSON.stringify(answer)), release);
    assert.equal(outcome.valid, true, `${release}: ${JSON.stringify(outcome.issues)}`);
  }
});

function server(config = {}) {
  const seen = [];
  const instance = createAdcpServer({
    name: 'default-release',
    version: '1.0.0',
    idempotency: 'disabled',
    validation: { requests: 'strict', responses: 'strict' },
    exposeToolSchemas: true,
    resolveAccount: async ref => ({ id: ref.account_id ?? 'a' }),
    mediaBuy: {
      getProducts: async () => ({ products: [], cache_scope: 'public' }),
      getMediaBuys: async params => {
        seen.push(params.status_filter);
        return { media_buys: [] };
      },
    },
    ...config,
  });
  const call = async (name, args) =>
    (await instance.dispatchTestRequest({ method: 'tools/call', params: { name, arguments: args } })).structuredContent;
  const list = async version =>
    instance.dispatchTestRequest({
      method: 'tools/list',
      params: version === undefined ? {} : { _meta: { adcp_version: version } },
    });
  return { instance, call, list, seen };
}

describe('createAdcpServer', () => {
  test('a server that configures no release neither advertises nor serves the prerelease', async () => {
    const { instance, call, list } = server();
    assert.equal(instance.getAdcpVersion(), DEFAULT_ADCP_VERSION);
    const caps = await call('get_adcp_capabilities', {});
    assert.equal(caps.adcp_version, DEFAULT);
    assert.deepEqual(caps.adcp.major_versions, [3]);
    assert.equal(caps.adcp.supported_versions, undefined);
    assert.ok(!JSON.stringify([caps, await list()]).includes(PRERELEASE));
    assert.ok(!JSON.stringify([caps, await list()]).includes(ADCP_VERSION));

    const refused = await call('get_products', { adcp_version: PRERELEASE, buying_mode: 'brief', brief: 'x' });
    assert.equal(refused.adcp_error.code, 'VERSION_UNSUPPORTED');
    assert.deepEqual(refused.adcp_error.details.supported_versions, ['3']);
  });

  for (const [how, config] of [
    ['adcpVersion', { adcpVersion: ADCP_VERSION }],
    ['capabilities.supported_versions', { capabilities: { supported_versions: ['3.2', '3.3', PRERELEASE] } }],
  ]) {
    test(`${how} opts in, and a request that names no release still gets the default one`, async () => {
      const { call, list } = server(config);
      const caps = await call('get_adcp_capabilities', { adcp_version: PRERELEASE });
      assert.equal(caps.adcp_version, PRERELEASE, JSON.stringify(caps));
      assert.equal(Object.hasOwn(caps.adcp, 'major_versions'), false, 'AdCP 4.0 has no major_versions');
      for (const release of ['3.2', '3.3', PRERELEASE]) {
        assert.ok(caps.adcp.supported_versions.includes(release), release);
        const answer = await call('get_products', { adcp_version: release, buying_mode: 'brief', brief: 'x' });
        assert.equal(answer.adcp_version, release, JSON.stringify(answer));
      }
      assert.equal((await call('get_products', { buying_mode: 'brief', brief: 'x' })).adcp_version, DEFAULT);
      assert.equal((await call('get_adcp_capabilities', {})).adcp_version, DEFAULT);
      assert.equal(toReleasePrecisionVersion((await list())._meta.adcp_version), DEFAULT);
      assert.equal(toReleasePrecisionVersion((await list(PRERELEASE))._meta.adcp_version), PRERELEASE);
    });
  }

  test('a server that lists only AdCP 3 releases does not report the prerelease', async () => {
    const { instance } = server({ capabilities: { supported_versions: ['3.2', '3.3'] } });
    assert.equal(instance.getAdcpVersion(), DEFAULT_ADCP_VERSION);
  });

  test('a server that lists only the prerelease answers every request in it', async () => {
    const { call } = server({ capabilities: { supported_versions: [PRERELEASE] } });
    assert.equal((await call('get_adcp_capabilities', {})).adcp_version, PRERELEASE);
  });

  test('handlers of an unconfigured server read the shapes of the generated types', async () => {
    const { call, seen } = server();
    for (const status_filter of ['active', ['active']]) {
      const answer = await call('get_media_buys', { adcp_version: '3.3', account: { account_id: 'a' }, status_filter });
      assert.deepEqual(answer.media_buys, [], JSON.stringify(answer));
    }
    assert.deepEqual(seen, [['active'], ['active']]);
  });

  test('identity33 stays an AdCP 3.3 experiment', async () => {
    const { call } = server({ identity33: { authorize: async () => {} } });
    assert.equal((await call('get_adcp_capabilities', { adcp_version: '3.3' })).adcp_version, '3.3');
    const refused = await call('get_adcp_capabilities', { adcp_version: PRERELEASE });
    assert.equal(refused.adcp_error.code, 'VERSION_UNSUPPORTED');
    assert.throws(
      () => server({ identity33: { authorize: async () => {} }, adcpVersion: ADCP_VERSION }),
      /identity33 is an AdCP 3\.3 experiment/
    );
  });
});

async function buyer(t, supportedVersions, config = {}) {
  const calls = [];
  const seller = new McpServer({ name: 'seller', version: '1.0.0' });
  const majors = [...new Set(supportedVersions.map(version => Number(version[0])))];
  seller.registerTool('get_adcp_capabilities', { inputSchema: z.object({}).passthrough() }, async () => ({
    content: [],
    structuredContent: {
      status: 'completed',
      adcp_version: supportedVersions.at(-1),
      adcp: {
        ...(majors.includes(3) && { major_versions: majors }),
        supported_versions: supportedVersions,
        idempotency: { supported: true, replay_ttl_seconds: 86400 },
      },
      supported_protocols: ['media_buy'],
      media_buy: { buying_modes: ['brief'] },
    },
  }));
  seller.registerTool('get_media_buys', { inputSchema: z.object({}).passthrough() }, async args => {
    calls.push(args);
    return { content: [], structuredContent: { status: 'completed', adcp_version: args.adcp_version, media_buys: [] } };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'buyer', version: '1.0.0' });
  await seller.connect(b);
  await mcp.connect(a);
  t.after(async () => {
    await mcp.close();
    await seller.close();
  });
  const client = AgentClient.fromMCPClient(mcp, { validation: { requests: 'strict', responses: 'strict' }, ...config });
  return { client, calls, seller };
}

describe('a client that sets no adcpVersion', () => {
  test('speaks the default release to a seller that also lists the prerelease', async t => {
    const { client, calls } = await buyer(t, ['3.3', PRERELEASE]);
    assert.equal(client.getAdcpVersion(), DEFAULT_ADCP_VERSION);
    const result = await client.getMediaBuys({ status_filter: ['active'] });
    assert.equal(result.success, true, result.error);
    assert.equal(calls[0].adcp_version, DEFAULT);
    assert.equal(calls[0].adcp_major_version, 3);
  });

  test('sends a request written in the 3.3 form as it was written', async t => {
    const { client, calls } = await buyer(t, ['3.3']);
    const result = await client.getMediaBuys({ status_filter: 'active' });
    assert.equal(result.success, true, result.error);
    assert.equal(calls[0].status_filter, 'active');
  });

  test('is refused by a seller that lists only the prerelease, which a pinned client reaches', async t => {
    const { client, calls } = await buyer(t, [PRERELEASE]);
    await assert.rejects(client.getMediaBuys({ status_filter: ['active'] }), { code: 'VERSION_UNSUPPORTED' });
    assert.equal(calls.length, 0);

    const pinned = await buyer(t, [PRERELEASE], { adcpVersion: ADCP_VERSION });
    const result = await pinned.client.getMediaBuys({ status_filter: ['active'] });
    assert.equal(result.success, true, result.error);
    assert.equal(pinned.calls[0].adcp_version, PRERELEASE);
  });
});

describe('results from an AdCP 3.3 seller', () => {
  const RESPONSE = {
    status: 'completed',
    adcp_version: '3.3',
    query_summary: { total_matching: 1, returned: 1 },
    pagination: { has_more: false },
    creatives: [
      {
        creative_id: 'c1',
        name: 'Banner',
        status: 'approved',
        format_kind: 'image',
        created_date: '2027-01-01T00:00:00Z',
        updated_date: '2027-01-02T00:00:00Z',
        assets: { image: { asset_type: 'image', url: 'https://cdn.example/a.png', width: 300, height: 250 } },
      },
    ],
  };
  const read = async (t, config) => {
    const { client, seller } = await buyer(t, ['3.3'], config);
    seller.registerTool('list_creatives', { inputSchema: z.object({}).passthrough() }, async () => ({
      content: [],
      structuredContent: RESPONSE,
    }));
    const result = await client.executeTask('list_creatives', { account: { account_id: 'a' } });
    assert.equal(result.success, true, result.error);
    return result.data.creatives[0];
  };

  test('are read in the shapes of the generated types when the client sets no adcpVersion', async t => {
    const creative = await read(t, {});
    assert.equal(creative.created_at, '2027-01-01T00:00:00Z');
    assert.equal(creative.updated_at, '2027-01-02T00:00:00Z');
    assert.equal(Object.hasOwn(creative, 'created_date'), false);
    assert.equal(creative.assets.image[0].url, 'https://cdn.example/a.png');
  });

  test('are read as the seller sent them when the client pins 3.3', async t => {
    assert.deepEqual(await read(t, { adcpVersion: '3.3' }), RESPONSE.creatives[0]);
  });
});

describe('fields AdCP 4.0 requires and the generated types leave optional', () => {
  const products = overrides => ({
    status: 'completed',
    cache_scope: 'public',
    products: [{ ...createTestProduct({ product_id: 'p1' }), ...overrides }],
  });
  const capabilities = overrides => ({
    status: 'completed',
    adcp: { idempotency: { supported: false }, ...overrides },
    supported_protocols: ['media_buy'],
    account: { supported_billing: ['operator'] },
    media_buy: { buying_modes: ['brief'] },
  });
  const missing = (tool, payload, version) => {
    const validate = getValidator(tool, 'sync', version);
    return validate(payload) ? [] : validate.errors.map(error => error.params.missingProperty).filter(Boolean);
  };

  test('validation at 4.0 requires Product.format_options', () => {
    const format_options = [{ format_kind: 'image', params: {} }];
    assert.deepEqual(missing('get_products', products({ format_options }), ADCP_VERSION), []);
    assert.ok(
      missing('get_products', products({ format_options: undefined }), ADCP_VERSION).includes('format_options')
    );
  });

  test('validation at 4.0 requires adcp.supported_versions, and 3.3 does not', () => {
    const supported_versions = [PRERELEASE];
    assert.deepEqual(missing('get_adcp_capabilities', capabilities({ supported_versions }), ADCP_VERSION), []);
    assert.deepEqual(missing('get_adcp_capabilities', capabilities({}), ADCP_VERSION), ['supported_versions']);
    assert.deepEqual(missing('get_adcp_capabilities', capabilities({ major_versions: [3] }), DEFAULT_ADCP_VERSION), []);
  });
});
