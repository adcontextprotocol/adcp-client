/**
 * Projection between AdCP 4.x and 3.x.
 *
 * SDK 17 translated only within a major: `translationSteps('4.0.0-beta.0',
 * '3.1')` was empty, so a seller serving 4.0 answered a 3.1 buyer with fields
 * 3.1 does not define (`overlay_support` in the adcp repo's
 * targeting_aware_discovery storyboard). SDK 18 steps across the major
 * (4.0 → 3.3 → 3.2 → 3.1), negotiates an older-major release for a 4.x
 * client, and applies registered field renames on each step.
 *
 * The 4.x roots are the SDK's 3.3.0 schema source relabelled
 * (test/helpers/synthetic-preview-root.js), with a fixture-only field or
 * rename where a test needs a 4.x schema difference. They are loader
 * fixtures, not published bundles, and the renames are not spec renames.
 */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { registerSyntheticPreviewRoot } = require('../helpers/synthetic-preview-root.js');
const { SingleAgentClient, ProtocolClient } = require('../../dist/lib/index.js');
const {
  convertRequest,
  convertResponse,
  negotiateAdcpRelease,
  isNegotiationFailure,
  projectResponseForRelease,
  projectToolPayload,
  registerReleaseRenameMap,
  translationSteps,
  unregisterReleaseRenameMap,
  upgradeRequest,
} = require('../../dist/lib/adapters/version/index.js');
const { createAdcpServer } = require('../../dist/lib/server/create-adcp-server');

const PIN_4X = '4.0.0-beta.0';
const WIRE_4X = '4.0-beta.0';
const RENAMED_4X = '4.0.0-beta.1';

/** A field only the synthetic 4.x release defines, on each delivered media buy. */
const FIXTURE_FIELD = 'fixture_only_4x_field';

const addFixtureField = (_root, editSchema) =>
  editSchema('media-buy/get-media-buy-delivery-response.json', schema => {
    schema.properties.media_buy_deliveries.items.properties[FIXTURE_FIELD] = { type: 'string' };
  });

/** The synthetic 4.x release calls 3.2's `pacing_index` `fixture_pace_ratio`. */
const renamePacingIndex = (_root, editSchema) =>
  editSchema('media-buy/get-media-buy-delivery-response.json', schema => {
    const properties = schema.properties.media_buy_deliveries.items.properties;
    properties.fixture_pace_ratio = properties.pacing_index;
    delete properties.pacing_index;
  });

const PACING_RENAME = {
  newer: '4.0',
  older: '3.3',
  renames: [
    {
      tool: 'get_media_buy_delivery',
      direction: 'response',
      newer: 'media_buy_deliveries[].fixture_pace_ratio',
      older: 'media_buy_deliveries[].pacing_index',
    },
  ],
};

function delivery(extra = {}) {
  return {
    reporting_period: { start: '2027-01-01T00:00:00Z', end: '2027-01-02T00:00:00Z' },
    currency: 'USD',
    media_buy_deliveries: [
      {
        media_buy_id: 'mb_1',
        status: 'active',
        currency: 'USD',
        totals: { impressions: 1000, spend: 12.5 },
        by_package: [],
        ...extra,
      },
    ],
  };
}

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

const cleanups = [];
before(() => {
  cleanups.push(registerSyntheticPreviewRoot(PIN_4X, { mutate: addFixtureField }));
  cleanups.push(registerSyntheticPreviewRoot(RENAMED_4X, { mutate: renamePacingIndex }));
});
after(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
});

describe('translationSteps across majors', () => {
  test('a 4.x release steps down through the final 3.x minor', () => {
    assert.deepEqual(translationSteps(PIN_4X, '3.1'), [
      { upper: PIN_4X, lower: '3.3', key: '3.3' },
      { upper: '3.3', lower: '3.2', key: '3.2' },
      { upper: '3.2', lower: '3.1', key: '3.1' },
    ]);
    assert.deepEqual(translationSteps('4.0', '3.3.4'), [{ upper: '4.0', lower: '3.3.4', key: '3.3' }]);
    assert.deepEqual(translationSteps('4.2', '3.3'), [
      { upper: '4.2', lower: '4.1', key: '4.1' },
      { upper: '4.1', lower: '4.0', key: '4.0' },
      { upper: '4.0', lower: '3.3', key: '3.3' },
    ]);
  });

  test('nothing steps up, and the same line is a no-op', () => {
    assert.deepEqual(translationSteps('3.3', PIN_4X), []);
    assert.deepEqual(translationSteps(PIN_4X, WIRE_4X), []);
    assert.deepEqual(translationSteps('4.0', '4.0.0-beta.3'), []);
  });

  test('a major with no recorded final minor steps directly, under a key no adapter uses', () => {
    assert.deepEqual(translationSteps('5.0', '3.1'), [{ upper: '5.0', lower: '3.1', key: '5.0>3.1' }]);
  });

  test('within AdCP 3 the chain is unchanged', () => {
    assert.deepEqual(translationSteps('3.2.5', '3.0'), [
      { upper: '3.2.5', lower: '3.1', key: '3.1' },
      { upper: '3.1', lower: '3.0', key: '3.0' },
    ]);
  });
});

