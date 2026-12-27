/**
 * AdCP 4.0 listing rename bridge (adcontextprotocol/adcp#9543).
 *
 * The SDK stays pinned to AdCP 3.3 and bridges the 4.0 renames by hand:
 * `wholesale` -> `listed`, `wholesale_feed_*` -> `listing_*`. Every entry
 * point accepts both names; the wire carries the names of the release the
 * request declares: the 4.0 names from `LISTED_VOCABULARY_SINCE` on, the
 * legacy names before it (4.0.0-beta.1 was signed without the rename). Every
 * 4.x peer, beta.1 included, gets array asset slots and no
 * `adcp_major_version`.
 */

process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const {
  SingleAgentClient,
  VersionUnsupportedError,
  parseCapabilitiesResponse,
  supportsBuyingMode,
  LISTED_BUYING_MODE,
  LISTED_VOCABULARY_SINCE,
  isListedMode,
  renameListingVocabulary,
  toArrayAssetSlots,
} = require('../../dist/lib/index.js');
const { createListingRenameReport } = require('../../dist/lib/adapters/version/listing-renames-4-0');
const {
  LISTING_RENAMES_4_0,
  isAdcp4OrLater,
  listingReleaseRenameMap,
  listingVocabularyForRelease,
  registerReleaseRenameMap,
  unregisterReleaseRenameMap,
  applyReleaseRenames,
} = require('../../dist/lib/adapters/version/index.js');
const protocols = require('../../dist/lib/protocols');
const { prepareProtocolToolCall } = protocols;
const { createAdcpServer } = require('../../dist/lib/server/create-adcp-server');
const { createAdcpServerFromPlatform } = require('../../dist/lib/server/decisioning/runtime/from-platform.js');
const { parseStoryboard } = require('../../dist/lib/testing/storyboard/loader');
const { projectCreativeForDelivery } = require('../../dist/lib/v2/projection/index.js');
const { parseWholesaleFeedWebhookNotification } = require('../../dist/lib/wholesale-feed-sync/webhook-notification');
const { registerSyntheticPreviewRoot } = require('../helpers/synthetic-preview-root.js');

/** Rewrite a synthetic schema root to the 4.0 listing names, as adcontextprotocol/adcp#9543 does. */
function useListingNames(root) {
  for (const relative of fs.readdirSync(root, { recursive: true })) {
    if (!relative.endsWith('.json')) continue;
    const filename = path.join(root, relative);
    const text = fs.readFileSync(filename, 'utf8');
    const next = text
      .replaceAll('wholesale_feed', 'listing')
      .replaceAll('wholesale_resync', 'listing_resync')
      .replaceAll('"wholesale"', '"listed"');
    if (next !== text) fs.writeFileSync(filename, next);
  }
}

const AGENT = { id: 'seller', name: 'Seller', agent_uri: 'https://seller.example/mcp', protocol: 'mcp' };

