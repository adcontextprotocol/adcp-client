/**
 * Which release's rules a client applies to its own requests. The SDK's
 * generated types describe the newest release, but a client pinned to an older
 * one writes that release's requests: what it allows is sent as written, and
 * what it forbids is refused before anything is sent.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { z } = require('zod');

const { ADCP_VERSION, AgentClient } = require('../../dist/lib/index.js');
const { CreateMediaBuyRequestSchema } = require('../../dist/lib/types/schemas.generated.js');
const { toReleasePrecisionVersion } = require('../../dist/lib/version.js');
const { validateRequest } = require('../../dist/lib/validation/schema-validator.js');

const PRERELEASE = toReleasePrecisionVersion(ADCP_VERSION);
const TOOLS = ['get_products', 'get_media_buys', 'get_media_buy_delivery', 'list_creatives', 'create_media_buy'];
const METHODS = {
  get_products: 'getProducts',
  get_media_buys: 'getMediaBuys',
  get_media_buy_delivery: 'getMediaBuyDelivery',
  list_creatives: 'listCreatives',
};

/** A client pinned to `pin` (undefined: no release named), and a seller of `release` that records what it is sent. */
async function buyer(t, release, pin, requests) {
  const sent = [];
  const seller = new McpServer({ name: 'seller', version: '1.0.0' });
  const inputSchema = z.object({}).passthrough();
  seller.registerTool('get_adcp_capabilities', { inputSchema }, async () => ({
    content: [],
    structuredContent: {
      status: 'completed',
      ...(release !== '3.0' && { adcp_version: release }),
      adcp: {
        ...(release.startsWith('3') && { major_versions: [3] }),
        ...(release !== '3.0' && { supported_versions: [release] }),
        idempotency: { supported: true, replay_ttl_seconds: 86400 },
      },
      supported_protocols: ['media_buy', 'creative'],
      account: { supported_billing: ['operator'] },
      media_buy: { buying_modes: ['brief', 'wholesale', 'refine'] },
    },
  }));
  for (const tool of TOOLS) {
    seller.registerTool(tool, { inputSchema }, async args => {
      sent.push(args);
      return { content: [], structuredContent: { status: 'completed' } };
    });
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'buyer', version: '1.0.0' });
  await seller.connect(b);
  await mcp.connect(a);
  t.after(async () => {
    await mcp.close();
    await seller.close();
  });
  const client = AgentClient.fromMCPClient(mcp, {
    ...(pin && { adcpVersion: pin }),
    validation: { ...(requests && { requests }), responses: 'off' },
    validateFeatures: false,
  });
  return { client, sent };
}

/** A sent request without what the client adds to every request. */
function asWritten({ adcp_version: _version, adcp_major_version: _major, ...request }) {
  return request;
}

const account = { account_id: 'a' };
/** Requests that some 3.x release allows and the newest release's types do not. */
const OLDER_FORMS = {
  'get_media_buys: one status': ['get_media_buys', { account, status_filter: 'active' }],
  'get_media_buy_delivery: one status': ['get_media_buy_delivery', { account, status_filter: 'active' }],
  'list_creatives: sort by created_date': [
    'list_creatives',
    { account, sort: { field: 'created_date', direction: 'desc' } },
  ],
  'list_creatives: the updated_date field': ['list_creatives', { account, fields: ['creative_id', 'updated_date'] }],
};
/** A valid media buy, with extra fields on its one package. */
const mediaBuy = extra => ({
  account,
  idempotency_key: 'k'.repeat(16),
  brand: { domain: 'acme.example' },
  start_time: 'asap',
  end_time: '2030-01-01T00:00:00Z',
  packages: [{ product_id: 'p', pricing_option_id: 'o', budget: 100, ...extra }],
});
const DEMOGRAPHIC_OVERLAY = {
  buying_mode: 'brief',
  brief: 'shoes',
  required_overlay_support: { demographics: true },
};

