/**
 * adcontextprotocol/adcp#9368: the reference projection of `display_html`
 * carries `asset_source: "buyer_uploaded"`, but the canonical `display_tag`
 * schema has no `asset_source` parameter. A `display_tag` option that pairs
 * with `display_html` through `v1_format_ref` and omits `asset_source` must
 * not be rejected as failing to narrow its legacy ref. An omitted parameter
 * compares as the canonical's default; an explicit contradiction still fails.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { createAdcpServerFromPlatform } = require('../dist/lib/server/decisioning/runtime/from-platform');
const { canonicalParamDefault } = require('../dist/lib/v2/projection/canonical-properties');

const AAO = 'https://creative.adcontextprotocol.org/';
const INLINE_HTML_SLOTS = [{ asset_group_id: 'html_creative', asset_type: 'display_tag', required: true }];

function product(productId, ref, declaration) {
  return {
    product_id: productId,
    name: productId,
    description: productId,
    format_ids: [ref],
    format_options: [{ format_option_id: `${productId}-option`, v1_format_ref: [ref], ...declaration }],
    delivery_type: 'non_guaranteed',
    publisher_properties: { reportable: true },
    reporting_capabilities: { available_dimensions: ['geo'] },
    pricing_options: [{ pricing_model: 'cpm', rate: 5.0, currency: 'USD' }],
  };
}

async function getProducts(products) {
  const server = createAdcpServerFromPlatform(
    {
      capabilities: {
        specialisms: ['sales-non-guaranteed'],
        creative_agents: [],
        channels: ['display'],
        pricingModels: ['cpm'],
        features: { canonicalCreatives: true },
        config: {},
      },
      accounts: {
        resolve: async ref => ({ id: ref?.account_id ?? 'acc_1', metadata: {}, authInfo: { kind: 'api_key' } }),
        upsert: async () => [],
        list: async () => ({ items: [], nextCursor: null }),
      },
      statusMappers: {},
      sales: {
        getProducts: async () => ({ cache_scope: 'account', products }),
        createMediaBuy: async () => ({ media_buy_id: 'mb_1' }),
        updateMediaBuy: async () => ({ media_buy_id: 'mb_1' }),
        syncCreatives: async () => [],
        getMediaBuyDelivery: async () => ({ media_buys: [] }),
      },
    },
    {
      name: 'display-tag-asset-source',
      version: '1.0.0',
      adcpVersion: '3.2.0',
      validation: { requests: 'off', responses: 'off' },
    }
  );
  return server.dispatchTestRequest({
    method: 'tools/call',
    params: {
      name: 'get_products',
      arguments: { account: { account_id: 'acc_test' }, buying_mode: 'wholesale' },
    },
  });
}

function assertAccepted(result) {
  assert.notStrictEqual(result.isError, true, JSON.stringify(result.structuredContent));
}

function assertNotNarrowing(result) {
  assert.strictEqual(result.isError, true, JSON.stringify(result.structuredContent));
  assert.strictEqual(result.structuredContent.adcp_error.code, 'INVALID_REQUEST');
  assert.match(result.structuredContent.adcp_error.message, /does not narrow/);
}

describe('display_tag options paired with display_html (adcp#9368)', () => {
  const displayHtml = { agent_url: AAO, id: 'display_html' };
  const inlineParams = { slots: INLINE_HTML_SLOTS, supported_delivery_types: ['inline_markup'] };

  it('accepts an inline-markup display_tag option that omits asset_source', async () => {
    const result = await getProducts([
      product('idm-shape', displayHtml, { format_kind: 'display_tag', params: inlineParams }),
    ]);
    assertAccepted(result);
    const option = result.structuredContent.products[0].format_options[0];
    assert.strictEqual(option.format_kind, 'display_tag');
    assert.strictEqual(Object.hasOwn(option.params, 'asset_source'), false, 'the seller params pass through unchanged');
  });

  it('accepts a sized display_tag option that omits asset_source against a sized _html id', async () => {
    const ref = { agent_url: AAO, id: 'display_300x250_html' };
    const result = await getProducts([
      product('sized', ref, { format_kind: 'display_tag', params: { ...inlineParams, width: 300, height: 250 } }),
    ]);
    assertAccepted(result);
  });

  it('accepts an option that states asset_source: buyer_uploaded explicitly', async () => {
    const result = await getProducts([
      product('explicit-buyer', displayHtml, {
        format_kind: 'display_tag',
        params: { ...inlineParams, asset_source: 'buyer_uploaded' },
      }),
    ]);
    assertAccepted(result);
  });

  it('still rejects an option that states a different asset_source', async () => {
    const result = await getProducts([
      product('explicit-agent', displayHtml, {
        format_kind: 'display_tag',
        params: { ...inlineParams, asset_source: 'agent_synthesized' },
      }),
    ]);
    assertNotNarrowing(result);
  });

  it('still rejects an option whose omitted slots default to the tag_url slot', async () => {
    const result = await getProducts([
      product('default-slots', displayHtml, {
        format_kind: 'display_tag',
        params: { supported_delivery_types: ['inline_markup'] },
      }),
    ]);
    assertNotNarrowing(result);
  });

  it('still rejects an option whose delivery type contradicts the projection', async () => {
    const result = await getProducts([
      product('tag-url', displayHtml, {
        format_kind: 'display_tag',
        params: { slots: INLINE_HTML_SLOTS, supported_delivery_types: ['tag_url'] },
      }),
    ]);
    assertNotNarrowing(result);
  });
});

describe('image asset_source narrowing', () => {
  const generative = { agent_url: AAO, id: 'display_300x250_generative' };
  const promptSlots = [{ asset_group_id: 'generation_prompt', asset_type: 'text', required: true }];

  it('still rejects an image option that omits the agent_synthesized asset_source a generative id projects', async () => {
    const result = await getProducts([
      product('generative-omitted', generative, {
        format_kind: 'image',
        params: { width: 300, height: 250, slots: promptSlots },
      }),
    ]);
    assertNotNarrowing(result);
  });

  it('still rejects an image option that declares buyer_uploaded against a generative id', async () => {
    const result = await getProducts([
      product('generative-buyer', generative, {
        format_kind: 'image',
        params: { width: 300, height: 250, slots: promptSlots, asset_source: 'buyer_uploaded' },
      }),
    ]);
    assertNotNarrowing(result);
  });

  it('accepts an image option that states the agent_synthesized asset_source a generative id projects', async () => {
    const result = await getProducts([
      product('generative-agent', generative, {
        format_kind: 'image',
        params: { width: 300, height: 250, slots: promptSlots, asset_source: 'agent_synthesized' },
      }),
    ]);
    assertAccepted(result);
  });
});

describe('image options against a buyer_uploaded projection', () => {
  it('accepts an image option that omits asset_source, the image schema default', async () => {
    const nativeStandard = { agent_url: AAO, id: 'native_standard' };
    const slots = [
      { asset_group_id: 'image_main', asset_type: 'image', required: true },
      { asset_group_id: 'headline', asset_type: 'text', required: true },
      { asset_group_id: 'body_text', asset_type: 'text', required: true },
      { asset_group_id: 'cta', asset_type: 'text', required: true },
      { asset_group_id: 'brand_name', asset_type: 'text', required: true },
      { asset_group_id: 'impression_tracker', asset_type: 'pixel_tracker', required: false },
      { asset_group_id: 'click_tracker', asset_type: 'pixel_tracker', required: false },
    ];
    assertAccepted(await getProducts([product('native', nativeStandard, { format_kind: 'image', params: { slots } })]));
    assertNotNarrowing(
      await getProducts([
        product('native-agent', nativeStandard, {
          format_kind: 'image',
          params: { slots, asset_source: 'agent_synthesized' },
        }),
      ])
    );
  });
});

describe('canonicalParamDefault', () => {
  it('reads a default the canonical declares', () => {
    assert.deepStrictEqual(canonicalParamDefault('image', 'asset_source'), { value: 'buyer_uploaded' });
    assert.deepStrictEqual(canonicalParamDefault('video_hosted', 'asset_source'), { value: 'buyer_uploaded' });
  });

  it('resolves an undeclared shared parameter to the default the declaring canonicals agree on', () => {
    assert.deepStrictEqual(canonicalParamDefault('display_tag', 'asset_source'), { value: 'buyer_uploaded' });
  });

  it('knows no default for a declared parameter without one', () => {
    assert.strictEqual(canonicalParamDefault('display_tag', 'width'), undefined);
  });

  it('knows no default for an undeclared parameter no canonical gives a default', () => {
    assert.strictEqual(canonicalParamDefault('video_hosted', 'width'), undefined);
    assert.strictEqual(canonicalParamDefault('display_tag', 'not_a_parameter'), undefined);
  });

  it('knows no default for an unknown kind', () => {
    assert.strictEqual(canonicalParamDefault('not_a_kind', 'asset_source'), undefined);
  });
});