describe('listing vocabulary table and walker', () => {
  test('the new word lives in one constant', () => {
    assert.equal(LISTED_BUYING_MODE, 'listed');
    assert.ok(isListedMode('listed'));
    assert.ok(isListedMode('wholesale'));
    assert.ok(!isListedMode('brief'));
  });

  test('renames fields and values both ways, leaving context and ext alone', () => {
    const legacy = {
      buying_mode: 'wholesale',
      if_wholesale_feed_version: 'v1',
      wholesale_feed_webhooks: { supported: true, event_types: ['product.created', 'wholesale_feed.bulk_change'] },
      media_buy: { buying_modes: ['brief', 'wholesale'] },
      incomplete: [{ scope: 'wholesale_feed' }],
      event: { payload: { recommendation: 'wholesale_resync' } },
      context: { buying_mode: 'wholesale', wholesale_feed_version: 'opaque' },
      ext: { vendor: { wholesale_feed_version: 'x' } },
    };
    const listed = renameListingVocabulary(legacy, 'listed');
    assert.deepEqual(listed, {
      buying_mode: 'listed',
      if_listing_version: 'v1',
      listing_webhooks: { supported: true, event_types: ['product.created', 'listing.bulk_change'] },
      media_buy: { buying_modes: ['brief', 'listed'] },
      incomplete: [{ scope: 'listing' }],
      event: { payload: { recommendation: 'listing_resync' } },
      context: legacy.context,
      ext: legacy.ext,
    });
    assert.deepEqual(renameListingVocabulary(listed, 'legacy'), legacy);
    assert.equal(renameListingVocabulary(legacy, 'legacy'), legacy, 'no change returns the same reference');
    assert.equal(legacy.buying_mode, 'wholesale', 'input is not mutated');
  });

  test('values are renamed only on the fields that carry them', () => {
    const payload = { name: 'wholesale', scope: 'products', outcome: 'listed', buying_mode: 'brief' };
    assert.equal(renameListingVocabulary(payload, 'listed'), payload);
    assert.equal(renameListingVocabulary(payload, 'legacy'), payload);
  });

  test('a circular payload is walked without recursing forever', () => {
    const payload = { buying_mode: 'wholesale' };
    payload.self = payload;
    const listed = renameListingVocabulary(payload, 'listed');
    assert.equal(listed.buying_mode, 'listed');
    assert.equal(listed.self, payload);
    assert.equal(toArrayAssetSlots(payload), payload);
  });

  test('getters are carried over, never invoked', () => {
    const payload = { buying_mode: 'wholesale' };
    Object.defineProperty(payload, 'trap', {
      enumerable: true,
      get() {
        throw new Error('getter must not run');
      },
    });
    const listed = renameListingVocabulary(payload, 'listed');
    assert.equal(listed.buying_mode, 'listed');
    assert.equal(typeof Object.getOwnPropertyDescriptor(listed, 'trap').get, 'function');
    const items = ['wholesale'];
    Object.defineProperty(items, '1', {
      enumerable: true,
      get() {
        throw new Error('getter must not run');
      },
    });
    assert.equal(renameListingVocabulary({ buying_modes: items }, 'listed').buying_modes, items);
  });

  test('when both names are present the target name wins', () => {
    assert.deepEqual(renameListingVocabulary({ listing_version: 'new', wholesale_feed_version: 'old' }, 'legacy'), {
      wholesale_feed_version: 'old',
    });
  });

  test('the release decides the vocabulary; unknown releases get 3.x names', () => {
    assert.equal(LISTED_VOCABULARY_SINCE, '4.0.0-beta.2');
    for (const release of [
      undefined,
      'garbage',
      '3.3',
      '3.3.7',
      '4.0-alpha.9',
      '4.0-beta.0',
      '4.0.0-beta.1',
      '4.0-beta.1',
    ]) {
      assert.equal(listingVocabularyForRelease(release), 'legacy', String(release));
    }
    // `4.0` is the GA release; `beta.10` sorts after `beta.2`, not before it.
    for (const release of [
      '4.0.0-beta.2',
      '4.0-beta.2',
      '4.0-beta.10',
      '4.0-rc.1',
      '4.0',
      '4.0.0',
      '4.1-beta.1',
      '5.0',
    ]) {
      assert.equal(listingVocabularyForRelease(release), 'listed', release);
    }
  });

  test('schemas the SDK has for a release decide over its version', () => {
    for (const [mutate, expected] of [
      [undefined, 'legacy'],
      [useListingNames, 'listed'],
    ]) {
      for (const pin of ['4.0.0-beta.1', '4.0.0-beta.2']) {
        const cleanup = registerSyntheticPreviewRoot(pin, { mutate });
        try {
          assert.equal(listingVocabularyForRelease(pin), expected, pin);
          assert.equal(listingVocabularyForRelease(pin.replace('.0-', '-')), expected, `${pin} on the wire`);
        } finally {
          cleanup();
        }
      }
    }
    // Without schemas the version decides again.
    assert.equal(listingVocabularyForRelease('4.0.0-beta.1'), 'legacy');
    assert.equal(listingVocabularyForRelease('4.0.0-beta.2'), 'listed');
  });

  test('an unregistered schema root the caller names decides, over a registered one', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adcp-listing-root-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'signals'));
    fs.writeFileSync(
      path.join(root, 'signals/get-signals-response.json'),
      JSON.stringify({ oneOf: [{ properties: { listing_version: { type: 'string' } } }] })
    );
    const schemaRoot = root;
    assert.equal(listingVocabularyForRelease('4.0-beta.1', { schemaRoot }), 'listed');
    assert.equal(listingVocabularyForRelease('4.0-beta.1'), 'legacy', 'the root is not remembered for the release');
    assert.equal(listingVocabularyForRelease('3.3', { schemaRoot }), 'legacy', 'a 3.x release never reads it');
    t.after(registerSyntheticPreviewRoot('4.0.0-beta.1'));
    assert.equal(listingVocabularyForRelease('4.0-beta.1', { schemaRoot }), 'listed');
    assert.equal(listingVocabularyForRelease('4.0-beta.1'), 'legacy');
    assert.throws(
      () => listingVocabularyForRelease('4.0-beta.1', { schemaRoot: path.join(root, 'missing') }),
      /schema root not found/
    );
  });

  test('the AdCP 4 wire shapes do not wait for the listing names', () => {
    for (const release of ['4.0-beta.1', '4.0.0-beta.1', '4.0-beta.2', '4.0', '4.1', '5.0']) {
      assert.equal(isAdcp4OrLater(release), true, release);
    }
    for (const release of [undefined, 'garbage', '3.3', '3.3.7']) {
      assert.equal(isAdcp4OrLater(release), false, String(release));
    }
  });

  test('the table derives a rename map renames.ts accepts', () => {
    const map = listingReleaseRenameMap();
    assert.equal(map.newer, '4.0');
    assert.equal(map.older, '3.3');
    assert.ok(map.renames.length >= 6);
    registerReleaseRenameMap(map);
    try {
      const down = applyReleaseRenames(
        'get_products',
        'response',
        { listing_version: 'v9', products: [] },
        { upper: '4.0', lower: '3.3' },
        'down'
      );
      assert.deepEqual(down.value, { wholesale_feed_version: 'v9', products: [] });
    } finally {
      unregisterReleaseRenameMap('4.0', '3.3');
    }
    assert.equal(LISTING_RENAMES_4_0.schemaRefs[0].listed, 'core/listing-event.json');
  });

  test('array asset slots wrap single manifest assets only', () => {
    const request = {
      creatives: [
        {
          creative_id: 'c1',
          assets: {
            image: { asset_type: 'image', url: 'https://x.example/a.png' },
            headlines: [{ asset_type: 'text', content: 'A' }],
          },
        },
      ],
      format: { assets: [{ asset_id: 'image', asset_type: 'image' }] },
    };
    const wrapped = toArrayAssetSlots(request);
    assert.deepEqual(wrapped.creatives[0].assets.image, [request.creatives[0].assets.image]);
    assert.equal(wrapped.creatives[0].assets.headlines, request.creatives[0].assets.headlines);
    assert.equal(wrapped.format, request.format);
    assert.equal(toArrayAssetSlots(wrapped), wrapped, 'already-array manifests are unchanged');
  });
});