describe('a request the release of the client allows', () => {
  for (const pin of ['3.0', '3.1', '3.2', '3.3', undefined]) {
    const release = pin ?? '3.3';
    const forms = { ...OLDER_FORMS };
    if (['3.2', '3.3'].includes(release)) {
      forms['get_products: demographic targeting as a flag'] = ['get_products', DEMOGRAPHIC_OVERLAY];
    }
    for (const [name, [tool, request]] of Object.entries(forms)) {
      for (const requests of [undefined, 'strict']) {
        test(`${name}, ${pin ? `pinned to ${pin}` : 'no release named'}, ${requests ?? 'default'} validation`, async t => {
          assert.equal(validateRequest(tool, request, release).valid, true, 'the published schema allows it');
          const typed = await buyer(t, release, pin, requests);
          await typed.client[METHODS[tool]](structuredClone(request));
          const untyped = await buyer(t, release, pin, requests);
          await untyped.client.executeTask(tool, structuredClone(request));
          assert.deepEqual(typed.sent.map(asWritten), [request]);
          assert.deepEqual(untyped.sent.map(asWritten), [request]);
        });
      }
    }
  }

  test('catalog feed mapping values of any JSON type', async t => {
    for (const [pin, release] of [
      ['3.3', '3.3'],
      [undefined, '3.3'],
      [ADCP_VERSION, PRERELEASE],
    ]) {
      const feed_field_mappings = ['x', 1, true, null, { a: 1 }].map(value => ({ catalog_field: 'price', value }));
      const request = mediaBuy({ catalogs: [{ type: 'product', feed_field_mappings }] });
      assert.deepEqual(validateRequest('create_media_buy', request, release).issues, []);
      const { client, sent } = await buyer(t, release, pin);
      await client.executeTask('create_media_buy', structuredClone(request));
      assert.deepEqual(sent[0]?.packages[0].catalogs, request.packages[0].catalogs, String(pin));
    }
  });
});