describe('schema projection from a 4.x release', () => {
  test('a 3.1 response loses what 3.1 does not define; 3.3 keeps what it does', () => {
    const response = delivery({ pacing_index: 1.02, [FIXTURE_FIELD]: 'kept on 4.x' });
    const to31 = projectResponseForRelease('get_media_buy_delivery', response, '3.1', PIN_4X);
    assert.equal(to31.media_buy_deliveries[0].pacing_index, undefined, 'pacing_index is 3.2+');
    assert.equal(to31.media_buy_deliveries[0][FIXTURE_FIELD], undefined);
    assert.equal(to31.media_buy_deliveries[0].totals.impressions, 1000);

    const to33 = projectResponseForRelease('get_media_buy_delivery', response, '3.3', PIN_4X);
    assert.equal(to33.media_buy_deliveries[0].pacing_index, 1.02);
    assert.equal(to33.media_buy_deliveries[0][FIXTURE_FIELD], undefined);

    const same = projectResponseForRelease('get_media_buy_delivery', response, WIRE_4X, PIN_4X);
    assert.equal(same.media_buy_deliveries[0][FIXTURE_FIELD], 'kept on 4.x');
  });

  test('3.2+ product fields such as overlay_support do not reach a 3.1 buyer', () => {
    const response = {
      products: [{ product_id: 'p1', name: 'Display', overlay_support: { geo_countries: { supported: true } } }],
    };
    const { value, dropped } = projectToolPayload('get_products', 'sync', response, PIN_4X, '3.1');
    assert.equal(value.products[0].overlay_support, undefined);
    assert.ok(dropped.some(drop => drop.path === 'products[0].overlay_support'));
    // The same payload is unchanged between the 4.x fixture and 3.3, which defines the field.
    assert.equal(projectToolPayload('get_products', 'sync', response, PIN_4X, '3.3').dropped.length, 0);
  });

  test('projectResponseForRelease refuses a served line above the source', () => {
    assert.throws(
      () => projectResponseForRelease('get_media_buy_delivery', delivery(), WIRE_4X, '3.3.0'),
      /served line on or below the source/
    );
  });
});

describe('negotiation for a 4.x client', () => {
  test('a seller listing only 3.x releases negotiates the highest 3.x line', () => {
    assert.deepEqual(negotiateAdcpRelease(PIN_4X, caps(['3.1', '3.2', '3.3'])), {
      version: '3.3',
      source: 'supported_versions',
      downgraded: true,
    });
    assert.deepEqual(negotiateAdcpRelease('4.0.0', caps(['3.1', '3.2'])), {
      version: '3.2',
      source: 'supported_versions',
      downgraded: true,
    });
  });

  test('a seller that lists the exact 4.x preview keeps the client pin', () => {
    assert.deepEqual(negotiateAdcpRelease(PIN_4X, caps(['3.3', WIRE_4X])), {
      version: PIN_4X,
      source: 'same_release',
      downgraded: false,
    });
  });

  test('another 4.x preview is not a match, and older-major previews are never selected', () => {
    const result = negotiateAdcpRelease(PIN_4X, caps(['4.0-beta.1', '3.3-rc.3']));
    assert.equal(isNegotiationFailure(result), true);
  });

  test('a served 3.x echo without supported_versions is a downgrade target', () => {
    assert.deepEqual(negotiateAdcpRelease('4.0.0', caps(undefined, { servedVersion: '3.3' })), {
      version: '3.3',
      source: 'served_version',
      downgraded: true,
    });
    assert.deepEqual(negotiateAdcpRelease('4.0.0', caps(undefined)), {
      version: '3.0',
      source: 'legacy_v3',
      downgraded: true,
    });
  });

  test('a 3.3 client and a seller that lists only 4.x releases have no common release', () => {
    const result = negotiateAdcpRelease('3.3.0', caps([WIRE_4X, '4.0']));
    assert.equal(isNegotiationFailure(result), true);
  });
});

describe('creative format wire mode for a 4.x client', () => {
  const { resolveCreativeFormatWireMode } = require('../../dist/lib/v2/projection/index.js');

  test('a 3.x seller is served at its own highest line, not refused', () => {
    assert.equal(resolveCreativeFormatWireMode(caps(['3.0']), PIN_4X), 'legacy');
    assert.equal(resolveCreativeFormatWireMode(caps(['3.2', '3.3']), PIN_4X), 'canonical');
  });

  test('a seller that lists only newer releases is still refused', () => {
    assert.throws(
      () => resolveCreativeFormatWireMode(caps(['4.1', '5.0']), PIN_4X),
      /No mutually supported AdCP release/
    );
  });
});