describe('wire emission by the declared release', () => {
  test('a 3.x wire gets the 3.x names and adcp_major_version, whatever the caller wrote', () => {
    const { args } = prepareProtocolToolCall(
      AGENT,
      { buying_mode: 'listed', if_listing_version: 'v1' },
      { adcpVersion: '3.3.0', toolName: 'get_products' }
    );
    assert.equal(args.buying_mode, 'wholesale');
    assert.equal(args.if_wholesale_feed_version, 'v1');
    assert.equal(args.if_listing_version, undefined);
    assert.equal(args.adcp_major_version, 3);
    assert.equal(args.adcp_version, '3.3');
  });

  for (const { wire, mode, validator, absent } of [
    { wire: '4.0-beta.1', mode: 'wholesale', validator: 'if_wholesale_feed_version', absent: 'if_listing_version' },
    { wire: '4.0-beta.2', mode: 'listed', validator: 'if_listing_version', absent: 'if_wholesale_feed_version' },
    { wire: '4.0', mode: 'listed', validator: 'if_listing_version', absent: 'if_wholesale_feed_version' },
  ]) {
    test(`a ${wire} wire gets ${mode}, array assets and no adcp_major_version`, () => {
      for (const caller of [
        { buying_mode: 'wholesale', if_wholesale_feed_version: 'v1' },
        { buying_mode: 'listed', if_listing_version: 'v1' },
      ]) {
        const products = prepareProtocolToolCall(AGENT, caller, {
          adcpVersion: '3.3.0',
          wireAdcpVersion: wire,
          toolName: 'get_products',
        }).args;
        assert.equal(products.adcp_version, wire);
        assert.equal(Object.hasOwn(products, 'adcp_major_version'), false);
        assert.equal(products.buying_mode, mode);
        assert.equal(products[validator], 'v1');
        assert.equal(Object.hasOwn(products, absent), false);
      }

      const asset = { asset_type: 'image', url: 'https://x.example/a.png' };
      const creatives = prepareProtocolToolCall(
        AGENT,
        { adcp_major_version: 3, creatives: [{ creative_id: 'c1', assets: { image: asset } }] },
        { adcpVersion: '3.3.0', wireAdcpVersion: wire, toolName: 'sync_creatives' }
      ).args;
      assert.equal(Object.hasOwn(creatives, 'adcp_major_version'), false, 'stripped even when the payload carried it');
      assert.deepEqual(creatives.creatives[0].assets.image, [asset]);
    });
  }

  test('a 3.x wire keeps single asset objects', () => {
    const asset = { asset_type: 'image', url: 'https://x.example/a.png' };
    const { args } = prepareProtocolToolCall(
      AGENT,
      { creatives: [{ creative_id: 'c1', assets: { image: asset } }] },
      { adcpVersion: '3.3.0', toolName: 'sync_creatives' }
    );
    assert.deepEqual(args.creatives[0].assets.image, asset);
  });
});

describe('capabilities: both names accepted', () => {
  test('a 4.x seller declaring listed supports the listed mode under either name', () => {
    const caps = parseCapabilitiesResponse({
      adcp: { major_versions: [4], supported_versions: ['4.0-beta.2'] },
      supported_protocols: ['media_buy'],
      media_buy: { buying_modes: ['brief', 'listed'] },
    });
    assert.deepEqual(caps.buyingModes, ['brief', 'wholesale']);
    assert.equal(supportsBuyingMode(caps, 'listed'), true);
    assert.equal(supportsBuyingMode(caps, 'wholesale'), true);
  });
});

/**
 * In-process MCP seller that records every tool call. `versions` is the
 * `supported_versions` it advertises, `listed` whether it answers in the 4.0
 * names (4.0.0-beta.1 was signed with the 3.x ones).
 */