describe('a request the release of the client forbids', () => {
  const INVALID = {
    'an unknown status': ['get_media_buys', { account, status_filter: 'sleeping' }, '/status_filter'],
    'an unknown status in a list': ['get_media_buy_delivery', { account, status_filter: ['x'] }, '/status_filter'],
    'an unknown sort field': ['list_creatives', { account, sort: { field: 'color' } }, '/sort/field'],
    'a brand color that is not hex': [
      'get_products',
      {
        buying_mode: 'brief',
        brief: 'shoes',
        brand: { domain: 'acme.example', brand_kit_override: { colors: { primary: 'red' } } },
      },
      '/brand/brand_kit_override/colors/primary',
    ],
  };
  for (const pin of ['3.0', '3.1', '3.2', '3.3', undefined, ADCP_VERSION]) {
    const release = pin === ADCP_VERSION ? PRERELEASE : (pin ?? '3.3');
    for (const [name, [tool, request, field]] of Object.entries(INVALID)) {
      if (name.startsWith('a brand color') && release === '3.0') continue; // 3.0 has no brand_kit_override
      test(`${name}, ${pin ? `pinned to ${pin}` : 'no release named'}`, async t => {
        assert.equal(validateRequest(tool, request, release).valid, false, 'the published schema forbids it');
        const { client, sent } = await buyer(t, release, pin);
        await assert.rejects(client[METHODS[tool]](request), error => {
          assert.equal(error.name, 'RequestValidationError');
          assert.equal(error.dispatched, false);
          // Every error is at the field or inside it. A client that names no release has its request read in the
          // newest shape, where one status is a list; an older release reports both of the forms it allows.
          assert.ok(error.fields.length > 0 && error.fields.every(it => it.startsWith(field)), String(error.fields));
          return true;
        });
        assert.equal(sent.length, 0);
      });
    }
  }

  test('an older form the newest release dropped, pinned to the newest release', async t => {
    for (const [tool, request] of [...Object.values(OLDER_FORMS), ['get_products', DEMOGRAPHIC_OVERLAY]]) {
      const { client, sent } = await buyer(t, PRERELEASE, ADCP_VERSION);
      await assert.rejects(client[METHODS[tool]](request), { name: 'RequestValidationError' });
      assert.equal(sent.length, 0);
    }
  });

  test('is explained by what that release forbids, not by what only a newer one does', async t => {
    const { client } = await buyer(t, '3.3', '3.3');
    await assert.rejects(client.getMediaBuys({ account, status_filter: 'active', media_buy_ids: [7] }), error => {
      assert.deepEqual(error.fields, ['/media_buy_ids/0']);
      assert.match(error.message, /\/media_buy_ids\/0/);
      assert.doesNotMatch(error.message, /status_filter/);
      return true;
    });
  });

  test('gives the reason of that release: an unknown status, not a missing list', async t => {
    const { client } = await buyer(t, '3.3', '3.3');
    await assert.rejects(client.getMediaBuys({ account, status_filter: 'sleeping' }), error => {
      assert.match(error.message, /\/status_filter'.*must be one of: "pending_creatives", .*"active"/);
      assert.doesNotMatch(error.message, /expected array/);
      return true;
    });
  });

  test('names every field that release refuses, also one only a newer release allows', async t => {
    const { client } = await buyer(t, '3.3', '3.3');
    await assert.rejects(client.listCreatives({ account, fields: ['created_at'], sort: { field: 'nope' } }), error => {
      assert.deepEqual([...error.fields].sort(), ['/fields/0', '/sort/field']);
      assert.deepEqual(error.details.issues.map(it => it.pointer).sort(), ['/fields/0', '/sort/field']);
      return true;
    });
  });

  // The generated schema refuses only the scalar mapping value, which AdCP
  // allows, and misses the bad product code, which AdCP forbids.
  for (const pin of [undefined, ADCP_VERSION]) {
    test(`is explained by the published schema when the generated one objects elsewhere, ${pin ?? 'no release named'}`, async t => {
      const feed_field_mappings = [{ catalog_field: 'price', value: 'x' }];
      const request = mediaBuy({ catalogs: [{ type: 'product', gtins: ['x'], feed_field_mappings }] });
      const generated = CreateMediaBuyRequestSchema.safeParse(request);
      assert.deepEqual(
        generated.error.issues.map(it => it.path.join('.')),
        ['packages.0.catalogs.0.feed_field_mappings.0.value']
      );
      const { client, sent } = await buyer(t, pin ? PRERELEASE : '3.3', pin);
      await assert.rejects(client.executeTask('create_media_buy', request), error => {
        assert.equal(error.name, 'RequestValidationError');
        assert.match(error.message, /\/packages\/0\/catalogs\/0\/gtins\/0/);
        assert.ok(!error.fields.some(it => it.includes('feed_field_mappings')), String(error.fields));
        return true;
      });
      assert.equal(sent.length, 0);
    });
  }
});

describe('a request only the release of the client allows is sent with a warning', () => {
  /** The warnings about a request while `run` runs. */
  async function warnings(t, run) {
    const warn = t.mock.method(console, 'warn', () => {});
    await run();
    return warn.mock.calls.map(call => call.arguments.join(' ')).filter(it => it.includes('is not refused'));
  }

  test('names the fields and not their values', async t => {
    const request = { ...mediaBuy({ min_spend_target: 'SECRET-1' }), daily_budget_cap: 'SECRET-2' };
    for (const pin of ['3.0', '3.1']) {
      const { client, sent } = await buyer(t, pin, pin);
      const found = await warnings(t, () => client.executeTask('create_media_buy', structuredClone(request)));
      assert.equal(sent.length, 1, pin);
      assert.equal(sent[0].daily_budget_cap, 'SECRET-2');
      assert.equal(found.length, 1, found.join('\n'));
      assert.match(
        found[0],
        new RegExp(`create_media_buy: the published AdCP ${pin.replace('.', '\\.')}[^,]* accepts`)
      );
      assert.match(found[0], /refuses (?=.*\/daily_budget_cap)(?=.*\/packages\/0\/min_spend_target)/);
      assert.doesNotMatch(found[0], /SECRET/);
    }
  });

  test('not when both releases accept the request, or when it is refused', async t => {
    const { client, sent } = await buyer(t, '3.3', '3.3');
    const found = await warnings(t, async () => {
      await client.getMediaBuys({ account, status_filter: ['active'] });
      await assert.rejects(client.getMediaBuys({ account, status_filter: 'sleeping' }));
    });
    assert.equal(sent.length, 1);
    assert.deepEqual(found, []);
  });
});

/**
 * A bundled app may ship without the schema files, and some runtimes forbid the
 * code generation that compiling a schema needs. Each case runs in a process of
 * its own.
 */
describe('without a usable schema of its release, a client goes by the generated ones', () => {
  const FIXTURE = path.join(__dirname, '../fixtures/refused-request-without-schemas.js');
  for (const [name, flags, mode] of [
    ['the schema files are missing', [], 'missing'],
    ['schemas cannot be compiled', ['--disallow-code-generation-from-strings'], 'no-eval'],
  ]) {
    test(name, () => {
      const run = spawnSync(process.execPath, [...flags, FIXTURE, mode], { encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      const results = JSON.parse(run.stdout.trim().split('\n').at(-1));
      assert.equal(results.length, 4);
      for (const { pin, requests, unusable, error, sent } of results) {
        const label = `${pin}, ${requests}`;
        assert.ok(unusable, `${label}: the schema can still be used, so this proves nothing`);
        assert.equal(error?.name, 'RequestValidationError', `${label}: ${JSON.stringify(error)}`);
        assert.deepEqual(error.fields, ['/status_filter/0'], label);
        assert.equal(sent, 0, label);
      }
    });
  }
});