describe('SingleAgentClient pinned to a 4.x preview against a 3.3 seller', () => {
  test('sends the 3.3 release with major 3 and reads the response in its own shape', async t => {
    const calls = [];
    t.mock.method(ProtocolClient, 'callTool', async (_agent, taskName, params, options) => {
      calls.push({ taskName, params, options });
      return { structuredContent: { adcp_version: '3.3', ...delivery({ pacing_index: 0.98 }) } };
    });
    const client = new SingleAgentClient(
      { id: 'seller-33', name: '3.3 seller', agent_uri: 'https://seller.example/mcp', protocol: 'mcp' },
      { adcpVersion: PIN_4X, validateFeatures: false, validation: { requests: 'off', responses: 'off' } }
    );
    client.ensureEndpointDiscovered = async () => client.agent;
    client.getCapabilities = async () => caps(['3.2', '3.3']);

    const result = await client.executeTask('get_media_buy_delivery', {
      media_buy_ids: ['mb_1'],
      [FIXTURE_FIELD]: 'request-side field 3.3 lacks',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.wireAdcpVersion, '3.3');
    assert.equal(result.success, true, result.error);
    assert.equal(result.metadata.negotiatedAdcpVersion, '3.3');
    assert.equal(result.data.media_buy_deliveries[0].pacing_index, 0.98);
  });
});

describe('createAdcpServer pinned to a 4.x preview', () => {
  let previousEnv;
  before(() => {
    previousEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
  });
  after(() => {
    if (previousEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
  });

  function server(adcpVersion, handlerResponse, seen = []) {
    return createAdcpServer({
      name: '4.x seller',
      version: '1.0.0',
      adcpVersion,
      capabilities: { supported_versions: ['3.1', '3.2', '3.3', toWire(adcpVersion)] },
      validation: { requests: 'strict', responses: 'strict' },
      mediaBuy: {
        getMediaBuyDelivery: async (params, ctx) => {
          seen.push({ params, servedAdcpVersion: ctx.servedAdcpVersion });
          return structuredClone(handlerResponse);
        },
      },
    });
  }

  function toWire(version) {
    return version.replace(/^(\d+\.\d+)\.\d+/, '$1');
  }

  const call = (instance, args) =>
    instance.dispatchTestRequest({ method: 'tools/call', params: { name: 'get_media_buy_delivery', arguments: args } });

  for (const [release, keepsPacing] of [
    ['3.1', false],
    ['3.2', true],
    ['3.3', true],
  ]) {
    test(`a ${release} buyer gets a ${release}-shaped response`, async () => {
      const seen = [];
      const instance = server(PIN_4X, delivery({ pacing_index: 1.02, [FIXTURE_FIELD]: '4.x only' }), seen);
      const response = await call(instance, { adcp_version: release, adcp_major_version: 3, media_buy_ids: ['mb_1'] });
      assert.notEqual(response.isError, true, JSON.stringify(response.structuredContent));
      const body = response.structuredContent;
      assert.equal(body.adcp_version, release);
      const buy = body.media_buy_deliveries[0];
      assert.equal(buy[FIXTURE_FIELD], undefined, 'the 4.x-only field never reaches a 3.x buyer');
      assert.equal(buy.pacing_index, keepsPacing ? 1.02 : undefined);
      assert.equal(seen[0].servedAdcpVersion, release);
    });
  }

  test('a 4.x buyer gets the handler response unchanged', async () => {
    const instance = server(PIN_4X, delivery({ pacing_index: 1.02, [FIXTURE_FIELD]: '4.x only' }));
    const response = await call(instance, { adcp_version: WIRE_4X, adcp_major_version: 4, media_buy_ids: ['mb_1'] });
    assert.notEqual(response.isError, true, JSON.stringify(response.structuredContent));
    assert.equal(response.structuredContent.media_buy_deliveries[0][FIXTURE_FIELD], '4.x only');
  });

  test('a major that disagrees with the release stays VERSION_UNSUPPORTED', async () => {
    const instance = server(PIN_4X, delivery());
    const response = await call(instance, { adcp_version: '3.3', adcp_major_version: 4, media_buy_ids: ['mb_1'] });
    assert.equal(response.isError, true);
    assert.equal(response.structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED');
  });

  test('a registered rename reaches a 3.3 buyer under its 3.x name', async () => {
    registerReleaseRenameMap(PACING_RENAME);
    try {
      const handler = delivery({ fixture_pace_ratio: 0.9 });
      const to33 = await call(server(RENAMED_4X, handler), {
        adcp_version: '3.3',
        adcp_major_version: 3,
        media_buy_ids: ['mb_1'],
      });
      assert.notEqual(to33.isError, true, JSON.stringify(to33.structuredContent));
      assert.equal(to33.structuredContent.media_buy_deliveries[0].pacing_index, 0.9);
      assert.equal(to33.structuredContent.media_buy_deliveries[0].fixture_pace_ratio, undefined);

      const to31 = await call(server(RENAMED_4X, handler), {
        adcp_version: '3.1',
        adcp_major_version: 3,
        media_buy_ids: ['mb_1'],
      });
      assert.notEqual(to31.isError, true, JSON.stringify(to31.structuredContent));
      const buy31 = to31.structuredContent.media_buy_deliveries[0];
      assert.equal(buy31.pacing_index, undefined, 'renamed to pacing_index on 3.3, then removed for 3.1');
      assert.equal(buy31.fixture_pace_ratio, undefined);
    } finally {
      unregisterReleaseRenameMap('4.0', '3.3');
    }
  });
});

describe('rename hook', () => {
  after(() => unregisterReleaseRenameMap('4.0', '3.3'));

  test('no renames are registered by default, so conversion is projection only', () => {
    const response = delivery({ fixture_pace_ratio: 0.9 });
    const { data, drifts } = convertResponse('get_media_buy_delivery', response, {
      fromVersion: '3.3',
      toVersion: RENAMED_4X,
    });
    assert.equal(data, response);
    assert.deepEqual(drifts, []);
  });

  test('renames move down and back up, and are reported', () => {
    registerReleaseRenameMap(PACING_RENAME);
    const down = require('../../dist/lib/adapters/version/index.js').downgradeResponse(
      'get_media_buy_delivery',
      delivery({ fixture_pace_ratio: 0.9 }),
      { fromVersion: RENAMED_4X, toVersion: '3.3' }
    );
    assert.equal(down.data.media_buy_deliveries[0].pacing_index, 0.9);
    const renamed = down.drifts.find(drift => drift.type === 'version_fields_renamed');
    assert.deepEqual(renamed.movedFields, [
      { from: 'media_buy_deliveries[].fixture_pace_ratio', to: 'media_buy_deliveries[].pacing_index' },
    ]);

    const up = convertResponse('get_media_buy_delivery', delivery({ pacing_index: 0.7 }), {
      fromVersion: '3.3',
      toVersion: RENAMED_4X,
    });
    assert.equal(up.data.media_buy_deliveries[0].fixture_pace_ratio, 0.7);
    assert.equal(up.data.media_buy_deliveries[0].pacing_index, undefined);
  });

  test('a request rename runs before the projection and is undone on upgrade', () => {
    registerReleaseRenameMap({
      newer: '4.0',
      older: '3.3',
      renames: [{ tool: 'get_media_buy_delivery', direction: 'request', newer: 'fixture_ids', older: 'media_buy_ids' }],
    });
    const down = convertRequest(
      'get_media_buy_delivery',
      { fixture_ids: ['mb_1'] },
      {
        fromVersion: PIN_4X,
        toVersion: '3.3',
      }
    );
    assert.deepEqual(down.params, { media_buy_ids: ['mb_1'] });
    const up = upgradeRequest(
      'get_media_buy_delivery',
      { media_buy_ids: ['mb_1'] },
      {
        fromVersion: '3.3',
        toVersion: PIN_4X,
      }
    );
    assert.deepEqual(up.params, { fixture_ids: ['mb_1'] });
  });

  test('a payload that already carries the target name is not overwritten', () => {
    registerReleaseRenameMap(PACING_RENAME);
    const down = require('../../dist/lib/adapters/version/index.js').downgradeResponse(
      'get_media_buy_delivery',
      delivery({ fixture_pace_ratio: 0.9, pacing_index: 0.5 }),
      { fromVersion: RENAMED_4X, toVersion: '3.3' }
    );
    assert.equal(down.data.media_buy_deliveries[0].pacing_index, 0.5);
  });

  test('malformed maps are refused when registered', () => {
    const base = { tool: 'get_products', direction: 'response' };
    for (const [map, pattern] of [
      [{ newer: '4.0.0', older: '3.3', renames: [] }, /MAJOR\.MINOR line/],
      [{ newer: '4.0', older: '3.3', renames: [{ ...base, newer: 'a[].b', older: 'c' }] }, /array nesting/],
      [{ newer: '4.0', older: '3.3', renames: [{ ...base, newer: 'a.b', older: 'a.b' }] }, /does not change/],
      [{ newer: '4.0', older: '3.3', renames: [{ ...base, newer: 'a..b', older: 'c' }] }, /dot path/],
      [{ newer: '4.0', older: '3.3', renames: [{ ...base, direction: 'sync', newer: 'a', older: 'b' }] }, /direction/],
    ]) {
      assert.throws(() => registerReleaseRenameMap(map), pattern);
    }
  });
});