async function startSeller(versions, listed = versions.every(version => /^4\.0-beta\.[2-9]/.test(version))) {
  const calls = [];
  const fourX = versions.every(version => version.startsWith('4'));
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const rpc = body ? JSON.parse(body) : {};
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
        tools: ['get_adcp_capabilities', 'get_products'].map(name => ({ name, inputSchema: { type: 'object' } })),
      });
    }
    const tool = rpc.params?.name;
    const args = rpc.params?.arguments ?? {};
    calls.push({ tool, args });
    const structured =
      tool === 'get_adcp_capabilities'
        ? {
            adcp_version: versions[versions.length - 1],
            adcp: {
              major_versions: [fourX ? 4 : 3],
              supported_versions: versions,
              idempotency: { supported: true, replay_ttl_seconds: 86400 },
            },
            supported_protocols: ['media_buy'],
            specialisms: [],
            media_buy: { buying_modes: ['brief', listed ? 'listed' : 'wholesale'] },
          }
        : {
            products: [],
            cache_scope: 'public',
            [listed ? 'listing_version' : 'wholesale_feed_version']: 'feed-v1',
            pricing_version: 'price-v1',
          };
    return reply({ structuredContent: structured, content: [{ type: 'text', text: JSON.stringify(structured) }] });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    calls,
    close: () => {
      server.closeAllConnections?.();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

function clientFor(url, config = {}) {
  return new SingleAgentClient(
    { id: `seller-${url}`, name: 'seller', agent_uri: url, protocol: 'mcp' },
    { allowPrivateIp: true, transport: { allowPrivateIp: true }, validation: { responses: 'off' }, ...config }
  );
}

describe('a client pinned to a release whose schemas define the 4.0 names', () => {
  for (const [names, mutate, mode, version] of [
    ['3.x', undefined, 'wholesale', 'wholesale_feed_version'],
    ['4.0', useListingNames, 'listed', 'listing_version'],
  ]) {
    test(`4.0.0-beta.1 with the ${names} names sends, validates and reads ${mode}`, async t => {
      t.after(registerSyntheticPreviewRoot('4.0.0-beta.1', { mutate }));
      const seller = await startSeller(['3.3', '4.0-beta.1'], mode === 'listed');
      const older = await startSeller(['3.3']);
      t.after(async () => {
        await protocols.closeConnections('mcp');
        await seller.close();
        await older.close();
      });
      const config = { adcpVersion: '4.0.0-beta.1', validation: { requests: 'strict', responses: 'strict' } };
      for (const [peer, wireMode] of [
        [seller, mode],
        [older, 'wholesale'],
      ]) {
        for (const written of ['wholesale', 'listed']) {
          peer.calls.splice(0);
          const result = await clientFor(peer.url, config).getProductsLegacy({
            buying_mode: written,
            [written === 'listed' ? 'if_listing_version' : 'if_wholesale_feed_version']: 'feed-v0',
          });
          assert.equal(result.success, true, result.error);
          const { args } = peer.calls.find(entry => entry.tool === 'get_products');
          assert.equal(args.buying_mode, wireMode);
          assert.equal(args[wireMode === 'listed' ? 'if_listing_version' : 'if_wholesale_feed_version'], 'feed-v0');
          assert.equal(result.data[version], 'feed-v1', JSON.stringify(result.data));
        }
      }
    });
  }
});

describe('the payload the seller sent is what gets judged', () => {
  test('a client on a 4.0-named release sees a wrong name as the seller wrote it', async t => {
    t.after(registerSyntheticPreviewRoot('4.0.0-beta.1', { mutate: useListingNames }));
    const seller = await startSeller(['3.3', '4.0-beta.1'], false);
    t.after(async () => {
      await protocols.closeConnections('mcp');
      await seller.close();
    });
    const result = await clientFor(seller.url, { adcpVersion: '4.0.0-beta.1' }).getProductsLegacy({
      buying_mode: 'listed',
    });
    assert.equal(result.data.wholesale_feed_version, 'feed-v1', JSON.stringify(result));
    assert.equal(Object.hasOwn(result.data, 'listing_version'), false);
  });

  test('a client on the 3.x names validates a 4.0-named answer before renaming it', t => {
    t.after(registerSyntheticPreviewRoot('4.0.0-beta.1', { mutate: useListingNames }));
    const { executor } = new SingleAgentClient(AGENT, {
      adcpVersion: '3.3',
      validation: { responses: 'strict' },
      logSchemaViolations: false,
    });
    const answer = mode => ({
      status: 'completed',
      adcp_version: '4.0-beta.1',
      adcp: {
        major_versions: [4],
        supported_versions: ['4.0-beta.1'],
        idempotency: { supported: true, replay_ttl_seconds: 86400 },
      },
      supported_protocols: ['media_buy'],
      media_buy: { buying_modes: ['brief', mode] },
    });
    const judge = mode => {
      const args = ['get_adcp_capabilities', [], undefined];
      const response = { structuredContent: answer(mode) };
      const data = executor.extractResponseData(response, [], 'get_adcp_capabilities', undefined, '4.0-beta.1');
      assert.deepEqual(data.media_buy.buying_modes, ['brief', 'wholesale'], 'the application reads the 3.x name');
      return executor.validateResponseSchema(data, ...args, {}, undefined, '4.0-beta.1');
    };
    assert.deepEqual(judge('listed'), { valid: true, errors: [] });
    const wrong = judge('wholesale');
    assert.equal(wrong.valid, false);
    assert.match(wrong.errors.join(), /buying_modes/);
  });

  test('products the client filtered out are not judged again', t => {
    const mutate = (root, editSchema) => {
      useListingNames(root);
      editSchema('core/product.json', schema => {
        schema.properties.buying_modes = { type: 'array', items: { enum: ['brief', 'listed'] } };
      });
    };
    t.after(registerSyntheticPreviewRoot('4.0.0-beta.1', { mutate }));
    const { executor } = new SingleAgentClient(AGENT, {
      adcpVersion: '3.3',
      validation: { responses: 'strict', filterInvalidProducts: true },
      logSchemaViolations: false,
    });
    const { createTestProduct } = require('./test-fixtures');
    const structuredContent = {
      status: 'completed',
      adcp_version: '4.0-beta.1',
      cache_scope: 'public',
      listing_version: 'feed-v1',
      pricing_version: 'price-v1',
      products: [
        {
          ...createTestProduct({ product_id: 'kept' }),
          format_options: [{ format_kind: 'image', params: {} }],
          buying_modes: ['listed'],
        },
        { product_id: 'broken' },
      ],
    };
    const data = executor.extractResponseData({ structuredContent }, [], 'get_products', undefined, '4.0-beta.1');
    assert.deepEqual(
      data.products.map(product => product.product_id),
      ['kept']
    );
    // The kept product keeps its 4.0 names for the validator, whose schema knows no others.
    assert.deepEqual(data.products[0].buying_modes, ['wholesale']);
    assert.deepEqual(
      executor.validateResponseSchema(data, 'get_products', [], undefined, {}, undefined, '4.0-beta.1'),
      { valid: true, errors: [] }
    );
  });

  test('a client on the 3.x names leaves an answer at a 3.x release as sent', () => {
    const { executor } = new SingleAgentClient(AGENT);
    const body = { adcp_version: '3.3', products: [], cache_scope: 'public', listing_version: 'feed-v1' };
    const logs = [];
    const data = executor.extractResponseData({ structuredContent: body }, logs, 'get_products');
    assert.equal(data.listing_version, 'feed-v1');
    assert.equal(Object.hasOwn(data, 'wholesale_feed_version'), false);
    assert.equal(
      logs.some(entry => entry.type === 'listing_vocabulary_renamed'),
      false
    );
  });
});

describe('client emission by peer version', () => {
  let threeX, beta1, fourX, dual;
  before(async () => {
    threeX = await startSeller(['3.3']);
    beta1 = await startSeller(['4.0-beta.1']);
    fourX = await startSeller(['4.0-beta.2']);
    dual = await startSeller(['3.3', '4.0-beta.2']);
  });
  after(async () => {
    await protocols.closeConnections('mcp');
    await threeX.close();
    await beta1.close();
    await fourX.close();
    await dual.close();
  });

  test('a seller listing a 3.x release beside 4.x negotiates 3.3 and gets wholesale', async () => {
    dual.calls.splice(0);
    const result = await clientFor(dual.url).getProducts({ buying_mode: 'listed' });
    assert.equal(result.success, true, result.error);
    const call = dual.calls.find(entry => entry.tool === 'get_products');
    assert.equal(call.args.buying_mode, 'wholesale');
    assert.equal(call.args.adcp_version, '3.3');
  });

  test('a 4.x-only seller is still refused unless the client pins a release it lists', async () => {
    fourX.calls.splice(0);
    await assert.rejects(clientFor(fourX.url).getProducts({ buying_mode: 'listed' }), VersionUnsupportedError);
    assert.equal(
      fourX.calls.some(entry => entry.tool === 'get_products'),
      false
    );
    await assert.rejects(
      clientFor(fourX.url, { wireAdcpVersion: '4.0-beta.1' }).getProducts({ buying_mode: 'listed' }),
      VersionUnsupportedError
    );
  });

  for (const mode of ['wholesale', 'listed']) {
    test(`a 3.x peer gets wholesale when the caller writes ${mode}`, async () => {
      threeX.calls.splice(0);
      const result = await clientFor(threeX.url).getProducts({ buying_mode: mode });
      assert.equal(result.success, true, result.error);
      const call = threeX.calls.find(entry => entry.tool === 'get_products');
      assert.equal(call.args.buying_mode, 'wholesale');
      assert.equal(call.args.adcp_major_version, 3);
      assert.equal(result.data.wholesale_feed_version, 'feed-v1');
      assert.equal(
        (result.debug_logs ?? []).some(entry => entry.type === 'listing_vocabulary_renamed'),
        false,
        'a 3.x response is read without a rename report'
      );
    });

    test(`a 4.0-beta.1 peer gets wholesale when the caller writes ${mode}`, async () => {
      beta1.calls.splice(0);
      const result = await clientFor(beta1.url, { wireAdcpVersion: '4.0-beta.1' }).getProducts({ buying_mode: mode });
      assert.equal(result.success, true, result.error);
      const call = beta1.calls.find(entry => entry.tool === 'get_products');
      assert.equal(call.args.buying_mode, 'wholesale');
      assert.equal(call.args.adcp_version, '4.0-beta.1');
      assert.equal(Object.hasOwn(call.args, 'adcp_major_version'), false);
      assert.equal(result.data.wholesale_feed_version, 'feed-v1');
    });

    test(`a 4.x peer that defines the listing names gets listed when the caller writes ${mode}`, async () => {
      fourX.calls.splice(0);
      const result = await clientFor(fourX.url, { wireAdcpVersion: '4.0-beta.2' }).getProducts({ buying_mode: mode });
      assert.equal(result.success, true, result.error);
      const call = fourX.calls.find(entry => entry.tool === 'get_products');
      assert.equal(call.args.buying_mode, 'listed');
      assert.equal(call.args.adcp_version, '4.0-beta.2');
      assert.equal(Object.hasOwn(call.args, 'adcp_major_version'), false);
      assert.equal(result.data.wholesale_feed_version, 'feed-v1', 'the 4.0 response is read in 3.x names');
      assert.equal(result.data.listing_version, undefined);
      const reports = (result.debug_logs ?? []).filter(entry => entry.type === 'listing_vocabulary_renamed');
      assert.equal(reports.length, 1, JSON.stringify(result.debug_logs));
      assert.equal(reports[0].taskName, 'get_products');
      assert.equal(reports[0].fromVersion, '4.0');
      assert.equal(reports[0].toVersion, '3.3');
      assert.deepEqual(reports[0].movedFields, [{ from: 'listing_version', to: 'wholesale_feed_version' }]);
    });
  }
});

describe('rename reports and hot-path cost', () => {
  test('an unchanged tree returns the same references, a change copies only its path', () => {
    const products = [{ product_id: 'a', pricing_options: [{ pricing_model: 'cpm' }] }, { product_id: 'b' }];
    const payload = { products, cache_scope: 'public', media_buy: { buying_modes: ['brief', 'wholesale'] } };
    const report = createListingRenameReport();
    assert.equal(renameListingVocabulary(payload, 'legacy', report), payload);
    assert.deepEqual(report, { moved: [], dropped: [] }, 'nothing renamed, nothing reported');

    const listed = renameListingVocabulary(payload, 'listed', report);
    assert.notEqual(listed, payload);
    assert.equal(listed.products, products, 'an untouched sibling keeps its identity');
    assert.equal(listed.products[0], products[0]);
    assert.deepEqual(listed.media_buy.buying_modes, ['brief', 'listed']);
    assert.deepEqual(report.moved, [
      { from: 'media_buy.buying_modes[]=wholesale', to: 'media_buy.buying_modes[]=listed' },
    ]);
  });

  test('a renamed field, a renamed value and a dropped duplicate are all reported once', () => {
    const report = createListingRenameReport();
    renameListingVocabulary(
      {
        listing_webhooks: { event_types: ['listing.bulk_change'] },
        products: [{ incomplete: [{ scope: 'listing' }] }, { incomplete: [{ scope: 'listing' }] }],
        listing_version: 'new',
        wholesale_feed_version: 'old',
      },
      'legacy',
      report
    );
    assert.deepEqual(report.moved, [
      { from: 'listing_webhooks', to: 'wholesale_feed_webhooks' },
      {
        from: 'wholesale_feed_webhooks.event_types[]=listing.bulk_change',
        to: 'wholesale_feed_webhooks.event_types[]=wholesale_feed.bulk_change',
      },
      { from: 'products[].incomplete[].scope=listing', to: 'products[].incomplete[].scope=wholesale_feed' },
    ]);
    assert.deepEqual(report.dropped, ['listing_version']);
  });

  test('a 4.x payload sent only as JSON text is read in the 3.x names and reported', () => {
    const { unwrapProtocolResponse } = require('../../dist/lib/utils/response-unwrapper');
    const body = {
      status: 'completed',
      adcp_version: '4.0-beta.2',
      products: [],
      cache_scope: 'public',
      listing_version: 'feed-v1',
    };
    const textOnly = { content: [{ type: 'text', text: JSON.stringify(body) }] };
    const report = createListingRenameReport();
    const data = unwrapProtocolResponse(textOnly, 'get_products', 'mcp', { listingRenameReport: report });
    assert.equal(data.wholesale_feed_version, 'feed-v1');
    assert.equal(data.listing_version, undefined);
    assert.deepEqual(report.moved, [{ from: 'listing_version', to: 'wholesale_feed_version' }]);

    const executor = new SingleAgentClient(AGENT).executor;
    const debugLogs = [];
    const extracted = executor.extractResponseData(textOnly, debugLogs, 'get_products');
    assert.equal(extracted.wholesale_feed_version, 'feed-v1');
    const drifts = debugLogs.filter(entry => entry.type === 'listing_vocabulary_renamed');
    assert.equal(drifts.length, 1);
    assert.deepEqual(drifts[0].movedFields, [{ from: 'listing_version', to: 'wholesale_feed_version' }]);

    const legacyLogs = [];
    executor.extractResponseData(
      { content: [{ type: 'text', text: JSON.stringify({ products: [], cache_scope: 'public' }) }] },
      legacyLogs,
      'get_products'
    );
    assert.equal(
      legacyLogs.some(entry => entry.type === 'listing_vocabulary_renamed'),
      false
    );
  });

  test('createAdcpServer reports a listed request through onVersionTranslation, and nothing for wholesale', async () => {
    const events = [];
    const server = createAdcpServer({
      name: 'listing-report',
      version: '1.0.0',
      resolveAccount: () => ({ account_id: 'acct', mode: 'sandbox' }),
      resolveAccountFromAuth: () => ({ account_id: 'acct', mode: 'sandbox' }),
      validation: { requests: 'off', responses: 'off' },
      onVersionTranslation: event => events.push(event),
      mediaBuy: { getProducts: async () => ({ products: [], cache_scope: 'public' }) },
    });
    const call = mode =>
      server.dispatchTestRequest({
        method: 'tools/call',
        params: {
          name: 'get_products',
          arguments: { adcp_version: '3.3', buying_mode: mode, account: { account_id: 'acct' } },
        },
      });
    await call('wholesale');
    assert.deepEqual(events, []);
    await call('listed');
    const renames = events.filter(event => event.drifts.some(drift => drift.type === 'listing_vocabulary_renamed'));
    assert.equal(renames.length, 1, JSON.stringify(events));
    assert.equal(renames[0].direction, 'request');
    assert.equal(renames[0].tool, 'get_products');
    assert.deepEqual(renames[0].drifts[0].movedFields, [{ from: 'buying_mode=listed', to: 'buying_mode=wholesale' }]);
  });
});

describe('createAdcpServer accepts both names', () => {
  const dispatch = (server, name, args) =>
    server.dispatchTestRequest({ method: 'tools/call', params: { name, arguments: args } });

  test('listing_* capability overrides and listed modes reach a 3.x buyer as wholesale_feed_*', async () => {
    const seen = [];
    const server = createAdcpServer({
      name: 'listing-bridge',
      version: '1.0.0',
      resolveAccount: () => ({ account_id: 'acct', mode: 'sandbox' }),
      resolveAccountFromAuth: () => ({ account_id: 'acct', mode: 'sandbox' }),
      validation: { requests: 'strict', responses: 'strict' },
      capabilities: {
        overrides: {
          media_buy: { buying_modes: ['brief', 'listed'] },
          listing_versioning: { supported: true },
          listing_webhooks: { supported: true, event_types: ['product.created', 'listing.bulk_change'] },
        },
      },
      mediaBuy: {
        getProducts: async params => {
          seen.push(params);
          return { products: [], cache_scope: 'public', listing_version: 'feed-v1', pricing_version: 'price-v1' };
        },
      },
    });
    const caps = await dispatch(server, 'get_adcp_capabilities', {});
    assert.notEqual(caps.isError, true, JSON.stringify(caps.structuredContent));
    const sc = caps.structuredContent;
    assert.deepEqual(sc.wholesale_feed_versioning, { supported: true });
    assert.equal(sc.listing_versioning, undefined);
    assert.deepEqual(sc.wholesale_feed_webhooks.event_types, ['product.created', 'wholesale_feed.bulk_change']);
    assert.ok(sc.media_buy.buying_modes.includes('wholesale'));
    assert.ok(!sc.media_buy.buying_modes.includes('listed'));

    for (const [mode, validator] of [
      ['listed', 'if_listing_version'],
      ['wholesale', 'if_wholesale_feed_version'],
    ]) {
      const products = await dispatch(server, 'get_products', {
        adcp_version: '3.3',
        buying_mode: mode,
        [validator]: 'feed-v0',
        account: { account_id: 'acct' },
      });
      assert.notEqual(products.isError, true, JSON.stringify(products.structuredContent));
      assert.equal(products.structuredContent.wholesale_feed_version, 'feed-v1');
      assert.equal(products.structuredContent.listing_version, undefined);
    }
    assert.deepEqual(
      seen.map(params => [params.buying_mode, params.if_wholesale_feed_version, params.if_listing_version]),
      [
        ['wholesale', 'feed-v0', undefined],
        ['wholesale', 'feed-v0', undefined],
      ]
    );
  });

  for (const [names, mutate, mode, version, versioning] of [
    ['3.x', undefined, 'wholesale', 'wholesale_feed_version', 'wholesale_feed_versioning'],
    ['4.0', useListingNames, 'listed', 'listing_version', 'listing_versioning'],
  ]) {
    test(`a 4.0.0-beta.1 server whose schemas define the ${names} names reads and answers in them`, async t => {
      t.after(registerSyntheticPreviewRoot('4.0.0-beta.1', { mutate }));
      const seen = [];
      const bulkChange = `${version.replace('_version', '')}.bulk_change`;
      const server = createAdcpServer({
        name: 'listing-pin',
        version: '1.0.0',
        adcpVersion: '4.0.0-beta.1',
        resolveAccount: () => ({ account_id: 'acct', mode: 'sandbox' }),
        resolveAccountFromAuth: () => ({ account_id: 'acct', mode: 'sandbox' }),
        validation: { requests: 'strict', responses: 'strict' },
        exposeToolSchemas: true,
        mcpToolProfile: 'all',
        capabilities: {
          supported_versions: ['3.3', '4.0-beta.1'],
          overrides: {
            media_buy: { buying_modes: ['brief', 'wholesale'] },
            wholesale_feed_versioning: { supported: true },
            wholesale_feed_webhooks: { supported: true, event_types: ['product.created', bulkChange] },
          },
        },
        mediaBuy: {
          getProducts: async params => {
            seen.push(params.buying_mode);
            const answer = seen.length % 2 ? 'listing_version' : 'wholesale_feed_version';
            return { products: [], cache_scope: 'public', [answer]: 'feed-v1', pricing_version: 'price-v1' };
          },
        },
      });
      const feedVersions = structured =>
        Object.keys(structured).filter(key => /^(listing|wholesale_feed)_version$/.test(key));
      for (const written of ['wholesale', 'listed']) {
        const { structuredContent } = await dispatch(server, 'get_products', {
          adcp_version: '4.0-beta.1',
          buying_mode: written,
          account: { account_id: 'acct' },
        });
        assert.equal(structuredContent.adcp_version, '4.0-beta.1', JSON.stringify(structuredContent));
        assert.deepEqual(feedVersions(structuredContent), [version]);
      }
      // A 3.3 caller keeps the 3.x names.
      const older = await dispatch(server, 'get_products', {
        adcp_version: '3.3',
        buying_mode: 'wholesale',
        account: { account_id: 'acct' },
      });
      assert.equal(older.structuredContent.adcp_version, '3.3', JSON.stringify(older.structuredContent));
      assert.deepEqual(feedVersions(older.structuredContent), ['wholesale_feed_version']);
      // Handlers are typed by the SDK's own release (3.3), so they always see its names.
      assert.deepEqual(seen, ['wholesale', 'wholesale', 'wholesale']);

      const own = (await dispatch(server, 'get_adcp_capabilities', { adcp_version: '4.0-beta.1' })).structuredContent;
      assert.deepEqual(own[versioning], { supported: true }, JSON.stringify(own));
      assert.ok(own.media_buy.buying_modes.includes(mode));
      assert.deepEqual(own[versioning.replace('versioning', 'webhooks')].event_types, ['product.created', bulkChange]);
      const caps33 = (await dispatch(server, 'get_adcp_capabilities', { adcp_version: '3.3' })).structuredContent;
      assert.deepEqual(caps33.wholesale_feed_versioning, { supported: true }, JSON.stringify(caps33));
      assert.ok(caps33.media_buy.buying_modes.includes('wholesale'));
      assert.deepEqual(caps33.wholesale_feed_webhooks.event_types, ['product.created', 'wholesale_feed.bulk_change']);

      // Each listing advertises the conditional-read token under its release's name.
      for (const [release, token] of [
        ['4.0-beta.1', `if_${version}`],
        ['3.3', 'if_wholesale_feed_version'],
      ]) {
        const { tools } = await server.dispatchTestRequest({
          method: 'tools/list',
          params: { _meta: { adcp_version: release } },
        });
        const { inputSchema } = tools.find(tool => tool.name === 'get_products');
        const tokens = Object.keys(inputSchema.properties).filter(key =>
          /^if_(listing|wholesale_feed)_version$/.test(key)
        );
        assert.deepEqual(tokens, [token], release);
      }
    });
  }

  test('setting both names of one capability field is refused', () => {
    assert.throws(
      () =>
        createAdcpServer({
          name: 'x',
          version: '1.0.0',
          capabilities: {
            overrides: { listing_versioning: { supported: true }, wholesale_feed_versioning: { supported: true } },
          },
        }),
      /wholesale_feed_versioning and listing_versioning/
    );
  });

  test('the platform config validator accepts listed', async () => {
    const server = createAdcpServerFromPlatform(
      {
        capabilities: {
          specialisms: ['sales-non-guaranteed'],
          creative_agents: [],
          channels: ['display'],
          pricingModels: ['cpm'],
          supportedBillings: ['operator'],
          buyingModes: ['brief', 'listed'],
          config: {},
        },
        sales: { getProducts: async () => ({ products: [], cache_scope: 'public' }) },
        accounts: { resolve: async () => ({ id: 'acct', operator: 'op.example', ctx_metadata: {} }) },
      },
      { name: 'platform', version: '1.0.0', logger: { debug() {}, info() {}, warn() {}, error() {} } }
    );
    const caps = await dispatch(server, 'get_adcp_capabilities', {});
    assert.deepEqual(caps.structuredContent.media_buy.buying_modes, ['brief', 'wholesale']);
    assert.throws(
      () =>
        createAdcpServerFromPlatform(
          {
            capabilities: {
              specialisms: ['sales-non-guaranteed'],
              creative_agents: [],
              channels: ['display'],
              pricingModels: ['cpm'],
              supportedBillings: ['operator'],
              buyingModes: ['brief', 'bulk'],
              config: {},
            },
            sales: { getProducts: async () => ({ products: [] }) },
            accounts: { resolve: async () => ({ id: 'acct', operator: 'op.example', ctx_metadata: {} }) },
          },
          { name: 'platform', version: '1.0.0' }
        ),
      /'listed'/
    );
  });
});

describe('storyboard loader and runner accept both names', () => {
  const yaml = mode => `id: listed-pages
version: 1.0.0
title: listed pages
category: testing
track: products
summary: ''
narrative: ''
requires: [collect_product_pages_runner]
agent:
  interaction_model: '*'
  capabilities: []
caller:
  role: buyer_agent
phases:
  - id: flow
    title: Flow
    steps:
      - id: pages
        title: collect pages
        task: get_products
        collect_product_pages: true
        sample_request:
          buying_mode: ${mode}
`;

  for (const mode of ['wholesale', 'listed']) {
    test(`collect_product_pages loads with buying_mode ${mode}`, () => {
      assert.doesNotThrow(() => parseStoryboard(yaml(mode)));
    });
  }

  test('collect_product_pages still refuses brief', () => {
    assert.throws(() => parseStoryboard(yaml('brief')), /collect_product_pages requires/);
  });
});

describe('creative projection reads array slots', () => {
  const MARKUP = '<div>ad</div>';
  const AAO = 'https://creative.adcontextprotocol.org/';
  test('inline-markup display_tag sent as an array projects to legacy html', () => {
    const creative = {
      creative_id: 'c1',
      name: 'Banner',
      format_kind: 'display_tag',
      assets: {
        html_creative: [
          { asset_type: 'display_tag', delivery_type: 'inline_markup', markup_type: 'standard', markup: MARKUP },
        ],
      },
    };
    const projected = projectCreativeForDelivery(
      creative,
      { format_ids: [{ agent_url: AAO, id: 'display_html' }] },
      'legacy'
    );
    assert.deepEqual(projected.assets, { html_creative: [{ asset_type: 'html', content: MARKUP }] });
  });
});

describe('wholesale-feed webhooks in 4.0 names', () => {
  test('a listing.bulk_change webhook parses as wholesale_feed.bulk_change', () => {
    const eventId = '01890a5d-ac96-774b-bcce-b302099a8057';
    const webhook = {
      idempotency_key: 'idem-key-0000000001',
      notification_id: eventId,
      notification_type: 'listing.bulk_change',
      fired_at: '2026-12-01T00:00:00Z',
      subscriber_id: 'listing-sync',
      account_id: 'acct',
      listing_version: 'feed-v2',
      previous_listing_version: 'feed-v1',
      cache_scope: 'public',
      event: {
        event_id: eventId,
        event_type: 'listing.bulk_change',
        entity_type: 'feed',
        entity_id: 'catalog',
        created_at: '2026-12-01T00:00:00Z',
        payload: {
          summary: 'Repriced the catalog',
          affected_count: 400,
          affected_entity_type: 'product',
          recommendation: 'listing_resync',
          applies_to: { scope: 'public' },
        },
      },
    };
    const parsed = parseWholesaleFeedWebhookNotification(webhook);
    assert.equal(parsed.notificationType, 'wholesale_feed.bulk_change');
    assert.equal(parsed.wholesaleFeedVersion, 'feed-v2');
    assert.equal(parsed.previousWholesaleFeedVersion, 'feed-v1');
    assert.equal(parsed.event.payload.recommendation, 'wholesale_resync');
  });
});

describe('storyboard seeding reads the 4.0 feed version', () => {
  test('a changed listing_version restarts the product-page collection', async () => {
    const { collectWholesaleProductPages } = require('../../dist/lib/testing/storyboard/seeding');
    const { createTestProduct } = require('./test-fixtures');
    const page = (ids, cursor, version) => ({
      status: 'completed',
      cache_scope: 'account',
      listing_version: version,
      products: ids.map(id =>
        createTestProduct({
          product_id: id,
          delivery_type: 'non_guaranteed',
          pricing_options: [{ pricing_option_id: `${id}-cpm`, pricing_model: 'cpm', currency: 'USD', floor_price: 8 }],
        })
      ),
      ...(cursor !== undefined && { pagination: { has_more: true, cursor } }),
    });
    const pages = [
      page(['stale'], 'next', 'feed-old'),
      page(['moved'], undefined, 'feed-new'),
      page(['fresh'], undefined, 'feed-new'),
    ];
    const queries = [];
    const result = await collectWholesaleProductPages(
      {},
      {},
      { buying_mode: 'listed', pagination: { max_results: 100 } },
      {
        dispatch: async request => {
          queries.push(structuredClone(request));
          return { success: true, data: pages.shift() };
        },
      }
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(queries.length, 3, 'the feed change restarted the walk');
    assert.equal(result.catalog.evidence.restart_count, 1);
    assert.deepEqual(
      result.catalog.products.map(product => product.product_id),
      ['fresh']
    );
  });
});
