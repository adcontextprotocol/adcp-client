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

describe('a warning about values that no schema has checked', () => {
  /** What a client pinned to `pin` logs about its requests while it sends each of `requests`. */
  async function warnings(t, pin, requests) {
    const { client, sent } = await buyer(t, pin ?? '3.3', pin);
    const warn = t.mock.method(console, 'warn', () => {});
    for (const [tool, request] of requests) await client.executeTask(tool, structuredClone(request));
    warn.mock.restore();
    assert.deepEqual(
      sent.map(asWritten),
      requests.map(([, request]) => request),
      'every request is sent as written'
    );
    return warn.mock.calls.map(call => call.arguments.join(' ')).filter(it => /^\[AdCP\] \w+: /.test(it));
  }
  /** The fields a warning names. */
  const named = warning => /AdCP \S+ (?:does|may) not define (.+), so the request/.exec(warning)?.[1].split(', ');

  const scalarMappings = [
    { catalog_field: 'price', value: 'x' },
    { feed_field: 'cost', catalog_field: 'cost', default: 3 },
  ];
  const mapped = mediaBuy({ catalogs: [{ type: 'product', feed_field_mappings: scalarMappings }] });

  for (const pin of ['3.0', '3.1', '3.2', '3.3', undefined]) {
    const forms = { ...OLDER_FORMS, 'create_media_buy: scalar feed mappings': ['create_media_buy', mapped] };
    if (!['3.0', '3.1'].includes(pin)) {
      forms['get_products: demographic targeting as a flag'] = ['get_products', DEMOGRAPHIC_OVERLAY];
    }
    for (const [name, form] of Object.entries(forms)) {
      test(`is not given for ${name}, ${pin ? `pinned to ${pin}` : 'no release named'}`, async t => {
        assert.deepEqual(await warnings(t, pin, [form]), []);
      });
    }
  }

  test('names the fields that release does not define, not their values, each time', async t => {
    const request = { ...mediaBuy({ min_spend_target: 'SECRET-1' }), daily_budget_cap: 'SECRET-2' };
    for (const pin of ['3.0', '3.1']) {
      const found = await warnings(t, pin, [
        ['create_media_buy', request],
        ['create_media_buy', request],
      ]);
      assert.equal(found.length, 2, found.join('\n'));
      for (const warning of found) {
        assert.ok(warning.startsWith(`[AdCP] create_media_buy: AdCP ${pin} does not define `), warning);
        assert.deepEqual(named(warning).sort(), ['/daily_budget_cap', '/packages/0/min_spend_target']);
        assert.doesNotMatch(warning, /SECRET/);
      }
    }
  });

  test('covers nested fields', async t => {
    const brand = { domain: 'acme.example', brand_kit_override: { fonts: { primary: 7 } } };
    const request = { buying_mode: 'brief', brief: 'shoes', brand };
    const found = await warnings(t, '3.3', [['get_products', request]]);
    assert.deepEqual(found.map(named), [['/brand/brand_kit_override/fonts/primary']]);
  });

  test('leaves out the older forms in the same request', async t => {
    const status = { account, status_filter: 'active', predecessor_media_buy_id: 7 };
    const mapping = { ...mapped, daily_budget_cap: -1 };
    assert.deepEqual((await warnings(t, '3.2', [['get_media_buys', status]])).map(named), [
      ['/predecessor_media_buy_id'],
    ]);
    assert.deepEqual((await warnings(t, '3.1', [['create_media_buy', mapping]])).map(named), [['/daily_budget_cap']]);
  });

  // An optimization goal is one of several variants. The generated schema says
  // what each of them objects to, not which one the caller meant.
  test('comes once for each task and set of fields when a union hides the cause', async t => {
    const goal = { kind: 'metric', metric: 'clicks', standard: 'SECRET', priority: 1 };
    const request = mediaBuy({ optimization_goals: [goal] });
    const twoGoals = mediaBuy({ optimization_goals: [goal, { ...goal, priority: 2 }] });
    const found = await warnings(t, '3.1', [
      ['create_media_buy', request],
      ['create_media_buy', twoGoals],
      ['create_media_buy', { ...request, daily_budget_cap: -1 }],
    ]);
    const standard = '/packages/0/optimization_goals/0/standard';
    assert.match(found[0], /AdCP 3\.1 may not define/);
    assert.deepEqual(
      found.map(it => named(it).sort()),
      [[standard], ['/daily_budget_cap', standard]]
    );
    assert.doesNotMatch(found.join(), /SECRET/);
    // Another client starts afresh.
    assert.equal((await warnings(t, '3.1', [['create_media_buy', request]])).length, 1);
  });

  test('is not given for a refused request', async t => {
    const { client, sent } = await buyer(t, '3.3', '3.3');
    const warn = t.mock.method(console, 'warn', () => {});
    await assert.rejects(client.getMediaBuys({ account, status_filter: 'sleeping' }));
    assert.equal(sent.length, 0);
    assert.deepEqual(
      warn.mock.calls.map(call => call.arguments.join(' ')).filter(it => /get_media_buys/.test(it)),
      []
    );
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
