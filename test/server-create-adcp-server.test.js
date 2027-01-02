const { DEFAULT_ADCP_VERSION, COMPATIBLE_ADCP_VERSIONS, toReleasePrecisionVersion } = require('../dist/lib/version.js');
const {
  responseSchemaComposesEnvelope,
  registerExternalSchemaRoot,
  unregisterExternalSchemaRoot,
} = require('../dist/lib/validation/schema-loader.js');
const { describe, it, mock } = require('node:test');
const assert = require('node:assert');
const {
  createAdcpServer: _createAdcpServer,
  MEDIA_BUY_MCP_TOOL_PROFILE,
} = require('../dist/lib/server/create-adcp-server');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getSdkServer } = require('../dist/lib/server/adcp-server');
const { InMemoryStateStore } = require('../dist/lib/server/state-store');
const { InMemoryTaskStore } = require('../dist/lib/server/tasks');
const { createInMemoryTaskRegistry } = require('../dist/lib/server/decisioning/runtime/task-registry');
const { AdcpError } = require('../dist/lib/server/decisioning/async-outcome');
const { adcpError } = require('../dist/lib/server/errors');
const { createIdempotencyStore, memoryBackend } = require('../dist/lib/server/idempotency');
const { ADCP_MIRRORED_STRUCTURED_CONTENT_META_KEY } = require('../dist/lib/server/structured-content-fallback');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

// These tests exercise envelope wrapping, state-store propagation, and
// idempotency middleware using deliberately sparse handler fixtures
// (e.g. `{ products: [{ product_id: 'p1' }] }`). The strict response-
// validation default turns that drift into VALIDATION_ERROR at the
// dispatcher. Opt out so this file keeps testing middleware behavior;
// `test/lib/schema-validation-server.test.js` covers the validator itself.
//
// Shallow-merge `validation` so a per-test `validation: { requests: 'strict' }`
// doesn't silently re-enable response validation; only keys the test
// explicitly sets win over the file-level opt-out.
function createAdcpServer(config) {
  return _createAdcpServer({
    ...config,
    validation: { requests: 'off', responses: 'off', ...(config?.validation ?? {}) },
  });
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------
//
// Tool invocations go through AdcpServer.dispatchTestRequest — the same
// public surface downstream consumers use. Tool enumeration reaches into
// the internal SDK handle (package-private) since there's no public
// synchronous equivalent and this file is inside our own package.

async function callTool(server, toolName, params, extras) {
  const raw = await callToolRaw(server, toolName, params, extras);
  return raw.structuredContent;
}

async function callToolRaw(server, toolName, params, extras) {
  return server.dispatchTestRequest(
    {
      method: 'tools/call',
      params: { name: toolName, arguments: params ?? {} },
    },
    extras
  );
}

function registeredTools(server) {
  const sdk = getSdkServer(server);
  if (!sdk) throw new Error('registeredTools: value is not an AdcpServer');
  return Object.keys(sdk._registeredTools);
}

function registeredTool(server, toolName) {
  const sdk = getSdkServer(server);
  if (!sdk) throw new Error('registeredTool: value is not an AdcpServer');
  return sdk._registeredTools[toolName];
}

function mirroredBlocks(result) {
  return result.content.filter(
    block => block.type === 'text' && block._meta?.[ADCP_MIRRORED_STRUCTURED_CONTENT_META_KEY] === true
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createAdcpServer', () => {
  it('returns an AdcpServer with connect / close / dispatchTestRequest', () => {
    const server = createAdcpServer({ name: 'Test', version: '1.0.0' });
    assert.strictEqual(typeof server.connect, 'function');
    assert.strictEqual(typeof server.close, 'function');
    assert.strictEqual(typeof server.dispatchTestRequest, 'function');
  });

  it('wraps an SDK McpServer reachable via getSdkServer', () => {
    const server = createAdcpServer({ name: 'Test', version: '1.0.0' });
    const sdk = getSdkServer(server);
    assert.ok(sdk, 'getSdkServer should return the underlying McpServer');
    assert.strictEqual(typeof sdk.connect, 'function');
    // Private SDK field we rely on for test dispatch — lock in the contract
    // so a SDK bump that renames it trips this test.
    assert.strictEqual(typeof sdk._registeredTools, 'object');
  });

  it('separates the unversioned default from the supported ceiling across dispatch and discovery', async () => {
    const { z } = require('zod');
    const standardContexts = [];
    const customContexts = [];
    const enhancedContexts = [];
    const accountResolverContexts = [];
    const sessionResolverContexts = [];
    const server = createAdcpServer({
      name: 'Dual-version seller',
      version: '1.0.0',
      adcpVersion: '3.2.1',
      defaultAdcpVersion: '3.1.18',
      capabilities: { supported_versions: ['3.1.18', '3.2.1'] },
      resolveAccountFromAuth: async context => {
        accountResolverContexts.push(context);
        return undefined;
      },
      resolveSessionKey: async context => {
        sessionResolverContexts.push(context);
        return undefined;
      },
      mediaBuy: {
        getProducts: async (_params, ctx) => {
          standardContexts.push({
            version: ctx.servedAdcpVersion,
            descriptor: Object.getOwnPropertyDescriptor(ctx, 'servedAdcpVersion'),
          });
          return { products: [], cache_scope: 'public' };
        },
        listProducts: async () => ({
          outcome: 'listed',
          products: [],
          feed_version: 'feed-1',
          cache_scope: 'public',
        }),
      },
      customTools: {
        version_probe: {
          inputSchema: { adcp_version: z.string().optional() },
          handler: async (_args, extra) => {
            customContexts.push({
              version: extra.servedAdcpVersion,
              descriptor: Object.getOwnPropertyDescriptor(extra, 'servedAdcpVersion'),
            });
            return { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true } };
          },
        },
      },
      responseEnhancer: (_response, context) => enhancedContexts.push(context),
    });

    assert.strictEqual(server.getAdcpVersion(), '3.2.1');
    assert.strictEqual(server.getDefaultAdcpVersion(), '3.1.18');

    const defaultProducts = await callTool(server, 'get_products', {});
    const modernProducts = await callTool(server, 'get_products', { adcp_version: '3.2.1' });
    assert.strictEqual(defaultProducts.adcp_version, '3.1');
    assert.strictEqual(modernProducts.adcp_version, '3.2');
    assert.deepStrictEqual(
      standardContexts.map(context => context.version),
      ['3.1', '3.2']
    );
    assert.ok(standardContexts.every(context => context.descriptor?.writable === false));
    for (const contexts of [accountResolverContexts, sessionResolverContexts]) {
      const getProductsContexts = contexts.filter(context => context.toolName === 'get_products');
      assert.deepStrictEqual(
        getProductsContexts.map(context => context.servedAdcpVersion),
        ['3.1', '3.2']
      );
      assert.ok(
        getProductsContexts.every(
          context => Object.getOwnPropertyDescriptor(context, 'servedAdcpVersion')?.writable === false
        )
      );
    }

    await callTool(server, 'version_probe', {});
    await callTool(server, 'version_probe', { adcp_version: '3.2.1' });
    assert.deepStrictEqual(
      customContexts.map(context => context.version),
      ['3.1', '3.2']
    );
    assert.ok(customContexts.every(context => context.descriptor?.writable === false));

    const defaultCapabilities = await callTool(server, 'get_adcp_capabilities', {});
    const modernCapabilities = await callTool(server, 'get_adcp_capabilities', {
      adcp_version: '3.2.1',
    });
    assert.strictEqual(defaultCapabilities.adcp_version, '3.1');
    assert.strictEqual(defaultCapabilities.media_buy.lifecycle_tools, undefined);
    assert.strictEqual(modernCapabilities.adcp_version, '3.2');
    assert.deepStrictEqual(modernCapabilities.media_buy.lifecycle_tools, ['list_products']);

    const defaultTools = await server.dispatchTestRequest({ method: 'tools/list' });
    const modernTools = await server.dispatchTestRequest({
      method: 'tools/list',
      params: { _meta: { adcp_version: '3.2.1' } },
    });
    assert.strictEqual(defaultTools._meta.adcp_version, '3.1.18');
    assert.ok(defaultTools.tools.some(tool => tool.name === 'get_products'));
    assert.ok(!defaultTools.tools.some(tool => tool.name === 'list_products'));
    assert.strictEqual(modernTools._meta.adcp_version, '3.2.1');
    assert.ok(modernTools.tools.some(tool => tool.name === 'list_products'));
    assert.ok(!modernTools.tools.some(tool => tool.name === 'get_products'));

    assert.ok(enhancedContexts.some(context => context.toolName === 'get_products'));
    assert.ok(enhancedContexts.some(context => context.toolName === 'version_probe'));
    assert.ok(enhancedContexts.some(context => context.toolName === 'get_adcp_capabilities'));
    assert.ok(enhancedContexts.every(Object.isFrozen));
  });

  it('selects only exact prereleases and never downshifts a stable pin to a preview', async t => {
    // SDK 17 pins 3.3.0 GA, so the preview is a relabelled external schema root.
    const { SYNTHETIC_PREVIEW_PIN, registerSyntheticPreviewRoot } = require('./helpers/synthetic-preview-root.js');
    t.after(registerSyntheticPreviewRoot(SYNTHETIC_PREVIEW_PIN));
    const preview = SYNTHETIC_PREVIEW_PIN;
    const previewWire = toReleasePrecisionVersion(preview);
    const otherPreview = preview.replace(/(\d+)$/, (_, n) => String(Number(n) + 1));
    const otherPatch = preview.replace(/\.0-/, '.1-');
    const seen = [];
    const server = createAdcpServer({
      name: 'Preview seller',
      version: '1.0.0',
      adcpVersion: preview,
      defaultAdcpVersion: '3.2.1',
      capabilities: { supported_versions: ['3.1.18', '3.2.1', preview] },
      mediaBuy: {
        getProducts: async (_params, ctx) => {
          seen.push(ctx.servedAdcpVersion);
          return { products: [], cache_scope: 'public' };
        },
      },
    });
    for (const [pin, expected] of [
      [preview, previewWire],
      ['3.3', '3.2'],
      ['3.4', '3.2'],
      [undefined, '3.2'],
    ]) {
      const args = pin ? { adcp_version: pin } : {};
      for (const result of [
        await callToolRaw(server, 'get_products', args),
        await server.invoke({ toolName: 'get_products', args }),
      ]) {
        assert.notEqual(result.isError, true, JSON.stringify(result));
        assert.equal(result.structuredContent.adcp_version, expected);
        assert.deepEqual(result.structuredContent.products, []);
      }
      for (const params of [{ adcp_version: pin }, { _meta: { adcp_version: pin } }]) {
        const listed = await server.dispatchTestRequest({ method: 'tools/list', params });
        const advertised = expected === '3.2' ? '3.2.1' : preview;
        assert.equal(listed._meta.adcp_version, advertised);
        assert.equal(listed.tools.find(tool => tool.name === 'get_products')._meta.adcp_version, advertised);
      }
    }
    assert.deepEqual(seen, [previewWire, previewWire, '3.2', '3.2', '3.2', '3.2', '3.2', '3.2']);
    for (const pin of [otherPreview, otherPatch]) {
      const result = await callToolRaw(server, 'get_products', { adcp_version: pin });
      assert.equal(result.structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED');
      const listed = await server.dispatchTestRequest({
        method: 'tools/list',
        params: { _meta: { adcp_version: pin } },
      });
      assert.equal(listed._meta.adcp_version, '3.2.1');
    }
    const previewOnly = createAdcpServer({
      name: 'Preview only',
      version: '1.0.0',
      adcpVersion: preview,
      capabilities: { supported_versions: [preview] },
      mediaBuy: { getProducts: async () => ({ products: [] }) },
    });
    const unavailable = await callToolRaw(previewOnly, 'get_products', { adcp_version: '3.4' });
    assert.equal(unavailable.structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED');
    await assert.rejects(
      previewOnly.dispatchTestRequest({ method: 'tools/list', params: { _meta: { adcp_version: '3.4' } } }),
      /VERSION_UNSUPPORTED/
    );
  });

  it('derives supported releases without a bundled preview the seller did not configure (#3597)', async () => {
    // A seller can enable a preview that the SDK does not bundle by
    // registering its schema root. Without `supported_versions`, the derived
    // window must hold that preview and the stable releases, never a
    // different preview the SDK happens to package.
    const preview = '3.99.0-beta.0';
    const previewWire = toReleasePrecisionVersion(preview);
    const sdkPreviews = COMPATIBLE_ADCP_VERSIONS.filter(version => /^\d+\.\d+(\.\d+)?-/.test(version));
    const root = mkdtempSync(path.join(os.tmpdir(), 'adcp-external-preview-'));
    const domain = path.join(root, 'bundled', 'media-buy');
    mkdirSync(domain, { recursive: true });
    writeFileSync(path.join(root, 'index.json'), JSON.stringify({ adcp_version: preview }));
    writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ tools: { get_products: {} } }));
    for (const kind of ['request', 'response']) {
      writeFileSync(
        path.join(domain, `get-products-${kind}.json`),
        JSON.stringify({
          $id: `https://adcontextprotocol.org/schemas/${preview}/media-buy/get-products-${kind}.json`,
          type: 'object',
        })
      );
    }
    registerExternalSchemaRoot(preview, root);
    try {
      for (const capabilities of [undefined, { major_versions: [3] }, { supported_versions: ['3', previewWire] }]) {
        const server = createAdcpServer({
          name: 'External preview seller',
          version: '1.0.0',
          adcpVersion: preview,
          ...(capabilities && { capabilities }),
          mediaBuy: { getProducts: async () => ({ products: [] }) },
        });
        const label = JSON.stringify(capabilities ?? null);
        const caps = await callTool(server, 'get_adcp_capabilities', { adcp_version: '3.2' });
        if (capabilities?.supported_versions === undefined) {
          assert.deepEqual(
            caps.adcp.supported_versions.filter(version => version.includes('-')),
            [previewWire],
            `${label}: advertised ${JSON.stringify(caps.adcp.supported_versions)}`
          );
        }
        for (const pin of sdkPreviews) {
          const result = await callTool(server, 'get_products', { adcp_version: toReleasePrecisionVersion(pin) });
          assert.equal(
            result.adcp_error?.code,
            'VERSION_UNSUPPORTED',
            `${label}: ${pin} served ${result.adcp_version}`
          );
        }
        for (const [pin, expected] of [
          ['3.2', '3.2'],
          [previewWire, previewWire],
        ]) {
          const result = await callTool(server, 'get_products', { adcp_version: pin });
          assert.equal(result.adcp_version, expected, `${label}: ${pin}`);
        }
        const stable = await callTool(server, 'get_products', { adcp_version: '3.99' });
        assert.match(stable.adcp_version, /^3\.\d+$/, `${label}: 3.99 served ${stable.adcp_version}`);
      }
    } finally {
      unregisterExternalSchemaRoot(preview);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects an unadvertised or newer defaultAdcpVersion at construction', () => {
    assert.throws(
      () =>
        createAdcpServer({
          name: 'Bad default',
          version: '1.0.0',
          adcpVersion: '3.2.1',
          defaultAdcpVersion: '3.1.18',
          capabilities: { supported_versions: ['3.2.1'] },
        }),
      /defaultAdcpVersion .*must be present/
    );
    assert.throws(
      () =>
        createAdcpServer({
          name: 'Newer default',
          version: '1.0.0',
          adcpVersion: '3.1.18',
          defaultAdcpVersion: '3.2.1',
        }),
      /defaultAdcpVersion .*must not be newer/
    );
  });

  it('applies per-tool version ranges consistently to discovery, dispatch, and capabilities', async () => {
    const calls = [];
    const server = createAdcpServer({
      name: 'Mixed-version seller',
      version: '1.0.0',
      adcpVersion: '3.1.18',
      mcpToolProfile: 'all',
      capabilities: {
        supported_versions: ['3.0.25', '3.1.18'],
        specialisms: [
          'signal-marketplace',
          'governance-spend-authority',
          'governance-delivery-monitor',
          'measurement-verification',
        ],
      },
      toolVersions: {
        get_signals: { min: '3.1' },
        create_property_list: { min: '3.1' },
      },
      mediaBuy: {
        getProducts: async params => {
          calls.push(`products:${params.adcp_version}`);
          return { products: [], cache_scope: 'public' };
        },
      },
      signals: {
        getSignals: async params => {
          calls.push(`signals:${params.adcp_version}`);
          return { signals: [] };
        },
      },
      governance: {
        createPropertyList: async params => {
          calls.push(`property-list:${params.adcp_version}`);
          return { property_list_id: 'properties-1' };
        },
      },
    });

    const list30 = await server.dispatchTestRequest({
      method: 'tools/list',
      params: { _meta: { adcp_version: '3.0.25' } },
    });
    assert.ok(list30.tools.some(tool => tool.name === 'get_products'));
    assert.ok(!list30.tools.some(tool => tool.name === 'get_signals'));

    const products30 = await callTool(server, 'get_products', { adcp_version: '3.0.25' });
    assert.strictEqual(products30.adcp_error, undefined);
    const signals30 = await callTool(server, 'get_signals', { adcp_version: '3.0.25' });
    assert.strictEqual(signals30.adcp_error.code, 'VERSION_UNSUPPORTED');
    assert.deepStrictEqual(signals30.adcp_error.details.supported_versions, ['3.1.18']);
    assert.deepStrictEqual(calls, ['products:3.0.25'], 'unavailable signals handler must not run');

    const capabilities30 = await callTool(server, 'get_adcp_capabilities', { adcp_version: '3.0.25' });
    assert.deepStrictEqual(capabilities30.supported_protocols, ['media_buy']);
    assert.strictEqual(capabilities30.signals, undefined);
    assert.strictEqual(capabilities30.governance, undefined);
    assert.deepStrictEqual(capabilities30.specialisms, []);

    const list31 = await server.dispatchTestRequest({
      method: 'tools/list',
      params: { _meta: { adcp_version: '3.1.18' } },
    });
    assert.ok(list31.tools.some(tool => tool.name === 'get_products'));
    assert.ok(list31.tools.some(tool => tool.name === 'get_signals'));
    const signals31 = await callTool(server, 'get_signals', { adcp_version: '3.1.18' });
    assert.strictEqual(signals31.adcp_error, undefined);
    assert.deepStrictEqual(calls, ['products:3.0.25', 'signals:3.1.18']);
    const capabilities31 = await callTool(server, 'get_adcp_capabilities', { adcp_version: '3.1.18' });
    assert.deepStrictEqual(capabilities31.specialisms, [
      'signal-marketplace',
      'governance-spend-authority',
      'governance-delivery-monitor',
      'measurement-verification',
    ]);
  });

  it('rejects invalid and unknown per-tool version configuration at construction', () => {
    assert.throws(
      () =>
        createAdcpServer({
          name: 'Bad range',
          version: '1.0.0',
          toolVersions: { get_products: { min: '3.1', max: '3.0' } },
          mediaBuy: { getProducts: async () => ({ products: [] }) },
        }),
      /min must not be newer than max/
    );
    assert.throws(
      () =>
        createAdcpServer({
          name: 'Unknown tool',
          version: '1.0.0',
          toolVersions: { get_singals: { min: '3.1' } },
          signals: { getSignals: async () => ({ signals: [] }) },
        }),
      /does not name a registered tool/
    );
    assert.throws(
      () =>
        createAdcpServer({
          name: 'No overlap',
          version: '1.0.0',
          adcpVersion: '3.1.18',
          capabilities: { supported_versions: ['3.1.18'] },
          toolVersions: { get_products: { min: '4.0' } },
          mediaBuy: { getProducts: async () => ({ products: [] }) },
        }),
      /get_products range.*does not overlap.*3\.1\.18/
    );
  });

  it('rejects an invalid structured-content fallback policy at construction', () => {
    assert.throws(
      () =>
        createAdcpServer({
          name: 'Bad fallback',
          version: '1.0.0',
          structuredContentTextFallback: 'sometimes',
        }),
      /structuredContentTextFallback must be/
    );
  });

  it('removes a sales specialism when its baseline discovery tool is unavailable', async () => {
    const server = createAdcpServer({
      name: 'Partially versioned sales seller',
      version: '1.0.0',
      adcpVersion: '3.1.18',
      capabilities: {
        supported_versions: ['3.0.25', '3.1.18'],
        specialisms: ['sales-non-guaranteed'],
      },
      toolVersions: { get_products: { min: '3.1' } },
      mediaBuy: {
        getProducts: async () => ({ products: [], cache_scope: 'public' }),
        createMediaBuy: async () => ({ media_buy_id: 'mb-1' }),
      },
    });
    const capabilities30 = await callTool(server, 'get_adcp_capabilities', { adcp_version: '3.0.25' });
    assert.ok(capabilities30.supported_protocols.includes('media_buy'));
    assert.deepStrictEqual(capabilities30.specialisms, []);
    const capabilities31 = await callTool(server, 'get_adcp_capabilities', { adcp_version: '3.1.18' });
    assert.deepStrictEqual(capabilities31.specialisms, ['sales-non-guaranteed']);
  });

  describe('a social seller that limits get_products to an older release', () => {
    const social = (config = {}) =>
      createAdcpServer({
        name: 'Social seller',
        version: '1.0.0',
        adcpVersion: '3.3.7',
        capabilities: { supported_versions: ['3.1', '3.3'], specialisms: ['sales-social', 'sales-non-guaranteed'] },
        toolVersions: { get_products: { max: '3.1' } },
        mediaBuy: {
          getProducts: async () => ({ products: [], cache_scope: 'public' }),
          syncCreatives: async () => ({ creatives: [] }),
        },
        ...config,
      });
    const capabilitiesAt = (server, adcp_version) => callTool(server, 'get_adcp_capabilities', { adcp_version });

    it('keeps sales-social and media_buy in newer releases, because it still takes creatives', async () => {
      const server = social();
      const older = await capabilitiesAt(server, '3.1');
      assert.deepStrictEqual(older.supported_protocols, ['media_buy']);
      assert.deepStrictEqual(older.specialisms, ['sales-social', 'sales-non-guaranteed']);
      const newer = await capabilitiesAt(server, '3.3');
      assert.deepStrictEqual(newer.supported_protocols, ['media_buy']);
      assert.ok(newer.media_buy);
      assert.deepStrictEqual(newer.specialisms, ['sales-social']);
    });

    it('loses both in a release that serves none of its media-buy tools', async () => {
      const server = social({ toolVersions: { get_products: { max: '3.1' }, sync_creatives: { max: '3.1' } } });
      const newer = await capabilitiesAt(server, '3.3');
      assert.deepStrictEqual(newer.supported_protocols, []);
      assert.strictEqual(newer.media_buy, undefined);
      assert.deepStrictEqual(newer.specialisms, []);
    });

    for (const handler of ['syncAudiences', 'syncEventSources', 'logEvent', 'syncCatalogs']) {
      it(`keeps both for a seller that takes no creatives but serves ${handler}`, async () => {
        const server = social({
          mediaBuy: { getProducts: async () => ({ products: [], cache_scope: 'public' }) },
          eventTracking: { [handler]: async () => ({}) },
        });
        const newer = await capabilitiesAt(server, '3.3');
        assert.deepStrictEqual(newer.supported_protocols, ['media_buy']);
        assert.deepStrictEqual(newer.specialisms, ['sales-social']);
      });
    }

    it('claims its other sales specialisms only in releases where it serves a buying tool', async () => {
      const server = social({
        capabilities: {
          supported_versions: ['3.0', '3.1', '3.2', '3.3'],
          specialisms: ['sales-social', 'sales-non-guaranteed', 'sales-guaranteed'],
        },
        toolVersions: undefined,
        mediaBuy: {
          listProducts: async () => ({ outcome: 'listed', products: [], feed_version: 'feed-1' }),
          buyProducts: async () => ({ outcome: 'rejected', reason: 'fixture' }),
          syncCreatives: async () => ({ creatives: [] }),
        },
      });
      for (const [release, others] of [
        ['3.0', []],
        ['3.1', []],
        ['3.2', ['sales-non-guaranteed', 'sales-guaranteed']],
        ['3.3', ['sales-non-guaranteed', 'sales-guaranteed']],
      ]) {
        const capabilities = await capabilitiesAt(server, release);
        assert.deepStrictEqual(capabilities.supported_protocols, ['media_buy'], release);
        assert.deepStrictEqual(capabilities.specialisms, ['sales-social', ...others], release);
      }
    });

    it('does not keep media_buy for a seller that claims no social specialism', async () => {
      const server = social({
        capabilities: { supported_versions: ['3.1', '3.3'], specialisms: ['sales-non-guaranteed'] },
      });
      const newer = await capabilitiesAt(server, '3.3');
      assert.deepStrictEqual(newer.supported_protocols, []);
      assert.deepStrictEqual(newer.specialisms, []);
    });
  });

  describe('a seller that limits get_products to an older release', () => {
    const specialisms = ['sales-non-guaranteed', 'sales-guaranteed'];
    const seller = (mediaBuy, toolVersions = {}) =>
      createAdcpServer({
        name: 'Seller of both task sets',
        version: '1.0.0',
        adcpVersion: '3.3.7',
        capabilities: { supported_versions: ['3.0', '3.1', '3.2', '3.3'], specialisms },
        toolVersions: { get_products: { max: '3.1' }, ...toolVersions },
        mediaBuy: {
          getProducts: async () => ({ products: [], cache_scope: 'public' }),
          getMediaBuys: async () => ({ media_buys: [] }),
          ...mediaBuy,
        },
      });
    const specialismsAt = async (server, adcp_version) => {
      const capabilities = await callTool(server, 'get_adcp_capabilities', { adcp_version });
      assert.ok(capabilities.supported_protocols.includes('media_buy'));
      return capabilities.specialisms;
    };
    const listProducts = async () => ({ outcome: 'listed', products: [], feed_version: 'feed-1' });
    const requestProposals = async () => ({ outcome: 'rejected', reason: 'fixture' });

    for (const [name, handlers] of [
      ['list_products', { listProducts }],
      ['request_proposals', { requestProposals }],
    ]) {
      it(`keeps its sales specialisms in newer releases when it serves ${name}`, async () => {
        const server = seller(handlers);
        for (const release of ['3.1', '3.2', '3.3']) {
          assert.deepStrictEqual(await specialismsAt(server, release), specialisms, release);
        }
      });
    }

    it('loses them in newer releases when it serves no other way to find products', async () => {
      const server = seller({});
      assert.deepStrictEqual(await specialismsAt(server, '3.1'), specialisms);
      assert.deepStrictEqual(await specialismsAt(server, '3.3'), []);
    });

    it('loses them in a release that serves neither get_products nor its replacement', async () => {
      const server = seller({ listProducts }, { get_products: { min: '3.1', max: '3.1' } });
      assert.deepStrictEqual(await specialismsAt(server, '3.0'), []);
      assert.deepStrictEqual(await specialismsAt(server, '3.1'), specialisms);
      assert.deepStrictEqual(await specialismsAt(server, '3.3'), specialisms);
    });
  });

  describe('a seller that limits get_products to 3.x', () => {
    const specialisms = ['sales-non-guaranteed', 'sales-guaranteed'];
    const seller = (mediaBuy, toolVersions = {}) =>
      createAdcpServer({
        name: 'Seller of both task sets',
        version: '1.0.0',
        adcpVersion: '4.0.0-beta.1',
        capabilities: { supported_versions: ['3.1.18', '3.3.7', '4.0.0-beta.1'], specialisms },
        toolVersions: { get_products: { max: '3.3' }, ...toolVersions },
        mediaBuy: {
          getProducts: async () => ({ products: [], cache_scope: 'public' }),
          getMediaBuys: async () => ({ media_buys: [] }),
          ...mediaBuy,
        },
      });
    const specialismsAt = async (server, adcp_version) => {
      const capabilities = await callTool(server, 'get_adcp_capabilities', { adcp_version });
      assert.ok(capabilities.supported_protocols.includes('media_buy'));
      return capabilities.specialisms;
    };
    const listProducts = async () => ({ outcome: 'listed', products: [], feed_version: 'feed-1' });
    const requestProposals = async () => ({ outcome: 'rejected', reason: 'fixture' });

    for (const [name, handlers] of [
      ['list_products', { listProducts }],
      ['request_proposals', { requestProposals }],
    ]) {
      it(`keeps its sales specialisms in 4.0 when it serves ${name}`, async () => {
        const server = seller(handlers);
        for (const release of ['3.1', '3.3', '4.0-beta.1']) {
          assert.deepStrictEqual(await specialismsAt(server, release), specialisms, release);
        }
      });
    }

    it('loses them in 4.0 when it serves no other way to find products', async () => {
      const server = seller({});
      assert.deepStrictEqual(await specialismsAt(server, '3.3'), specialisms);
      assert.deepStrictEqual(await specialismsAt(server, '4.0-beta.1'), []);
    });

    it('loses them in a release that serves neither get_products nor its replacement', async () => {
      const server = seller({ listProducts }, { get_products: { min: '3.3' } });
      assert.deepStrictEqual(await specialismsAt(server, '3.1'), []);
      assert.deepStrictEqual(await specialismsAt(server, '3.3'), specialisms);
    });
  });

  describe('MCP media-buy tool profile', () => {
    const compactHandlers = {
      listProducts: async () => ({ outcome: 'listed', products: [], feed_version: 'feed-1', cache_scope: 'public' }),
      requestProposals: async () => ({ outcome: 'rejected', reason: 'fixture' }),
      declineProposals: async () => ({ results: [] }),
      buyProducts: async () => ({ media_buy_id: 'mb-compact' }),
      acceptProposal: async () => ({ media_buy_id: 'mb-proposal' }),
      controlMediaBuy: async () => ({ media_buy_id: 'mb-control', revision: 2 }),
    };

    it('projects classic tools/list profile, schemas, and metadata to the requested legacy release', async () => {
      const server = createAdcpServer({
        name: 'Profile projection seller',
        version: '1.0.0',
        adcpVersion: '3.2.1',
        capabilities: { supported_versions: ['3.1.18', '3.2.1'] },
        mediaBuy: {
          ...compactHandlers,
          getProducts: async () => ({ products: [], cache_scope: 'public' }),
          createMediaBuy: async () => ({ media_buy_id: 'mb-legacy' }),
        },
      });
      const listed = await server.dispatchTestRequest({
        method: 'tools/list',
        params: { _meta: { adcp_version: '3.1.18' } },
      });
      const names = listed.tools.map(tool => tool.name);
      assert.ok(names.includes('get_products'));
      assert.ok(names.includes('create_media_buy'));
      assert.ok(!names.includes('list_products'));
      assert.ok(!names.includes('buy_products'));
      assert.equal(listed._meta.adcp_version, '3.1.18');
      assert.equal(listed._meta.adcp_profile, 'all');
    });

    it('stays exactly aligned with the primary AdCP media-buy manifest', () => {
      const manifest = JSON.parse(
        readFileSync('schemas/cache/latest/mcp/2026-07-28/profiles/media-buy/manifest.json', 'utf8')
      );
      assert.deepStrictEqual([...MEDIA_BUY_MCP_TOOL_PROFILE], manifest.filters.include_tools);
    });

    it('advertises the active 3.2 profile by default while legacy aliases remain callable', async () => {
      const legacyCalls = [];
      const server = createAdcpServer({
        name: 'Profile seller',
        version: '1.0.0',
        adcpVersion: '3.2.1',
        capabilities: { supported_versions: ['3.0.25', '3.1.18', '3.2.1'] },
        mediaBuy: {
          ...compactHandlers,
          getProducts: async params => {
            legacyCalls.push(params.adcp_version);
            return { products: [], cache_scope: 'public' };
          },
          createMediaBuy: async () => ({ media_buy_id: 'mb-legacy', packages: [] }),
          updateMediaBuy: async () => ({ media_buy_id: 'mb-legacy', packages: [] }),
          getMediaBuys: async () => ({ media_buys: [] }),
          getMediaBuyDelivery: async () => ({ media_buy_deliveries: [] }),
        },
        creative: {
          buildCreative: async () => ({ creative_manifest: { manifest_id: 'mf-1', assets: [] } }),
        },
      });

      const listed = await server.dispatchTestRequest({ method: 'tools/list' });
      const names = listed.tools.map(tool => tool.name);
      for (const compact of [
        'list_products',
        'request_proposals',
        'decline_proposals',
        'buy_products',
        'accept_proposal',
        'control_media_buy',
      ]) {
        assert.ok(names.includes(compact), `${compact} should be advertised`);
      }
      assert.ok(names.includes('get_media_buys'));
      assert.ok(names.includes('get_media_buy_delivery'));
      assert.ok(names.includes('get_adcp_capabilities'));
      assert.ok(!names.includes('get_products'), 'deprecated discovery alias should not be advertised');
      assert.ok(!names.includes('create_media_buy'), 'deprecated create alias should not be advertised');
      assert.ok(!names.includes('update_media_buy'), 'deprecated update alias should not be advertised');
      assert.ok(!names.includes('build_creative'), 'creative-builder tools are outside the media-buy role profile');
      assert.deepStrictEqual(listed._meta, {
        adcp_version: '3.2.1',
        adcp_profile: 'media-buy',
      });
      assert.strictEqual(listed.tools[0]._meta.adcp_version, '3.2.1');
      const requestProposalsTool = listed.tools.find(tool => tool.name === 'request_proposals');
      const officialRequestSchema = JSON.parse(
        readFileSync(
          'schemas/cache/3.2.8/mcp/2026-07-28/profiles/media-buy/media-buy/request-proposals-request.json',
          'utf8'
        )
      );
      assert.deepStrictEqual(requestProposalsTool.inputSchema, officialRequestSchema);
      assert.strictEqual(requestProposalsTool.outputSchema, undefined);

      // Discovery is compact, but an already-integrated 3.1 or 3.0 buyer can
      // still call the legacy name and negotiate its own validation bundle.
      for (const adcp_version of ['3.1.18', '3.0.25']) {
        const result = await callToolRaw(server, 'get_products', {
          adcp_version,
          buying_mode: 'wholesale',
        });
        assert.notStrictEqual(result.isError, true, JSON.stringify(result.structuredContent));
      }
      assert.deepStrictEqual(legacyCalls, ['3.1.18', '3.0.25']);
    });

    for (const adcpVersion of ['3.1.18', '3.0.25']) {
      it(`advertises the legacy lifecycle, not 3.2 handlers, when pinned to ${adcpVersion}`, async () => {
        const server = createAdcpServer({
          name: 'Legacy profile seller',
          version: '1.0.0',
          adcpVersion,
          mediaBuy: {
            ...compactHandlers,
            getProducts: async () => ({ products: [], cache_scope: 'public' }),
            createMediaBuy: async () => ({ media_buy_id: 'mb-legacy', packages: [] }),
            updateMediaBuy: async () => ({ media_buy_id: 'mb-legacy', packages: [] }),
          },
        });
        const listed = await server.dispatchTestRequest({ method: 'tools/list' });
        const names = listed.tools.map(tool => tool.name);
        assert.ok(names.includes('get_products'));
        assert.ok(names.includes('create_media_buy'));
        assert.ok(names.includes('update_media_buy'));
        assert.ok(!names.includes('list_products'));
        assert.ok(!names.includes('request_proposals'));
        assert.ok(!names.includes('buy_products'));
        assert.strictEqual(listed._meta.adcp_version, adcpVersion);
        assert.strictEqual(listed._meta.adcp_profile, 'all');
      });
    }

    it('supports opting into the complete registered surface for migration diagnostics', async () => {
      const server = createAdcpServer({
        name: 'Migration seller',
        version: '1.0.0',
        adcpVersion: '3.2.1',
        mcpToolProfile: 'all',
        mediaBuy: {
          ...compactHandlers,
          getProducts: async () => ({ products: [], cache_scope: 'public' }),
        },
      });
      const listed = await server.dispatchTestRequest({ method: 'tools/list' });
      const names = listed.tools.map(tool => tool.name);
      assert.ok(names.includes('list_products'));
      assert.ok(names.includes('get_products'));
      assert.strictEqual(listed._meta.adcp_profile, 'all');
    });
  });

  it('dispatchTestRequest routes tools/call through the registered handler', async () => {
    let sawParams;
    const server = createAdcpServer({
      name: 'Test',
      version: '1.0.0',
      mediaBuy: {
        getProducts: async params => {
          sawParams = params;
          return { products: [] };
        },
      },
    });
    const result = await server.dispatchTestRequest({
      method: 'tools/call',
      params: { name: 'get_products', arguments: { brief: 'premium' } },
    });
    assert.deepStrictEqual(sawParams, { brief: 'premium' });
    assert.ok(result.content, 'CallToolResult should carry content');
    assert.ok(result.structuredContent, 'CallToolResult should carry structuredContent');
    assert.strictEqual(result.content[0].text, 'Found 0 products');
    assert.strictEqual(mirroredBlocks(result).length, 1);
    assert.strictEqual(mirroredBlocks(result)[0].text, JSON.stringify(result.structuredContent));
  });

  it('preserves the human summary and appends one final structured-content fallback', async () => {
    const server = createAdcpServer({
      name: 'Test',
      version: '1.0.0',
      responseEnhancer: response => {
        response.structuredContent.enhanced = true;
      },
      mediaBuy: {
        getProducts: async () => ({
          products: [
            {
              product_id: 'p1',
              name: 'CTV package',
              pricing_options: [{ pricing_model: 'cpm', rate: 12, currency: 'USD' }],
            },
          ],
          cache_scope: 'public',
        }),
      },
    });

    const result = await callToolRaw(server, 'get_products', {});
    const serialized = JSON.stringify(result.structuredContent);

    assert.strictEqual(result.content[0].text, 'Found 1 products');
    assert.strictEqual(result.content.filter(block => block.text === serialized).length, 1);
    assert.strictEqual(mirroredBlocks(result).length, 1);
    assert.strictEqual(JSON.parse(result.content.at(-1).text).products[0].name, 'CTV package');
    assert.strictEqual(JSON.parse(result.content.at(-1).text).enhanced, true);
  });

  it('supports deployment and per-client opt-out without changing the canonical summary', async () => {
    const contexts = [];
    const server = createAdcpServer({
      name: 'Test',
      version: '1.0.0',
      adcpVersion: '3.1.18',
      structuredContentTextFallback: context => {
        contexts.push(context);
        return context.clientInfo?.name !== 'capable-host';
      },
      mediaBuy: { getProducts: async () => ({ products: [], cache_scope: 'public' }) },
    });

    const capable = await callToolRaw(
      server,
      'get_products',
      {},
      {
        responseContext: {
          transport: 'mcp',
          clientInfo: { name: 'capable-host', version: '1.0.0' },
          clientCapabilities: { experimental: { structuredResults: true } },
        },
      }
    );
    const unknown = await callToolRaw(server, 'get_products', {});
    const direct = await server.invoke({ toolName: 'get_products', args: {} });

    assert.strictEqual(capable.content[0].text, 'Found 0 products');
    assert.strictEqual(mirroredBlocks(capable).length, 0);
    assert.strictEqual(mirroredBlocks(unknown).length, 1, 'unknown client should follow the fail-safe predicate path');
    assert.strictEqual(mirroredBlocks(direct).length, 1, 'direct embedding without client facts should fail safe');
    assert.deepStrictEqual(contexts[0], {
      transport: 'mcp',
      clientInfo: { name: 'capable-host', version: '1.0.0' },
      clientCapabilities: { experimental: { structuredResults: true } },
    });
    assert.strictEqual(contexts.length, 1, 'unknown clients should mirror without invoking the deployment predicate');

    const never = createAdcpServer({
      name: 'Test',
      version: '1.0.0',
      adcpVersion: '3.1.18',
      structuredContentTextFallback: 'never',
      mediaBuy: { getProducts: async () => ({ products: [], cache_scope: 'public' }) },
    });
    assert.strictEqual(mirroredBlocks(await callToolRaw(never, 'get_products', {})).length, 0);
  });

  it('deduplicates an adopter-authored exact JSON fallback and fails safe when a predicate throws', async () => {
    const exact = createAdcpServer({
      name: 'Test',
      version: '1.0.0',
      adcpVersion: '3.1.18',
      responseEnhancer: response => {
        response.content.push({ type: 'text', text: JSON.stringify(response.structuredContent) });
      },
      mediaBuy: { getProducts: async () => ({ products: [], cache_scope: 'public' }) },
    });
    const exactResult = await callToolRaw(exact, 'get_products', {});
    const serialized = JSON.stringify(exactResult.structuredContent);
    assert.strictEqual(exactResult.content.filter(block => block.text === serialized).length, 1);
    assert.strictEqual(mirroredBlocks(exactResult).length, 0, 'adopter-authored blocks must not be relabeled');

    const throwing = createAdcpServer({
      name: 'Test',
      version: '1.0.0',
      adcpVersion: '3.1.18',
      structuredContentTextFallback: () => {
        throw new Error('bad deployment predicate');
      },
      mediaBuy: { getProducts: async () => ({ products: [], cache_scope: 'public' }) },
    });
    const throwingResult = await callToolRaw(
      throwing,
      'get_products',
      {},
      {
        responseContext: {
          transport: 'mcp',
          clientInfo: { name: 'known-host', version: '1.0.0' },
        },
      }
    );
    assert.strictEqual(mirroredBlocks(throwingResult).length, 1);
  });

  it('passes negotiated legacy MCP client facts to the transport-edge predicate', async () => {
    const contexts = [];
    const server = createAdcpServer({
      name: 'Test',
      version: '1.0.0',
      adcpVersion: '3.1.18',
      structuredContentTextFallback: context => {
        contexts.push(context);
        return false;
      },
      mediaBuy: { getProducts: async () => ({ products: [], cache_scope: 'public' }) },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client(
      { name: 'legacy-capable-host', version: '2.3.4' },
      { capabilities: { experimental: { structuredResults: {} } } }
    );
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({ name: 'get_products', arguments: {} });
      assert.strictEqual(mirroredBlocks(result).length, 0);
      assert.strictEqual(contexts.at(-1).transport, 'mcp');
      assert.strictEqual(contexts.at(-1).clientInfo.name, 'legacy-capable-host');
      assert.strictEqual(contexts.at(-1).clientInfo.version, '2.3.4');
      assert.deepStrictEqual(contexts.at(-1).clientCapabilities.experimental, { structuredResults: {} });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('dispatchTestRequest throws for unknown tools and methods', async () => {
    const server = createAdcpServer({ name: 'Test', version: '1.0.0' });
    await assert.rejects(
      () => server.dispatchTestRequest({ method: 'tools/call', params: { name: 'nope' } }),
      /tool "nope" is not registered/
    );
    await assert.rejects(
      () => server.dispatchTestRequest({ method: 'made/up' }),
      /no handler registered for method "made\/up"/
    );
  });

  describe('domain grouping', () => {
    it('registers mediaBuy tools under correct MCP tool names', () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
          createMediaBuy: async () => ({ media_buy_id: 'mb1', packages: [] }),
          syncReportingStatus: async () => ({ status: 'completed', results: [] }),
        },
      });
      const tools = registeredTools(server);
      assert.ok(tools.includes('get_products'));
      assert.ok(tools.includes('create_media_buy'));
      assert.ok(tools.includes('sync_reporting_status'));
      assert.ok(tools.includes('get_adcp_capabilities'));
    });

    it('dispatches mixed-validity reporting status batches for per-item handling in strict mode', async () => {
      let received;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { requests: 'strict' },
        idempotency: 'disabled',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          syncReportingStatus: async params => {
            received = params;
            return {
              status: 'completed',
              results: params.statuses.map(status => ({
                result: 'failed',
                reporting_status_id: status.reporting_status_id,
                errors: [{ code: 'VALIDATION_ERROR', message: 'Item validation failed' }],
              })),
            };
          },
        },
      });
      const response = await callTool(server, 'sync_reporting_status', {
        account: { account_id: 'account-reporting-status' },
        idempotency_key: 'reporting-status-mixed-batch-0001',
        statuses: [
          { reporting_status_id: 'reporting-status-valid-0001' },
          { reporting_status_id: 'reporting-status-invalid-0001', delivery_config_version: 1.5 },
        ],
      });

      assert.equal(received.statuses.length, 2);
      assert.deepStrictEqual(
        response.results.map(result => result.reporting_status_id),
        ['reporting-status-valid-0001', 'reporting-status-invalid-0001']
      );
    });

    it('does not replay reporting status across distinct malformed Unicode payloads', async () => {
      let calls = 0;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { requests: 'strict' },
        idempotency: createIdempotencyStore({ backend: memoryBackend() }),
        resolveIdempotencyPrincipal: () => 'reporting-consumer-1',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          syncReportingStatus: async params => {
            calls += 1;
            return {
              status: 'completed',
              results: params.statuses.map(status => ({
                result: 'failed',
                reporting_status_id: status.reporting_status_id,
                errors: [{ code: 'VALIDATION_ERROR', message: 'Item validation failed' }],
              })),
            };
          },
        },
      });
      const request = extra => ({
        account: { account_id: 'account-reporting-status' },
        idempotency_key: 'reporting-status-malformed-unicode-0001',
        statuses: [{ reporting_status_id: 'reporting-status-invalid-0001', extra }],
      });

      // The tool refuses a caller with no canonical identity before the
      // idempotency lookup, so this payload-hashing case authenticates.
      const consumer = { authInfo: { clientId: 'reporting-consumer-1' } };

      const first = await callToolRaw(server, 'sync_reporting_status', request('\ud800'), consumer);
      assert.notEqual(first.isError, true);

      const replayed = await callToolRaw(server, 'sync_reporting_status', request('\ud800'), consumer);
      assert.equal(replayed.structuredContent.replayed, true);

      const conflict = await callToolRaw(server, 'sync_reporting_status', request('\ud801'), consumer);
      assert.equal(conflict.isError, true);
      assert.equal(conflict.structuredContent.adcp_error.code, 'IDEMPOTENCY_CONFLICT');
      assert.equal(calls, 1);
    });

    it('keeps the reporting status envelope strict when general request validation is off', async () => {
      let calls = 0;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { requests: 'off' },
        idempotency: 'disabled',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          syncReportingStatus: async () => {
            calls += 1;
            return { status: 'completed', results: [] };
          },
        },
      });
      const base = {
        account: { account_id: 'account-reporting-status' },
        idempotency_key: 'reporting-status-closed-envelope-0001',
        statuses: [{ reporting_status_id: 'reporting-status-valid-0001' }],
      };
      // AdCP 3.3.0-beta.6 opened the envelope (adcp#8866), so undeclared members
      // are valid; type, length and required-member violations still refuse.
      const invalidEnvelopes = [
        { ...base, context: 42 },
        { ...base, ext: 42 },
        { ...base, idempotency_key: 'short' },
        { ...base, account: { brand: { domain: 'buyer.example' } } },
      ];
      for (const request of invalidEnvelopes) {
        const response = await callToolRaw(server, 'sync_reporting_status', request);
        assert.equal(response.isError, true);
        assert.equal(response.structuredContent.adcp_error.code, 'INVALID_REQUEST');
      }
      assert.equal(calls, 0);
    });

    it('honors disabled idempotency for reporting status framework dispatch', async () => {
      let calls = 0;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { requests: 'strict' },
        idempotency: 'disabled',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          syncReportingStatus: async params => {
            calls += 1;
            return {
              status: 'completed',
              results: params.statuses.map(status => ({
                result: 'failed',
                reporting_status_id: status.reporting_status_id,
                errors: [{ code: 'VALIDATION_ERROR', message: 'Item validation failed' }],
              })),
            };
          },
        },
      });
      const response = await callToolRaw(server, 'sync_reporting_status', {
        account: { account_id: 'account-reporting-status' },
        statuses: [{ reporting_status_id: 'reporting-status-valid-0001' }],
      });
      assert.notEqual(response.isError, true);
      assert.equal(calls, 1);
    });

    it('registers signals tools', () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        signals: {
          getSignals: async () => ({ signals: [] }),
        },
      });
      assert.ok(registeredTools(server).includes('get_signals'));
    });

    it('registers creative tools', () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        creative: {
          buildCreative: async () => ({
            creative_manifest: { format_id: { id: 'f1', agent_url: 'https://example.com' } },
          }),
        },
      });
      assert.ok(registeredTools(server).includes('build_creative'));
    });

    it('registers governance tools', () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        governance: {
          checkGovernance: async () => ({ decision: 'approve' }),
        },
      });
      assert.ok(registeredTools(server).includes('check_governance'));
    });

    it('registers account tools', () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        accounts: {
          listAccounts: async () => ({ accounts: [] }),
        },
      });
      assert.ok(registeredTools(server).includes('list_accounts'));
    });

    it('registers and dispatches list_account_changes', async () => {
      let calls = 0;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        accounts: {
          listAccountChanges: async params => {
            calls += 1;
            return {
              changes: [],
              cursor: `cursor:${params.starting_position}`,
              has_more: false,
              available_since: '2026-01-01T00:00:00Z',
              generated_at: '2026-08-28T00:00:00Z',
            };
          },
        },
      });
      assert.ok(registeredTools(server).includes('list_account_changes'));
      const result = await callTool(server, 'list_account_changes', {
        account: { account_id: 'account-1' },
        starting_position: 'latest',
      });
      assert.strictEqual(result.status, 'completed');
      assert.strictEqual(result.cursor, 'cursor:latest');
      assert.deepStrictEqual(result.changes, []);
      assert.strictEqual(calls, 1);

      const invalid = await callTool(server, 'list_account_changes', {
        account: { account_id: 'account-1' },
        cursor: 'checkpoint',
        starting_position: 'earliest',
      });
      assert.strictEqual(invalid.adcp_error.code, 'INVALID_REQUEST');
      assert.strictEqual(invalid.adcp_error.field, 'starting_position');
      assert.strictEqual(calls, 1, 'invalid cursor combination must not reach the adopter handler');
    });

    it('registers sponsored intelligence tools', () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        sponsoredIntelligence: {
          getOffering: async () => ({ offering_id: 'o1' }),
        },
      });
      assert.ok(registeredTools(server).includes('si_get_offering'));
    });

    it('deduplicates shared tools across domains', () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          listCreativeFormats: async () => ({ formats: [] }),
        },
        creative: {
          listCreativeFormats: async () => ({ formats: [] }),
        },
      });
      // Should not throw — second registration is silently skipped
      const count = registeredTools(server).filter(t => t === 'list_creative_formats').length;
      assert.strictEqual(count, 1);
    });
  });

  describe('compact account-selection envelope', () => {
    it('rejects an explicit creative-formats account without an authorizing resolver', async () => {
      let calls = 0;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccountFromAuth: async () => ({ account_id: 'auth-account' }),
        creative: {
          listCreativeFormats: async () => {
            calls++;
            return { formats: [] };
          },
        },
      });
      const explicit = await callToolRaw(server, 'list_creative_formats', {
        account: { account_id: 'other-account' },
      });
      assert.strictEqual(explicit.structuredContent.adcp_error.code, 'ACCOUNT_NOT_FOUND');
      assert.strictEqual(calls, 0);

      await callTool(server, 'list_creative_formats', {});
      assert.strictEqual(calls, 1);
    });

    it('preserves ACCOUNT_NOT_FOUND when a buyer supplies a reference but no resolver is configured', async () => {
      let calls = 0;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        adcpVersion: '3.2.1',
        requireCompactMutationAccountScope: true,
        resolveAccountFromAuth: async () => null,
        mediaBuy: {
          requestProposals: async () => {
            calls += 1;
            return { outcome: 'declined', reason: 'not available' };
          },
        },
      });
      const extra = {
        authInfo: {
          token: 'redacted',
          clientId: 'buyer-1',
          scopes: [],
          credential: { kind: 'api_key', key_id: 'buyer-key-1' },
        },
      };

      const omitted = await callToolRaw(
        server,
        'request_proposals',
        { idempotency_key: 'proposal-omitted-0001', brief: 'test' },
        extra
      );
      assert.strictEqual(omitted.structuredContent.adcp_error.code, 'ACCOUNT_REQUIRED');

      const supplied = await callToolRaw(
        server,
        'request_proposals',
        {
          idempotency_key: 'proposal-supplied-0001',
          brief: 'test',
          account: { account_id: 'missing-account' },
        },
        extra
      );
      assert.strictEqual(supplied.structuredContent.adcp_error.code, 'ACCOUNT_NOT_FOUND');
      assert.strictEqual(supplied.structuredContent.adcp_error.recovery, 'terminal');
      assert.strictEqual(calls, 0);

      for (const missingError of [
        adcpError('ACCOUNT_NOT_FOUND', { message: 'no auth-derived account' }),
        new AdcpError('ACCOUNT_NOT_FOUND', { message: 'no auth-derived account' }),
      ]) {
        const throwingServer = createAdcpServer({
          name: 'Test',
          version: '1.0.0',
          adcpVersion: '3.2.1',
          requireCompactMutationAccountScope: true,
          resolveAccountFromAuth: async () => {
            throw missingError;
          },
          mediaBuy: {
            requestProposals: async () => {
              calls += 1;
              return { outcome: 'declined', reason: 'not available' };
            },
          },
        });
        const unauthenticated = await callToolRaw(throwingServer, 'request_proposals', {
          idempotency_key: `proposal-anonymous-${missingError instanceof Error ? 'class' : 'envelope'}-0001`,
          brief: 'test',
        });
        assert.strictEqual(unauthenticated.structuredContent.adcp_error.code, 'AUTH_MISSING');
      }
      assert.strictEqual(calls, 0);
    });
  });

  describe('caller-scoped reporting receipts', () => {
    it("does not replay one caller's reporting receipt for another on the same account", async () => {
      // An agent registry resolves several callers onto one account. Scoping
      // replay by account alone let caller B's identical request return A's
      // cached response before B's consumer was resolved, so B's receipt was
      // never deposited.
      const { createIdempotencyStore: createStore, memoryBackend: backend } = require('../dist/lib/server/idempotency');
      const callers = [];
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { requests: 'strict' },
        idempotency: createStore({ backend: backend({ sweepIntervalMs: 0 }) }),
        // An agent registry that resolves every caller on this account to the
        // same principal — the shape that made the replay namespace collide.
        resolveSessionKey: () => 'principal-account-shared',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          syncReportingStatus: async (params, ctx) => {
            callers.push(ctx.authInfo?.credential?.key_id ?? ctx.authInfo?.credential?.client_id);
            return {
              status: 'completed',
              results: params.statuses.map(status => ({
                result: 'created',
                reporting_status_id: status.reporting_status_id,
              })),
            };
          },
        },
      });
      const params = {
        account: { account_id: 'account-shared' },
        idempotency_key: 'reporting-status-shared-key-0001',
        statuses: [{ reporting_status_id: 'reporting-status-shared-0001' }],
      };

      for (const key_id of ['consumer-a', 'consumer-b']) {
        const response = await callToolRaw(server, 'sync_reporting_status', params, {
          authInfo: { credential: { kind: 'api_key', key_id } },
        });
        assert.notStrictEqual(response.isError, true, JSON.stringify(response.structuredContent));
      }
      assert.deepStrictEqual(callers, ['consumer-a', 'consumer-b'], 'each caller must reach the handler');

      // OAuth callers carry their identity on credential.client_id, not
      // key_id or a top-level clientId, so that is the field the replay
      // namespace has to read.
      for (const client_id of ['oauth-a', 'oauth-b']) {
        const response = await callToolRaw(server, 'sync_reporting_status', params, {
          authInfo: { credential: { kind: 'oauth', client_id, scopes: [], expires_at: null } },
        });
        assert.notStrictEqual(response.isError, true, JSON.stringify(response.structuredContent));
      }
      assert.strictEqual(callers.length, 4, 'two OAuth callers differing only by client_id must not collide');

      // A caller whose principal cannot be derived at all must be refused
      // before the idempotency lookup: collapsing such callers into one null
      // namespace would serve the first caller's cached response to the next
      // and never record its receipt.
      const anonymous = await callToolRaw(server, 'sync_reporting_status', params);
      assert.strictEqual(anonymous.isError, true);
      assert.strictEqual(anonymous.structuredContent.adcp_error.code, 'AUTH_MISSING');
      assert.strictEqual(callers.length, 4, 'an underivable principal must not reach the handler');

      // The same caller repeating its own key still replays, so the namespace
      // is narrowed by caller rather than simply disabled.
      const replay = await callToolRaw(server, 'sync_reporting_status', params, {
        authInfo: { credential: { kind: 'api_key', key_id: 'consumer-a' } },
      });
      assert.notStrictEqual(replay.isError, true, JSON.stringify(replay.structuredContent));
      assert.strictEqual(callers.length, 4, 'a caller replaying its own key must not re-run');
    });

    it('requires a consumer identity however the idempotency principal is resolved', async () => {
      // `createAdcpServerFromPlatform` always installs a default
      // `resolveIdempotencyPrincipal`, so gating the identity requirement on
      // the resolver being absent disabled it for every platform-built server.
      // That default falls back to sessionKey and then account.id -- shared by
      // every consumer on the account -- and is `undefined` for an anonymous
      // caller, whose request would then be answered from another consumer's
      // cache entry without depositing a receipt.
      const { createIdempotencyStore: createStore, memoryBackend: backend } = require('../dist/lib/server/idempotency');
      let handled = 0;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { requests: 'strict' },
        idempotency: createStore({ backend: backend({ sweepIntervalMs: 0 }) }),
        resolveIdempotencyPrincipal: () => 'shared-platform-principal',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          syncReportingStatus: async params => {
            handled += 1;
            return {
              status: 'completed',
              results: params.statuses.map(status => ({
                result: 'created',
                reporting_status_id: status.reporting_status_id,
              })),
            };
          },
        },
      });
      const params = {
        account: { account_id: 'account-resolver' },
        idempotency_key: 'reporting-status-resolver-key-0001',
        statuses: [{ reporting_status_id: 'reporting-status-resolver-0001' }],
      };

      const anonymous = await callToolRaw(server, 'sync_reporting_status', params);
      assert.strictEqual(anonymous.isError, true);
      assert.strictEqual(anonymous.structuredContent.adcp_error.code, 'AUTH_MISSING');
      assert.strictEqual(handled, 0, 'an underivable consumer must not reach the handler');

      // A real consumer still works, and its own repeat still replays, so the
      // gate narrows rather than disables.
      const caller = { authInfo: { credential: { kind: 'api_key', key_id: 'consumer-a' } } };
      assert.notStrictEqual(
        (await callToolRaw(server, 'sync_reporting_status', params, caller)).isError,
        true,
        'an identified consumer is admitted'
      );
      await callToolRaw(server, 'sync_reporting_status', params, caller);
      assert.strictEqual(handled, 1, 'the same consumer repeating its own key replays');
    });

    it('scopes sync_reporting_receipts replay by authenticated consumer identity', async () => {
      const { createIdempotencyStore: createStore, memoryBackend: backend } = require('../dist/lib/server/idempotency');
      const callers = [];
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { requests: 'strict' },
        idempotency: createStore({ backend: backend({ sweepIntervalMs: 0 }) }),
        resolveIdempotencyPrincipal: () => 'shared-platform-principal',
        resolveSessionKey: ctx => ctx.authInfo?.credential?.key_id,
        resolveReportingConsumerId: ctx => ctx.authInfo?.credential?.key_id,
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          syncReportingReceipts: async (params, ctx) => {
            callers.push(ctx.authInfo.credential.key_id);
            return {
              status: 'completed',
              results: params.adjustment_receipts.map(receipt => ({
                result: 'recorded',
                adjustment_receipt: { ...receipt, received_at: '2026-09-02T01:01:00Z' },
              })),
            };
          },
        },
      });
      const params = {
        account: { account_id: 'account-receipts' },
        idempotency_key: 'reporting-receipts-scope-key-0001',
        adjustment_receipts: [
          {
            reporting_receipt_id: 'adjustment-receipt-scope-0001',
            reporting_adjustment_id: 'adjustment-scope-1',
            adjusts_reporting_revision_id: 'revision-scope-1',
            status: 'accepted',
            observed_adjustment_sha256: 'a'.repeat(64),
            observed_at: '2026-09-02T01:00:00Z',
          },
        ],
      };
      const caller = key_id => ({ authInfo: { credential: { kind: 'api_key', key_id } } });

      for (const key of ['consumer-a', 'consumer-b']) {
        const response = await callToolRaw(server, 'sync_reporting_receipts', params, caller(key));
        assert.notStrictEqual(response.isError, true, JSON.stringify(response.structuredContent));
      }
      await callToolRaw(server, 'sync_reporting_receipts', params, caller('consumer-a'));
      assert.deepStrictEqual(callers, ['consumer-a', 'consumer-b']);

      const anonymous = await callToolRaw(server, 'sync_reporting_receipts', params);
      assert.strictEqual(anonymous.isError, true);
      assert.strictEqual(anonymous.structuredContent.adcp_error.code, 'AUTH_MISSING');
    });

    it('scopes replay by the resolved reporting consumer, not the credential', async () => {
      // Two operator seats inside one buyer agent present the same OAuth
      // client_id and resolve to the same account, but the deployment maps
      // them to different reporting consumers. Keying replay by
      // `oauth:<client_id>` put both in one cache entry, so the second seat
      // was served the first's response and its receipt was never deposited.
      const { createIdempotencyStore: createStore, memoryBackend: backend } = require('../dist/lib/server/idempotency');
      const consumers = [];
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { requests: 'strict' },
        idempotency: createStore({ backend: backend({ sweepIntervalMs: 0 }) }),
        // The identity the receipt handler records under.
        resolveReportingConsumerId: ctx => `consumer-${ctx.authInfo.operator}`,
        // Shared across both seats, exactly as the credential is: only the
        // resolved consumer separates them.
        resolveSessionKey: () => 'shared-oauth-client',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          syncReportingStatus: async (params, ctx) => {
            consumers.push(ctx.authInfo?.operator);
            return {
              status: 'completed',
              results: params.statuses.map(status => ({
                result: 'created',
                reporting_status_id: status.reporting_status_id,
              })),
            };
          },
        },
      });
      const params = {
        account: { account_id: 'account-operator-shared' },
        idempotency_key: 'reporting-status-operator-key-0001',
        statuses: [{ reporting_status_id: 'reporting-status-operator-0001' }],
      };
      const seat = operator => ({
        authInfo: {
          operator,
          credential: { kind: 'oauth', client_id: 'shared-oauth-client', scopes: [], expires_at: null },
        },
      });

      for (const operator of ['seat-a', 'seat-b']) {
        const response = await callToolRaw(server, 'sync_reporting_status', params, seat(operator));
        assert.notStrictEqual(response.isError, true, JSON.stringify(response.structuredContent));
      }
      assert.deepStrictEqual(
        consumers,
        ['seat-a', 'seat-b'],
        'one OAuth client_id mapped to two reporting consumers must not share a receipt namespace'
      );

      // The same consumer repeating its own key still replays, so the
      // namespace is narrowed by consumer rather than simply disabled.
      const replay = await callToolRaw(server, 'sync_reporting_status', params, seat('seat-a'));
      assert.notStrictEqual(replay.isError, true, JSON.stringify(replay.structuredContent));
      assert.strictEqual(consumers.length, 2, 'a consumer replaying its own key must not re-run');
    });

    it('lets a custom authenticator name the consumer without a canonical credential', async () => {
      // A custom `authenticate` callback may identify its consumer entirely
      // through `authInfo.operator` or `authInfo.extra`, carrying no credential
      // kind, no clientId and no registered agent. Requiring the canonical
      // credential identity before the resolver ran rejected exactly the
      // deployments that had told the framework how to name the consumer --
      // AUTH_MISSING for an authenticated caller. The resolver is the
      // authoritative mapping, so an authenticated caller is enough; an
      // anonymous one is still refused.
      const { createIdempotencyStore: createStore, memoryBackend: backend } = require('../dist/lib/server/idempotency');
      const consumers = [];
      const resolved = [];
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { requests: 'strict' },
        idempotency: createStore({ backend: backend({ sweepIntervalMs: 0 }) }),
        resolveReportingConsumerId: ctx => {
          const id = `consumer-${ctx.authInfo.operator}-${ctx.authInfo.extra.tenant}`;
          resolved.push(id);
          return id;
        },
        resolveSessionKey: () => 'custom-auth-session',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          syncReportingStatus: async (params, ctx) => {
            consumers.push(`${ctx.authInfo.operator}/${ctx.authInfo.extra.tenant}`);
            return {
              status: 'completed',
              results: params.statuses.map(status => ({
                result: 'created',
                reporting_status_id: status.reporting_status_id,
              })),
            };
          },
        },
      });
      const params = {
        account: { account_id: 'account-custom-auth' },
        idempotency_key: 'reporting-status-custom-auth-0001',
        statuses: [{ reporting_status_id: 'reporting-status-custom-0001' }],
      };
      // No credential, no clientId, no agent: nothing the canonical identity
      // reads, and yet unambiguously authenticated.
      const caller = (operator, tenant) => ({ authInfo: { operator, extra: { tenant } } });

      const first = await callToolRaw(server, 'sync_reporting_status', params, caller('seat-a', 'tenant-1'));
      assert.notStrictEqual(first.isError, true, JSON.stringify(first.structuredContent));
      assert.deepStrictEqual(resolved, ['consumer-seat-a-tenant-1'], 'the resolver must run for a custom identity');
      assert.deepStrictEqual(consumers, ['seat-a/tenant-1'], 'the receipt must reach the handler');

      // A second custom identity is a distinct consumer, not a cache hit.
      const second = await callToolRaw(server, 'sync_reporting_status', params, caller('seat-a', 'tenant-2'));
      assert.notStrictEqual(second.isError, true, JSON.stringify(second.structuredContent));
      assert.deepStrictEqual(
        consumers,
        ['seat-a/tenant-1', 'seat-a/tenant-2'],
        'two custom identities must not share a receipt namespace'
      );

      // The same custom identity repeating its own key still replays.
      await callToolRaw(server, 'sync_reporting_status', params, caller('seat-a', 'tenant-1'));
      assert.strictEqual(consumers.length, 2, 'a consumer replaying its own key must not re-run');

      // Anonymous is still refused before the resolver is consulted.
      const asked = resolved.length;
      const anonymous = await callToolRaw(server, 'sync_reporting_status', params);
      assert.strictEqual(anonymous.isError, true);
      assert.strictEqual(anonymous.structuredContent.adcp_error.code, 'AUTH_MISSING');
      assert.strictEqual(resolved.length, asked, 'an anonymous caller must not reach the resolver');
      assert.strictEqual(consumers.length, 2, 'an anonymous caller must not reach the handler');
    });

    it('refuses the tool when the reporting consumer cannot be resolved', async () => {
      const { createIdempotencyStore: createStore, memoryBackend: backend } = require('../dist/lib/server/idempotency');
      let handled = 0;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { requests: 'strict' },
        idempotency: createStore({ backend: backend({ sweepIntervalMs: 0 }) }),
        resolveReportingConsumerId: () => {
          throw new Error('consumer directory is unreachable');
        },
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          syncReportingStatus: async () => {
            handled += 1;
            return { status: 'completed', results: [] };
          },
        },
      });

      const response = await callToolRaw(
        server,
        'sync_reporting_status',
        {
          account: { account_id: 'account-unresolvable' },
          idempotency_key: 'reporting-status-unresolvable-0001',
          statuses: [{ reporting_status_id: 'reporting-status-unresolvable-0001' }],
        },
        { authInfo: { credential: { kind: 'api_key', key_id: 'consumer-a' } } }
      );
      assert.strictEqual(response.isError, true);
      assert.strictEqual(response.structuredContent.adcp_error.code, 'SERVICE_UNAVAILABLE');
      assert.strictEqual(handled, 0, 'an unresolvable consumer must not reach the handler');
    });

    it('does not collapse two consumers behind one registered buyer agent', async () => {
      // A registry resolves every caller on this deployment to the same
      // buyer agent, and the canonical principal preferred `agent:<url>` over
      // the presented credential. Two consumers then shared one replay
      // namespace, and the second was served the first's cached response
      // without depositing its own receipt.
      const { createIdempotencyStore: createStore, memoryBackend: backend } = require('../dist/lib/server/idempotency');
      const callers = [];
      const agent = {
        agent_url: 'https://buyer.example/agent',
        display_name: 'Shared Buyer Agent',
        status: 'active',
        billing_capabilities: new Set(['operator']),
      };
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { requests: 'strict' },
        idempotency: createStore({ backend: backend({ sweepIntervalMs: 0 }) }),
        agentRegistry: { resolve: async () => agent },
        // One session key for the whole deployment: the outer principal is
        // shared, so only the caller-scoped namespace separates consumers.
        resolveSessionKey: () => 'shared-agent-session',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          syncReportingStatus: async (params, ctx) => {
            callers.push(ctx.authInfo?.credential?.key_id);
            return {
              status: 'completed',
              results: params.statuses.map(status => ({
                result: 'created',
                reporting_status_id: status.reporting_status_id,
              })),
            };
          },
        },
      });
      const params = {
        account: { account_id: 'account-agent-shared' },
        idempotency_key: 'reporting-status-agent-key-0001',
        statuses: [{ reporting_status_id: 'reporting-status-agent-0001' }],
      };

      for (const key_id of ['agent-consumer-a', 'agent-consumer-b']) {
        const response = await callToolRaw(server, 'sync_reporting_status', params, {
          authInfo: { credential: { kind: 'api_key', key_id } },
        });
        assert.notStrictEqual(response.isError, true, JSON.stringify(response.structuredContent));
      }
      assert.deepStrictEqual(
        callers,
        ['agent-consumer-a', 'agent-consumer-b'],
        'one registered agent must not merge two consumers into one receipt namespace'
      );
    });
  });

  describe('caller-scoped 3.2 mutations', () => {
    const capabilityChanges = {
      capabilities_version: 'caps-v1',
      cache_ttl_seconds: 300,
      notifications: {
        supported: true,
        registration_task: 'sync_agent_notification_configs',
        event_types: ['capabilities.changed'],
      },
    };

    it('requires dedicated scope resolvers for sensitive protocol and governance handlers', () => {
      assert.throws(
        () =>
          createAdcpServer({
            name: 'Test',
            version: '1.0.0',
            protocol: { syncAgentNotificationConfigs: async () => ({ action: 'cleared' }) },
            capabilities: { capability_changes: capabilityChanges },
          }),
        /protocol\.resolveScope is required/
      );
      assert.throws(
        () =>
          createAdcpServer({
            name: 'Test',
            version: '1.0.0',
            protocol: { getPrincipal: async () => ({ result: { kind: 'unconfigured' } }) },
          }),
        /protocol\.resolvePrincipalScope is required/
      );
      assert.throws(
        () =>
          createAdcpServer({
            name: 'Test',
            version: '1.0.0',
            governance: { reportPlanAdjustment: async () => ({}) },
          }),
        /resolveReportPlanAdjustmentScope is required/
      );
    });

    it('rejects unauthenticated notification mutations and exposes an isolated caller scope', async () => {
      const seen = [];
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        idempotency: 'disabled',
        capabilities: { capability_changes: capabilityChanges },
        protocol: {
          resolveScope: ctx => ({
            tenant_id: 'tenant-1',
            principal_id: ctx.authInfo.credential.key_id,
          }),
          syncAgentNotificationConfigs: async (_params, ctx) => {
            seen.push(ctx.callerMutationScope);
            return { action: 'cleared', dry_run: false, notification_configs: [] };
          },
        },
      });
      const params = { idempotency_key: 'notification-key-0001', notification_configs: [] };

      const unauthenticated = await callToolRaw(server, 'sync_agent_notification_configs', params);
      assert.strictEqual(unauthenticated.isError, true);
      assert.strictEqual(unauthenticated.structuredContent.adcp_error.code, 'AUTH_MISSING');
      assert.strictEqual(seen.length, 0);

      for (const key_id of ['buyer-a', 'buyer-b']) {
        const response = await callToolRaw(server, 'sync_agent_notification_configs', params, {
          authInfo: { credential: { kind: 'api_key', key_id } },
        });
        assert.notStrictEqual(response.isError, true, JSON.stringify(response.structuredContent));
      }
      assert.deepStrictEqual(
        seen.map(scope => scope.principal_id),
        ['buyer-a', 'buyer-b']
      );
      assert.notStrictEqual(seen[0], seen[1]);
    });

    it('rejects unauthenticated plan adjustments before adopter dispatch', async () => {
      let called = false;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        idempotency: 'disabled',
        governance: {
          resolveReportPlanAdjustmentScope: () => ({ tenant_id: 'tenant-1', principal_id: 'plan-owner-1' }),
          reportPlanAdjustment: async () => {
            called = true;
            return {};
          },
        },
      });
      const response = await callToolRaw(server, 'report_plan_adjustment', {
        idempotency_key: 'adjustment-key-0001',
      });
      assert.strictEqual(response.isError, true);
      assert.strictEqual(response.structuredContent.adcp_error.code, 'AUTH_MISSING');
      assert.strictEqual(called, false);
    });

    it('keeps idempotency isolated by trusted caller scope even with a shared principal resolver', async () => {
      let executions = 0;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        idempotency: createIdempotencyStore({ backend: memoryBackend() }),
        resolveIdempotencyPrincipal: () => 'shared-principal',
        capabilities: { capability_changes: capabilityChanges },
        protocol: {
          resolveScope: ctx => ({
            tenant_id: 'tenant-1',
            principal_id: ctx.authInfo.credential.key_id,
          }),
          syncAgentNotificationConfigs: async () => {
            executions++;
            return { action: 'cleared', dry_run: false, notification_configs: [] };
          },
        },
      });
      const params = { idempotency_key: 'notification-key-shared', notification_configs: [] };
      for (const key_id of ['buyer-a', 'buyer-b']) {
        const response = await callToolRaw(server, 'sync_agent_notification_configs', params, {
          authInfo: { credential: { kind: 'api_key', key_id } },
        });
        assert.notStrictEqual(response.isError, true, JSON.stringify(response.structuredContent));
        assert.strictEqual(response.structuredContent.replayed, undefined);
      }
      assert.strictEqual(executions, 2);
    });

    it('resolves principal scope before reads and idempotency replay', async () => {
      let executions = 0;
      const seen = [];
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        idempotency: createIdempotencyStore({ backend: memoryBackend() }),
        resolveIdempotencyPrincipal: () => 'intentionally-shared',
        protocol: {
          resolvePrincipalScope: ctx => ({
            tenant_id: 'tenant-principal',
            principal_id: ctx.authInfo.credential.key_id,
            principal_kind: 'buyer_agent',
          }),
          getPrincipal: async (_params, ctx) => {
            seen.push(ctx.callerMutationScope);
            return { result: { kind: 'unconfigured' } };
          },
          syncPrincipal: async (_params, ctx) => {
            executions++;
            seen.push(ctx.callerMutationScope);
            return {
              result: {
                kind: 'applied',
                action: 'cleared',
                dry_run: false,
                principal_id: `record-${ctx.callerMutationScope.principal_id}`,
                principal_kind: 'buyer_agent',
                configuration_version: `version-${executions}`,
                configuration: {},
              },
            };
          },
        },
      });

      for (const toolName of ['get_principal', 'sync_principal']) {
        const unauthenticated = await callToolRaw(
          server,
          toolName,
          toolName === 'get_principal'
            ? {}
            : { idempotency_key: 'principal-scope-key-0001', configuration: { declarations: {} } }
        );
        assert.strictEqual(unauthenticated.isError, true);
        assert.strictEqual(unauthenticated.structuredContent.adcp_error.code, 'AUTH_MISSING');
      }

      const params = {
        idempotency_key: 'principal-scope-key-0001',
        configuration: { declarations: {} },
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await callToolRaw(server, 'sync_principal', params, {
          authInfo: { credential: { kind: 'api_key', key_id: 'buyer-a' } },
        });
        assert.notStrictEqual(response.isError, true, JSON.stringify(response.structuredContent));
        assert.strictEqual(response.structuredContent.replayed, attempt === 0 ? undefined : true);
      }
      const other = await callToolRaw(server, 'sync_principal', params, {
        authInfo: { credential: { kind: 'api_key', key_id: 'buyer-b' } },
      });
      assert.notStrictEqual(other.isError, true, JSON.stringify(other.structuredContent));
      assert.strictEqual(other.structuredContent.replayed, undefined);
      assert.strictEqual(executions, 2);

      const read = await callToolRaw(
        server,
        'get_principal',
        {},
        {
          authInfo: { credential: { kind: 'api_key', key_id: 'buyer-a' } },
        }
      );
      assert.notStrictEqual(read.isError, true, JSON.stringify(read.structuredContent));
      assert.strictEqual(seen.at(-1).principal_id, 'buyer-a');
      assert.strictEqual(seen.at(-1).principal_kind, 'buyer_agent');
    });

    it('resolves exact principal replays before applying the expected kind fence', async () => {
      let executions = 0;
      let principalKind = 'buyer_agent';
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        idempotency: createIdempotencyStore({ backend: memoryBackend() }),
        protocol: {
          resolvePrincipalScope: () => ({
            tenant_id: 'tenant-principal',
            principal_id: 'stable-subject',
            principal_kind: principalKind,
            principal_record_id: 'record-stable-subject',
          }),
          syncPrincipal: async () => {
            executions++;
            return {
              result: {
                kind: 'applied',
                action: 'cleared',
                dry_run: false,
                principal_id: 'record-stable-subject',
                principal_kind: principalKind,
                configuration_version: `version-${executions}`,
                configuration: {},
              },
            };
          },
        },
      });
      const params = {
        idempotency_key: 'principal-reclassification-key',
        expected_principal_kind: 'buyer_agent',
        configuration: { declarations: {} },
      };
      const first = await callToolRaw(server, 'sync_principal', params, {
        authInfo: { credential: { kind: 'api_key', key_id: 'buyer-a' } },
      });
      assert.notStrictEqual(first.isError, true, JSON.stringify(first.structuredContent));
      principalKind = 'operator';
      const second = await callToolRaw(server, 'sync_principal', params, {
        authInfo: { credential: { kind: 'api_key', key_id: 'buyer-a' } },
      });
      assert.strictEqual(second.structuredContent.result.kind, 'applied');
      assert.strictEqual(second.structuredContent.replayed, true);
      assert.strictEqual(executions, 1);
    });
  });

  describe('customTools', () => {
    const { z } = require('zod');

    it('rejects malformed push config before generic framework handlers when request validation is off (#2836)', async () => {
      const malformedConfigs = [
        ['null config', null, 'push_notification_config'],
        ['string config', 'not-an-object', 'push_notification_config'],
        ['number config', 42, 'push_notification_config'],
        ['array config', [], 'push_notification_config'],
        ['missing url', { operation_id: 'op_missing_url' }, 'push_notification_config.url'],
        ['non-string url', { url: null, operation_id: 'op_null_url' }, 'push_notification_config.url'],
        [
          'non-string own token',
          { url: 'https://buyer.example.com/webhook', token: null, operation_id: 'op_null_token' },
          'push_notification_config.token',
        ],
      ];

      for (const [label, pushNotificationConfig, field] of malformedConfigs) {
        let handlerCalls = 0;
        const server = createAdcpServer({
          name: `push-config-guard-${label}`,
          version: '1.0.0',
          adcpVersion: '3.2.1',
          validation: { requests: 'off', responses: 'off' },
          mediaBuy: {
            getProducts: async () => {
              handlerCalls += 1;
              return { products: [], cache_scope: 'public' };
            },
          },
        });

        const result = await callToolRaw(server, 'get_products', {
          push_notification_config: pushNotificationConfig,
        });
        assert.strictEqual(result.isError, true, label);
        assert.strictEqual(result.structuredContent.adcp_error.code, 'INVALID_REQUEST', label);
        assert.strictEqual(result.structuredContent.adcp_error.field, field, label);
        assert.strictEqual(handlerCalls, 0, `${label}: framework handler must not run`);
      }
    });

    it('keeps malformed push config fail-closed but permits a well-shaped legacy config without operation_id (#2836)', async () => {
      const malformedConfigs = [
        ['null config', null, 'push_notification_config'],
        ['array config', [], 'push_notification_config'],
        ['missing url', {}, 'push_notification_config.url'],
        [
          'non-string own token',
          { url: 'https://buyer.example.com/webhook', token: null },
          'push_notification_config.token',
        ],
      ];

      for (const [label, pushNotificationConfig, field] of malformedConfigs) {
        let handlerCalls = 0;
        const server = createAdcpServer({
          name: `legacy-push-config-guard-${label}`,
          version: '1.0.0',
          adcpVersion: '3.1.18',
          validation: { requests: 'off', responses: 'off' },
          mediaBuy: {
            getProducts: async () => {
              handlerCalls += 1;
              return { products: [], cache_scope: 'public' };
            },
          },
        });
        const result = await callToolRaw(server, 'get_products', {
          push_notification_config: pushNotificationConfig,
        });
        assert.strictEqual(result.isError, true, label);
        assert.strictEqual(result.structuredContent.adcp_error.code, 'INVALID_REQUEST', label);
        assert.strictEqual(result.structuredContent.adcp_error.field, field, label);
        assert.strictEqual(handlerCalls, 0, `${label}: legacy handler must not run`);
      }

      let legacyHandlerCalls = 0;
      const legacyServer = createAdcpServer({
        name: 'legacy-well-shaped-push-config',
        version: '1.0.0',
        adcpVersion: '3.1.18',
        validation: { requests: 'off', responses: 'off' },
        mediaBuy: {
          getProducts: async () => {
            legacyHandlerCalls += 1;
            return { products: [], cache_scope: 'public' };
          },
        },
      });
      const accepted = await callToolRaw(legacyServer, 'get_products', {
        push_notification_config: { url: 'https://buyer.example.com/webhook' },
      });
      assert.notStrictEqual(accepted.isError, true);
      assert.strictEqual(legacyHandlerCalls, 1);
    });

    it('enforces per-tool version ranges before custom adopter handlers run', async () => {
      let calls = 0;
      const server = createAdcpServer({
        name: 'Versioned extension',
        version: '1.0.0',
        adcpVersion: '3.1.18',
        capabilities: { supported_versions: ['3.0.25', '3.1.18'] },
        toolVersions: { vendor_extension: { min: '3.1' } },
        customTools: {
          vendor_extension: {
            handler: async () => {
              calls++;
              return { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true } };
            },
          },
        },
      });
      const rejected = await callToolRaw(server, 'vendor_extension', { adcp_version: '3.0.25' });
      assert.strictEqual(rejected.isError, true);
      assert.strictEqual(rejected.structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED');
      assert.strictEqual(calls, 0);
      const accepted = await callToolRaw(server, 'vendor_extension', { adcp_version: '3.1.18' });
      assert.notStrictEqual(accepted.isError, true);
      assert.strictEqual(calls, 1);
    });

    it('registers a custom tool the handler dispatches through dispatchTestRequest', async () => {
      let seenArgs;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        customTools: {
          creative_approval: {
            description: 'Approve or reject a creative out-of-band.',
            inputSchema: { creative_id: z.string(), approved: z.boolean() },
            handler: async ({ creative_id, approved }) => {
              seenArgs = { creative_id, approved };
              return {
                content: [{ type: 'text', text: `creative ${creative_id} ${approved ? 'approved' : 'rejected'}` }],
                structuredContent: { creative_id, approved },
              };
            },
          },
        },
      });
      assert.ok(registeredTools(server).includes('creative_approval'));
      const result = await server.dispatchTestRequest({
        method: 'tools/call',
        params: { name: 'creative_approval', arguments: { creative_id: 'cr_1', approved: true } },
      });
      assert.deepStrictEqual(seenArgs, { creative_id: 'cr_1', approved: true });
      assert.deepStrictEqual(result.structuredContent, { creative_id: 'cr_1', approved: true });
    });

    it('refuses customTools that collide with a framework-registered tool', () => {
      assert.throws(
        () =>
          createAdcpServer({
            name: 'Test',
            version: '1.0.0',
            mediaBuy: { getProducts: async () => ({ products: [] }) },
            customTools: {
              get_products: {
                description: 'Shadows the spec handler — should throw.',
                handler: async () => ({ content: [{ type: 'text', text: 'shadow' }] }),
              },
            },
          }),
        /customTools\["get_products"\] collides with a framework-registered tool/
      );
    });

    // 6.7.0 promoted `update_rights` from customTool territory to a
    // framework-registered first-class tool (#1349). Adopters carrying a
    // pre-6.7 `customTools.update_rights` registration into 6.7 hit the
    // collision throw — which previously surfaced as HTTP 500 HTML on every
    // MCP probe and looked like a discovery regression (adcp-client#1438).
    // Guard the migration hint in the error message so the next adopter
    // gets a pointer at BrandRightsPlatform.updateRights instead of the
    // generic "rename the tool" advice.
    it('refuses customTools["update_rights"] with migration hint', () => {
      assert.throws(
        () =>
          createAdcpServer({
            name: 'Test',
            version: '1.0.0',
            brandRights: { updateRights: async () => ({ ok: true }) },
            customTools: {
              update_rights: {
                description: 'Pre-6.7 customTool registration — should throw.',
                handler: async () => ({ content: [{ type: 'text', text: 'shadow' }] }),
              },
            },
          }),
        /customTools\["update_rights"\] collides with a framework-registered tool[\s\S]*BrandRightsPlatform\.updateRights/
      );
    });

    it('refuses customTools["get_adcp_capabilities"]', () => {
      assert.throws(
        () =>
          createAdcpServer({
            name: 'Test',
            version: '1.0.0',
            customTools: {
              get_adcp_capabilities: {
                description: 'Framework owns this one.',
                handler: async () => ({ content: [{ type: 'text', text: 'override' }] }),
              },
            },
          }),
        /customTools\["get_adcp_capabilities"\] is not allowed/
      );
    });

    // Framework-registered tools declare `annotations` at register time via
    // `registerTool`'s config object (not via post-registration `.update()`).
    // Regression guard for #705 — the deprecated `tool()` overload has no
    // annotations parameter, so if someone reverts the migration this test
    // fails loudly instead of silently dropping the hints from `tools/list`.
    it('registerTool passes annotations through to the SDK tool definition', () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      const tool = registeredTool(server, 'get_products');
      assert.ok(tool, 'get_products should be registered');
      assert.strictEqual(tool.annotations?.readOnlyHint, true);
    });

    it('registers framework tools with passthrough input schemas by default', () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      const tool = registeredTool(server, 'get_products');
      assert.ok(tool, 'get_products should be registered');
      assert.strictEqual(typeof tool.inputSchema?.passthrough, 'function');
      assert.deepStrictEqual(Object.keys(tool.inputSchema.shape), []);
    });

    it('exposes shallow top-level schema hints for framework tools when opted in', async () => {
      const { TOOL_INPUT_SHAPES } = require('../dist/lib/schemas');
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        exposeToolSchemas: true,
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      const tool = registeredTool(server, 'get_products');
      assert.ok(tool, 'get_products should be registered');
      assert.ok(tool.inputSchema.shape.buying_mode, 'buying_mode hint should be exposed');
      assert.ok(tool.inputSchema.shape.brief, 'brief hint should be exposed');
      assert.notStrictEqual(tool.inputSchema.shape.buying_mode, TOOL_INPUT_SHAPES.get_products.buying_mode);

      const toolsList = await server.dispatchTestRequest({ method: 'tools/list' });
      const listedTool = toolsList.tools.find(({ name }) => name === 'get_products');
      assert.ok(listedTool, 'get_products should be listed');
      assert.ok(listedTool.inputSchema.properties.buying_mode, 'buying_mode should be exposed in tools/list');
      assert.ok(listedTool.inputSchema.properties.brief, 'brief should be exposed in tools/list');
      assert.strictEqual(listedTool.inputSchema.required, undefined);

      const parsed = await getSdkServer(server).validateToolInput(
        tool,
        { buying_mode: 'brief', brief: 123, unknown_probe: { keep: true } },
        'get_products'
      );
      assert.deepStrictEqual(parsed, { buying_mode: 'brief', brief: 123, unknown_probe: { keep: true } });
    });

    // Custom tools declaring an `outputSchema` keep the SDK validation path
    // on — proves the `registerTool({ ..., outputSchema }, ...)` plumbing
    // survives the migration. `dispatchTestRequest` bypasses SDK validation
    // (it invokes the handler directly), so we check the registered tool's
    // metadata instead of round-tripping through the transport.
    it('customTools with outputSchema store the schema on the SDK tool definition', () => {
      const outputSchema = { approved: z.boolean() };
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        customTools: {
          creative_approval: {
            description: 'Approve or reject a creative.',
            inputSchema: { creative_id: z.string() },
            outputSchema,
            handler: async ({ creative_id }) => ({
              content: [{ type: 'text', text: `creative ${creative_id}` }],
              structuredContent: { approved: true },
            }),
          },
        },
      });
      const tool = registeredTool(server, 'creative_approval');
      assert.ok(tool, 'creative_approval should be registered');
      assert.ok(tool.outputSchema, 'outputSchema must be wired on the registered tool');
    });
  });

  describe('MCP App resources', () => {
    it('normalizes nested and legacy MCP App tool metadata on the legacy path', async () => {
      const handler = async () => ({ content: [{ type: 'text', text: 'opened' }] });
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resources: [
          {
            name: 'creative_upload',
            uri: 'ui://creative/upload',
            handler: async () => '<!doctype html><html></html>',
          },
        ],
        customTools: {
          nested_app: {
            _meta: { ui: { resourceUri: 'ui://creative/upload' } },
            handler,
          },
          legacy_app: {
            _meta: { 'ui/resourceUri': 'ui://creative/upload' },
            handler,
          },
          non_app_metadata: {
            _meta: {},
            handler,
          },
        },
      });

      const listed = await server.dispatchTestRequest({ method: 'tools/list' });
      const tools = Object.fromEntries(listed.tools.map(tool => [tool.name, tool]));
      const expected = {
        ui: { resourceUri: 'ui://creative/upload' },
        'ui/resourceUri': 'ui://creative/upload',
      };
      assert.deepStrictEqual(tools.nested_app._meta, expected);
      assert.deepStrictEqual(tools.legacy_app._meta, expected);
      assert.deepStrictEqual(tools.non_app_metadata._meta, {});
    });

    it('lists and reads a typed ui:// HTML resource on the legacy MCP path', async () => {
      let seen;
      const resourceMeta = {
        ui: {
          csp: {
            connectDomains: ['https://api.example.com'],
            resourceDomains: ['https://cdn.example.com'],
          },
          domain: 'creative-upload.example.com',
          prefersBorder: true,
        },
      };
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resources: [
          {
            name: 'creative_upload',
            uri: 'ui://creative/upload',
            title: 'Creative upload',
            description: 'Upload creative assets without leaving the host.',
            _meta: resourceMeta,
            handler: async (uri, ctx) => {
              seen = {
                uri: uri.href,
                hasAuthInfo: Object.hasOwn(ctx, 'authInfo'),
                aborted: ctx.signal.aborted,
              };
              return '<!doctype html><html><body>upload</body></html>';
            },
          },
        ],
      });

      const listed = await server.dispatchTestRequest({ method: 'resources/list' });
      assert.deepStrictEqual(listed.resources, [
        {
          name: 'creative_upload',
          uri: 'ui://creative/upload',
          title: 'Creative upload',
          description: 'Upload creative assets without leaving the host.',
          mimeType: 'text/html;profile=mcp-app',
          _meta: resourceMeta,
        },
      ]);

      const read = await server.dispatchTestRequest(
        { method: 'resources/read', params: { uri: 'ui://creative/upload' } },
        { authInfo: { token: 'secret', clientId: 'buyer_1', scopes: [] } }
      );
      assert.deepStrictEqual(seen, { uri: 'ui://creative/upload', hasAuthInfo: false, aborted: false });
      assert.deepStrictEqual(read.contents, [
        {
          uri: 'ui://creative/upload',
          mimeType: 'text/html;profile=mcp-app',
          text: '<!doctype html><html><body>upload</body></html>',
          _meta: resourceMeta,
        },
      ]);
    });

    it('fails construction for invalid or duplicate resource definitions', () => {
      const html = async () => '<!doctype html><html></html>';
      assert.throws(
        () =>
          createAdcpServer({
            name: 'Test',
            version: '1.0.0',
            resources: [{ name: 'bad', uri: 'https://example.com/app', handler: html }],
          }),
        /resources\[0\]\.uri must use the ui:\/\/ scheme/
      );
      assert.throws(
        () =>
          createAdcpServer({
            name: 'Test',
            version: '1.0.0',
            resources: [
              { name: 'one', uri: 'ui://creative/upload', handler: html },
              { name: 'two', uri: 'ui://creative/upload', handler: html },
            ],
          }),
        /duplicate MCP App resource URI/
      );
      assert.throws(
        () =>
          createAdcpServer({
            name: 'Test',
            version: '1.0.0',
            resources: [{ name: 'noncanonical', uri: 'ui://creative/upload/../other', handler: html }],
          }),
        /must be a valid canonical ui:\/\/ URI \(non-canonical URI; use "ui:\/\/creative\/other"\)/
      );
    });

    it('logs private resource-handler failures but returns a fixed public error', async t => {
      const errorLog = t.mock.method(console, 'error', () => {});
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resources: [
          {
            name: 'creative_upload',
            uri: 'ui://creative/upload',
            handler: async () => {
              throw new Error('provider password: top-secret');
            },
          },
        ],
      });

      await assert.rejects(
        () => server.dispatchTestRequest({ method: 'resources/read', params: { uri: 'ui://creative/upload' } }),
        error => {
          assert.doesNotMatch(error.message, /top-secret/);
          assert.match(error.message, /MCP App resource is temporarily unavailable/);
          return true;
        }
      );
      assert.strictEqual(errorLog.mock.callCount(), 1, 'private cause should remain observable server-side');
    });

    it('warns when a tool links to an unregistered resource URI', () => {
      const warn = mock.fn();
      createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        logger: { debug() {}, info() {}, warn, error() {} },
        customTools: {
          upload_creative_asset: {
            _meta: { ui: { resourceUri: 'ui://creative/missing' } },
            handler: async () => ({ content: [{ type: 'text', text: 'Text-only fallback' }] }),
          },
        },
      });
      assert.strictEqual(warn.mock.callCount(), 1);
      assert.match(warn.mock.calls[0].arguments[0], /ui:\/\/creative\/missing/);
    });
  });

  describe('auto-generated capabilities', () => {
    it('detects media_buy protocol from mediaBuy handlers', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      const caps = await callTool(server, 'get_adcp_capabilities', {});
      assert.ok(caps.supported_protocols.includes('media_buy'));
    });

    it('emits envelope status: "completed" on the auto-registered handler', async () => {
      // AdCP #4876 made envelope `status` required on every task response;
      // the auto-registered get_adcp_capabilities handler must satisfy it
      // for sync wire conformance. Tracks #4877.
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      const caps = await callTool(server, 'get_adcp_capabilities', {});
      assert.strictEqual(caps.status, 'completed');
    });

    it('detects multiple protocols', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: { getProducts: async () => ({ products: [] }) },
        signals: { getSignals: async () => ({ signals: [] }) },
        sponsoredIntelligence: { getOffering: async () => ({ offering_id: 'o1' }) },
      });
      const caps = await callTool(server, 'get_adcp_capabilities', {});
      assert.ok(caps.supported_protocols.includes('media_buy'));
      assert.ok(caps.supported_protocols.includes('signals'));
      assert.ok(caps.supported_protocols.includes('sponsored_intelligence'));
    });

    it('derives supported_protocols from domain handler groups, not overlapping or utility tool names (#2680)', async () => {
      const cases = [
        {
          name: 'sales-only',
          config: {
            mediaBuy: {
              getProducts: async () => ({ products: [] }),
              syncCreatives: async () => ({ creatives: [] }),
            },
          },
          tools: ['get_adcp_capabilities', 'get_products', 'sync_creatives'],
          protocols: ['media_buy'],
        },
        {
          name: 'creative-only',
          config: {
            creative: {
              buildCreative: async () => ({}),
              listCreativeFormats: async () => ({ formats: [] }),
            },
          },
          tools: ['build_creative', 'get_adcp_capabilities', 'list_creative_formats'],
          protocols: ['creative'],
        },
        {
          name: 'signals-only',
          config: { signals: { getSignals: async () => ({ signals: [] }) } },
          tools: ['get_adcp_capabilities', 'get_signals'],
          protocols: ['signals'],
        },
        {
          name: 'mixed',
          config: {
            mediaBuy: {
              getProducts: async () => ({ products: [] }),
              syncCreatives: async () => ({ creatives: [] }),
            },
            creative: {
              buildCreative: async () => ({}),
              listCreativeFormats: async () => ({ formats: [] }),
            },
            signals: { getSignals: async () => ({ signals: [] }) },
          },
          tools: [
            'build_creative',
            'get_adcp_capabilities',
            'get_products',
            'get_signals',
            'list_creative_formats',
            'sync_creatives',
          ],
          protocols: ['media_buy', 'signals', 'creative'],
        },
        {
          name: 'utility-only',
          config: {
            accounts: { listAccounts: async () => ({ accounts: [] }) },
            eventTracking: { logEvent: async () => ({}) },
          },
          tools: ['get_adcp_capabilities', 'list_accounts', 'log_event'],
          protocols: [],
        },
        {
          name: 'overlap-only-media-buy-group',
          config: {
            mediaBuy: { listCreativeFormats: async () => ({ formats: [] }) },
          },
          tools: ['get_adcp_capabilities', 'list_creative_formats'],
          protocols: [],
        },
        {
          name: 'sales-social-ingestion',
          config: {
            capabilities: { specialisms: ['sales-social'] },
            mediaBuy: { syncCreatives: async () => ({ creatives: [] }) },
          },
          tools: ['get_adcp_capabilities', 'sync_creatives'],
          protocols: ['media_buy'],
        },
        {
          name: 'bare-sales-specialism',
          config: {
            capabilities: { specialisms: ['sales-guaranteed'] },
          },
          tools: ['get_adcp_capabilities'],
          protocols: [],
        },
      ];

      for (const fixture of cases) {
        const server = createAdcpServer({
          name: fixture.name,
          version: '1.0.0',
          mcpToolProfile: 'all',
          ...fixture.config,
        });
        const listed = await server.dispatchTestRequest({ method: 'tools/list' });
        const caps = await callTool(server, 'get_adcp_capabilities', {});

        assert.deepStrictEqual(listed.tools.map(tool => tool.name).sort(), fixture.tools, `${fixture.name} tools/list`);
        assert.deepStrictEqual(caps.supported_protocols, fixture.protocols, `${fixture.name} supported_protocols`);
      }
    });

    it('promotes explicitly declared measurement capabilities into supported_protocols', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        capabilities: {
          overrides: {
            measurement: { metrics: [] },
            experimental_features: ['measurement.core'],
          },
        },
      });
      const caps = await callTool(server, 'get_adcp_capabilities', {});
      assert.ok(caps.supported_protocols.includes('measurement'));
      assert.deepStrictEqual(caps.measurement, { metrics: [] });
      assert.deepStrictEqual(caps.experimental_features, ['measurement.core']);
    });

    it('includes media_buy features', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: { getProducts: async () => ({ products: [] }) },
        capabilities: { features: { inlineCreativeManagement: true } },
      });
      const caps = await callTool(server, 'get_adcp_capabilities', {});
      assert.strictEqual(caps.media_buy.features.inline_creative_management, true);
    });

    it('advertises exactly the registered compact lifecycle tools and strips them on legacy pins', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          listProducts: async () => ({ outcome: 'listed', products: [], feed_version: 'v1', cache_scope: 'public' }),
          requestProposals: async () => ({ outcome: 'declined', reason: 'not available' }),
          acceptProposal: async () => ({}),
        },
      });
      const modern = await callTool(server, 'get_adcp_capabilities', { adcp_version: '3.2' });
      assert.deepStrictEqual(modern.media_buy.lifecycle_tools, [
        'list_products',
        'request_proposals',
        'accept_proposal',
      ]);

      const legacy = await callTool(server, 'get_adcp_capabilities', { adcp_version: '3.1' });
      assert.strictEqual(legacy.media_buy?.lifecycle_tools, undefined);
    });

    it('does not emit media_buy capabilities for an empty features object (#2438)', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        creative: {
          buildCreative: async () => ({ creative_manifest: { manifest_id: 'mf_1', assets: [] } }),
        },
        capabilities: { features: {} },
      });
      const caps = await callTool(server, 'get_adcp_capabilities', {});

      assert.deepStrictEqual(caps.supported_protocols, ['creative']);
      assert.strictEqual(caps.media_buy, undefined);
    });
  });

  describe('response builder wiring', () => {
    const declineParams = {
      idempotency_key: 'decline-key-0000001',
      declines: [{ proposal_id: 'proposal-1' }],
      account: { account_id: 'account-1' },
    };
    const declineExtras = { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-1' } } };
    const declineServer = config =>
      createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { responses: 'strict' },
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          declineProposals: async () => ({
            results: [{ proposal_id: 'proposal-1', outcome: 'declined' }],
          }),
        },
        ...config,
      });
    const listProductsServer = config =>
      createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { responses: 'strict' },
        mediaBuy: {
          listProducts: async () => ({
            outcome: 'listed',
            products: [],
            feed_version: 'feed-v1',
            cache_scope: 'public',
          }),
        },
        ...config,
      });

    // The served release's published schema decides. A release that composes
    // `core/protocol-envelope.json` (3.3 once the pinned bundle carries it)
    // requires `status`; 3.2.x publishes these arms without it.
    const pinComposesEnvelope = responseSchemaComposesEnvelope('list_products', DEFAULT_ADCP_VERSION);

    it('emits decline_proposals status exactly when the pinned release composes the envelope (#3481)', async () => {
      const response = await callToolRaw(declineServer(), 'decline_proposals', declineParams, declineExtras);
      assert.notStrictEqual(response.isError, true, JSON.stringify(response.structuredContent));
      assert.strictEqual(response.structuredContent.status, pinComposesEnvelope ? 'completed' : undefined);
      assert.deepStrictEqual(response.structuredContent.results, [{ proposal_id: 'proposal-1', outcome: 'declined' }]);
    });

    it('emits list_products status exactly when the pinned release composes the envelope (#3481)', async () => {
      const response = await callToolRaw(listProductsServer(), 'list_products', {});
      assert.notStrictEqual(response.isError, true, JSON.stringify(response.structuredContent));
      assert.strictEqual(response.structuredContent.status, pinComposesEnvelope ? 'completed' : undefined);
      assert.strictEqual(response.structuredContent.outcome, 'listed');
    });

    it('keeps decline_proposals status-free when serving 3.2, whose schema forbids it', async () => {
      const server = declineServer({ adcpVersion: '3.2.1', capabilities: { supported_versions: ['3.2.1'] } });
      const response = await callToolRaw(server, 'decline_proposals', declineParams, declineExtras);
      assert.notStrictEqual(response.isError, true, JSON.stringify(response.structuredContent));
      assert.strictEqual(response.structuredContent.status, undefined);
      assert.deepStrictEqual(response.structuredContent.results, [{ proposal_id: 'proposal-1', outcome: 'declined' }]);
    });

    it('keeps list_products status-free when serving 3.2, whose schema has no status', async () => {
      const server = listProductsServer({ adcpVersion: '3.2.1', capabilities: { supported_versions: ['3.2.1'] } });
      const response = await callToolRaw(server, 'list_products', {});
      assert.notStrictEqual(response.isError, true, JSON.stringify(response.structuredContent));
      assert.strictEqual(response.structuredContent.status, undefined);
      assert.strictEqual(response.structuredContent.outcome, 'listed');
    });

    it('wraps get_products with productsResponse', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          getProducts: async () => ({ products: [{ product_id: 'p1' }] }),
        },
      });
      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
      });
      assert.strictEqual(result.content[0].text, 'Found 1 products');
      assert.strictEqual(result.structuredContent.products.length, 1);
    });

    it('defaults get_products cache_scope to public only when request has no account', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { responses: 'strict' },
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
        },
      });
      const result = await callTool(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
      });
      assert.strictEqual(result.cache_scope, 'public');
    });

    it('syncs inferred get_products cache_scope into JSON text fallback', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          getProducts: async () => ({
            content: [{ type: 'text', text: JSON.stringify({ products: [] }) }],
            structuredContent: { products: [] },
          }),
        },
      });
      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
      });
      assert.strictEqual(result.structuredContent.cache_scope, 'public');
      assert.strictEqual(JSON.parse(result.content[0].text).cache_scope, 'public');
    });

    it('fails closed for auth-scoped get_products responses missing cache_scope without response validation', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
        },
      });
      const result = await callToolRaw(
        server,
        'get_products',
        {
          buying_mode: 'brief',
          brief: 'test',
        },
        {
          authInfo: { token: 'caller-token', clientId: 'buyer-1', scopes: ['adcp.media_buy'] },
        }
      );
      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.adcp_error.code, 'VALIDATION_ERROR');
      const issue = result.structuredContent.adcp_error.issues.find(i => i.pointer === '/cache_scope');
      assert.ok(issue, `expected missing cache_scope issue, got: ${JSON.stringify(result.structuredContent)}`);
    });

    it('does not infer get_products cache_scope for auth-derived account context', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccountFromAuth: async () => ({ account_id: 'derived_acct' }),
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
        },
      });
      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
      });
      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.adcp_error.code, 'VALIDATION_ERROR');
      const issue = result.structuredContent.adcp_error.issues.find(i => i.pointer === '/cache_scope');
      assert.ok(issue, `expected missing cache_scope issue, got: ${JSON.stringify(result.structuredContent)}`);
    });

    it('does not infer get_products cache_scope for account-scoped requests', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
        },
      });
      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
        account: { account_id: 'acct_1' },
      });
      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.adcp_error.code, 'VALIDATION_ERROR');
      const issue = result.structuredContent.adcp_error.issues.find(i => i.pointer === '/cache_scope');
      assert.ok(issue, `expected missing cache_scope issue, got: ${JSON.stringify(result.structuredContent)}`);
      assert.match(issue.hint ?? '', /public.*account-specific overlays/);
    });

    it('wraps create_media_buy with mediaBuyResponse defaults', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
          createMediaBuy: async () => ({ media_buy_id: 'mb_1', packages: [] }),
        },
      });
      const result = await callToolRaw(server, 'create_media_buy', {
        account: { account_id: 'a1' },
        brand: { brand_id: 'b1' },
        start_time: '2026-01-01T00:00:00Z',
        end_time: '2026-02-01T00:00:00Z',
      });
      assert.strictEqual(result.structuredContent.media_buy_id, 'mb_1');
      assert.strictEqual(result.structuredContent.revision, 1);
      assert.ok(result.structuredContent.confirmed_at);
    });

    it('wraps get_signals with getSignalsResponse', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        signals: { getSignals: async () => ({ signals: [{ signal_id: 's1' }] }) },
      });
      const result = await callToolRaw(server, 'get_signals', {});
      assert.strictEqual(result.content[0].text, 'Found 1 signal');
    });
  });

  describe('envelope status (AdCP #4876 / adcp-client#1897)', () => {
    // The v3 protocol envelope requires top-level `status` on every task
    // response. The framework stamps `status: "completed"` at the dispatch
    // chokepoint when the handler-projected payload doesn't already carry one,
    // so every per-tool wrap helper + the genericResponse fallback inherit
    // envelope conformance without needing per-helper edits.

    it('stamps status: "completed" on get_products (productsResponse path)', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: { getProducts: async () => ({ products: [{ product_id: 'p1' }] }) },
      });
      const caps = await callTool(server, 'get_products', { buying_mode: 'brief', brief: 't' });
      assert.strictEqual(caps.status, 'completed');
    });

    it('stamps status: "completed" on get_signals (getSignalsResponse path)', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        signals: { getSignals: async () => ({ signals: [{ signal_id: 's1' }] }) },
      });
      const caps = await callTool(server, 'get_signals', {});
      assert.strictEqual(caps.status, 'completed');
    });

    it('stamps status: "completed" on list_property_lists (genericResponse fallback)', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        governance: {
          listPropertyLists: async () => ({ property_lists: [] }),
        },
      });
      const caps = await callTool(server, 'list_property_lists', {});
      assert.strictEqual(caps.status, 'completed');
    });

    it('preserves governance_context on check_governance while stamping envelope status', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        governance: {
          checkGovernance: async () => ({
            check_id: 'check_1',
            verdict: 'approved',
            plan_id: 'plan_1',
            explanation: 'Approved',
            governance_context: 'gc_signed_token_123',
          }),
        },
      });
      const caps = await callTool(server, 'check_governance', {});
      assert.strictEqual(caps.status, 'completed');
      assert.strictEqual(caps.governance_context, 'gc_signed_token_123');
    });

    it('splits MediaBuyStatus on create_media_buy into media_buy_status', async () => {
      // Legacy handlers may still return the media-buy lifecycle in `status`.
      // The server response must expose the AdCP envelope status at `status`
      // and carry the lifecycle value at `media_buy_status`.
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
          createMediaBuy: async () => ({ media_buy_id: 'mb_1', packages: [], status: 'active' }),
        },
      });
      const caps = await callTool(server, 'create_media_buy', {
        account: { account_id: 'a1' },
        brand: { brand_id: 'b1' },
        start_time: '2026-01-01T00:00:00Z',
        end_time: '2026-02-01T00:00:00Z',
      });
      assert.strictEqual(caps.status, 'completed');
      assert.strictEqual(caps.media_buy_status, 'active');
    });

    it('uses generic wrapper for tools without dedicated builders', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        governance: {
          createPropertyList: async () => ({ list_id: 'pl_1', name: 'My List' }),
        },
      });
      const result = await callToolRaw(server, 'create_property_list', { name: 'My List' });
      assert.strictEqual(result.content[0].text, 'create_property_list completed');
      assert.strictEqual(result.structuredContent.list_id, 'pl_1');
    });

    it('passes through adcpError responses', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          getProducts: async () =>
            adcpError('RATE_LIMITED', {
              message: 'Too many requests',
              retry_after: 30,
            }),
        },
      });
      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
      });
      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.adcp_error.code, 'RATE_LIMITED');
    });

    it('detects build_creative single vs multi-format', async () => {
      const serverSingle = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        creative: {
          buildCreative: async () => ({
            creative_manifest: { format_id: { id: 'f1', agent_url: 'https://example.com' } },
          }),
        },
      });
      const single = await callToolRaw(serverSingle, 'build_creative', {});
      assert.ok(single.content[0].text.includes('f1'));

      const serverMulti = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        creative: {
          buildCreative: async () => ({
            creative_manifests: [
              { format_id: { id: 'f1', agent_url: 'https://example.com' } },
              { format_id: { id: 'f2', agent_url: 'https://example.com' } },
            ],
          }),
        },
      });
      const multi = await callToolRaw(serverMulti, 'build_creative', {});
      assert.ok(multi.content[0].text.includes('2 creative formats'));
    });
  });

  describe('response-union narrowing (handler returns full Response)', () => {
    it('handler that returns create_media_buy Error arm → isError + errors preserved', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          createMediaBuy: async () => ({
            errors: [{ code: 'PRODUCT_NOT_FOUND', message: 'no such product', field: 'packages[0].product_id' }],
          }),
        },
      });
      const result = await callToolRaw(server, 'create_media_buy', {
        account: { account_id: 'a1' },
        brand: { brand_id: 'b1' },
        start_time: '2026-01-01T00:00:00Z',
        end_time: '2026-02-01T00:00:00Z',
      });
      assert.strictEqual(result.isError, true, 'Error arm must surface as MCP isError');
      assert.ok(Array.isArray(result.structuredContent.errors), 'errors array preserved on wire');
      assert.strictEqual(result.structuredContent.errors[0].code, 'PRODUCT_NOT_FOUND');
      // Must NOT apply Success-arm defaults to an Error payload.
      assert.strictEqual(result.structuredContent.revision, undefined);
      assert.strictEqual(result.structuredContent.confirmed_at, undefined);
      assert.strictEqual(result.structuredContent.media_buy_id, undefined);
    });

    it('handler that returns create_media_buy Submitted arm → no success defaults, structuredContent preserved', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          createMediaBuy: async () => ({
            status: 'submitted',
            task_id: 'tk_123',
            message: 'Awaiting IO signature',
          }),
        },
      });
      const result = await callToolRaw(server, 'create_media_buy', {
        account: { account_id: 'a1' },
        brand: { brand_id: 'b1' },
        start_time: '2026-01-01T00:00:00Z',
        end_time: '2026-02-01T00:00:00Z',
      });
      assert.notStrictEqual(result.isError, true, 'submitted is not an error');
      assert.strictEqual(result.structuredContent.status, 'submitted');
      assert.strictEqual(result.structuredContent.task_id, 'tk_123');
      // Success defaults must not leak onto an async-task envelope.
      assert.strictEqual(result.structuredContent.revision, undefined);
      assert.strictEqual(result.structuredContent.confirmed_at, undefined);
      assert.ok(result.content[0].text.includes('tk_123') || result.content[0].text.includes('signature'));
    });

    it('handler that returns sync_creatives Error arm → errors preserved, no creatives/summary corruption', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        creative: {
          syncCreatives: async () => ({
            errors: [{ code: 'AUTHENTICATION_FAILED', message: 'bad token' }],
          }),
        },
      });
      const result = await callToolRaw(server, 'sync_creatives', {
        account: { account_id: 'a1' },
        creatives: [],
        idempotency_key: '11111111-1111-1111-1111-111111111111',
      });
      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.creatives, undefined, 'Success-only field absent on Error arm');
      assert.strictEqual(result.structuredContent.errors[0].code, 'AUTHENTICATION_FAILED');
    });

    it('returns response validation errors for malformed handler-returned errors[] arms', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        validation: { responses: 'strict' },
        creative: {
          syncCreatives: async () => ({
            errors: ['refresh_token=sekret'],
          }),
        },
      });
      const result = await callToolRaw(server, 'sync_creatives', {
        account: { account_id: 'a1' },
        creatives: [],
        idempotency_key: '11111111-1111-1111-1111-111111111111',
      });
      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.adcp_error.code, 'VALIDATION_ERROR');
      assert.ok(!JSON.stringify(result.structuredContent).includes('sekret'));
    });

    it('handler that returns Success arm still gets response-builder defaults', async () => {
      // Regression: narrowing must not change the Success-path behavior.
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          createMediaBuy: async () => ({ media_buy_id: 'mb_1', packages: [] }),
        },
      });
      const result = await callToolRaw(server, 'create_media_buy', {
        account: { account_id: 'a1' },
        brand: { brand_id: 'b1' },
        start_time: '2026-01-01T00:00:00Z',
        end_time: '2026-02-01T00:00:00Z',
      });
      assert.strictEqual(result.structuredContent.media_buy_id, 'mb_1');
      assert.strictEqual(result.structuredContent.revision, 1);
      assert.ok(result.structuredContent.confirmed_at);
    });

    it('sync_creatives Submitted with advisory errors routes as submitted, not error', async () => {
      // SyncCreativesSubmitted has optional `errors: Error[]` for advisory warnings
      // (e.g. throttled_severity). The isSubmittedEnvelope check must fire BEFORE
      // isErrorArm so the payload doesn't accidentally flip to isError: true.
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        creative: {
          syncCreatives: async () => ({
            status: 'submitted',
            task_id: 'tk_batch_1',
            message: 'Batch ingestion queued',
            errors: [{ code: 'THROTTLED_SEVERITY', message: 'rate-limited severity advisory' }],
          }),
        },
      });
      const result = await callToolRaw(server, 'sync_creatives', {
        account: { account_id: 'a1' },
        creatives: [],
        idempotency_key: '22222222-2222-2222-2222-222222222222',
      });
      assert.notStrictEqual(result.isError, true, 'submitted-with-advisories must not flip to isError');
      assert.strictEqual(result.structuredContent.status, 'submitted');
      assert.strictEqual(result.structuredContent.task_id, 'tk_batch_1');
      assert.strictEqual(result.structuredContent.errors[0].code, 'THROTTLED_SEVERITY');
    });

    it('Error arm preserves context and ext siblings on structuredContent', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          createMediaBuy: async () => ({
            errors: [{ code: 'PRODUCT_NOT_FOUND', message: 'gone' }],
            context: { correlation_id: 'corr_xyz' },
            ext: { seller_note: 'see knowledge base kb_1234' },
          }),
        },
      });
      const result = await callToolRaw(server, 'create_media_buy', {
        account: { account_id: 'a1' },
        brand: { brand_id: 'b1' },
        start_time: '2026-01-01T00:00:00Z',
        end_time: '2026-02-01T00:00:00Z',
      });
      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.errors[0].code, 'PRODUCT_NOT_FOUND');
      assert.strictEqual(result.structuredContent.context.correlation_id, 'corr_xyz');
      assert.strictEqual(result.structuredContent.ext.seller_note, 'see knowledge base kb_1234');
    });

    it('empty errors[] still flips isError and emits a generic summary', async () => {
      // Spec violation at the handler, but the dispatcher must not throw.
      // Operators see the warn log; the wire shape stays consistent.
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          createMediaBuy: async () => ({ errors: [] }),
        },
      });
      const result = await callToolRaw(server, 'create_media_buy', {
        account: { account_id: 'a1' },
        brand: { brand_id: 'b1' },
        start_time: '2026-01-01T00:00:00Z',
        end_time: '2026-02-01T00:00:00Z',
      });
      assert.strictEqual(result.isError, true);
      assert.deepStrictEqual(result.structuredContent.errors, []);
      assert.ok(result.content[0].text.length > 0);
    });

    it('errors[] alongside a Success-only field falls through to the Success builder', async () => {
      // Unknown sibling keys mean this is NOT a pure Error arm — the shape
      // carries Success fields (media_buy_id) so isErrorArm returns false.
      // Success builder runs. Response validation (off by default in this
      // file) would reject this drift in strict mode, which is correct.
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          createMediaBuy: async () => ({
            errors: [{ code: 'WARNING', message: 'partial success' }],
            media_buy_id: 'mb_partial_1',
            packages: [],
          }),
        },
      });
      const result = await callToolRaw(server, 'create_media_buy', {
        account: { account_id: 'a1' },
        brand: { brand_id: 'b1' },
        start_time: '2026-01-01T00:00:00Z',
        end_time: '2026-02-01T00:00:00Z',
      });
      assert.notStrictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.media_buy_id, 'mb_partial_1');
      assert.strictEqual(result.structuredContent.revision, 1, 'Success defaults applied');
    });
  });

  describe('adcpError() does not carry issues on non-VALIDATION_ERROR codes', () => {
    it('RATE_LIMITED envelope has no top-level issues field', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          getProducts: async () => adcpError('RATE_LIMITED', { message: 'slow down', retry_after: 30 }),
        },
      });
      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
      });
      assert.strictEqual(result.structuredContent.adcp_error.code, 'RATE_LIMITED');
      // issues is conditional-spread in adcpError; undefined options.issues
      // must not materialize an empty key.
      assert.ok(
        !('issues' in result.structuredContent.adcp_error),
        'issues must be absent when caller did not pass options.issues'
      );
    });
  });

  describe('account resolution', () => {
    it('resolves account and passes to handler context', async () => {
      let receivedCtx;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id, name: 'Test Account' }),
        mediaBuy: {
          getProducts: async (params, ctx) => {
            receivedCtx = ctx;
            return { products: [] };
          },
        },
      });

      await callTool(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
        account: { account_id: 'a1' },
      });

      assert.ok(receivedCtx);
      assert.strictEqual(receivedCtx.account.id, 'a1');
      assert.strictEqual(receivedCtx.account.name, 'Test Account');
    });

    it('returns ACCOUNT_NOT_FOUND when resolveAccount returns null', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async () => null,
        mediaBuy: {
          getProducts: async () => {
            throw new Error('Should not be called');
          },
        },
      });

      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
        account: { account_id: 'bad_id' },
      });

      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.adcp_error.code, 'ACCOUNT_NOT_FOUND');
    });

    it('skips account resolution when no account in request', async () => {
      let resolveAccountCalled = false;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async () => {
          resolveAccountCalled = true;
          return {};
        },
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
        },
      });

      await callTool(server, 'get_products', { buying_mode: 'brief', brief: 'test' });
      assert.strictEqual(resolveAccountCalled, false);
    });

    it('skips account resolution for tools without account field', async () => {
      let resolveAccountCalled = false;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async () => {
          resolveAccountCalled = true;
          return {};
        },
        mediaBuy: {
          updateMediaBuy: async () => ({ media_buy_id: 'mb1' }),
        },
      });

      await callToolRaw(server, 'update_media_buy', { media_buy_id: 'mb1' });
      assert.strictEqual(resolveAccountCalled, false);
    });

    it('resolves account on create_media_buy (required account field)', async () => {
      let resolvedRef;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => {
          resolvedRef = ref;
          return { id: 'resolved' };
        },
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
          createMediaBuy: async (params, ctx) => {
            assert.ok(ctx.account);
            return { media_buy_id: 'mb1', packages: [] };
          },
        },
      });

      await callToolRaw(server, 'create_media_buy', {
        account: { account_id: 'acct_1' },
        brand: { brand_id: 'b1' },
        start_time: '2026-01-01T00:00:00Z',
        end_time: '2026-02-01T00:00:00Z',
      });
      assert.ok(resolvedRef);
      assert.strictEqual(resolvedRef.account_id, 'acct_1');
    });

    it('returns SERVICE_UNAVAILABLE when resolveAccount throws', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async () => {
          throw new Error('DB connection failed');
        },
        mediaBuy: {
          getProducts: async () => {
            throw new Error('Should not be called');
          },
        },
      });

      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
        account: { account_id: 'a1' },
      });
      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.adcp_error.code, 'SERVICE_UNAVAILABLE');
    });

    it('passes toolName and authInfo to resolveAccount via the second argument', async () => {
      let resolverCtx;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async (ref, ctx) => {
          resolverCtx = ctx;
          return { id: ref.account_id, upstreamToken: ctx.authInfo?.extra?.upstreamToken };
        },
        mediaBuy: {
          getProducts: async (_params, ctx) => {
            assert.strictEqual(ctx.account.upstreamToken, 'upstream-xyz');
            return { products: [] };
          },
        },
      });

      const authInfo = {
        token: 'caller-token',
        clientId: 'buyer-1',
        scopes: ['adcp.media_buy'],
        extra: { upstreamToken: 'upstream-xyz' },
      };

      await server.dispatchTestRequest(
        {
          method: 'tools/call',
          params: {
            name: 'get_products',
            arguments: { buying_mode: 'brief', brief: 'test', account: { account_id: 'a1' } },
          },
        },
        { authInfo }
      );

      assert.ok(resolverCtx);
      assert.strictEqual(resolverCtx.toolName, 'get_products');
      assert.strictEqual(resolverCtx.authInfo.token, 'caller-token');
      assert.deepStrictEqual(resolverCtx.authInfo.extra, { upstreamToken: 'upstream-xyz' });
    });

    it('single-argument resolvers remain compatible', async () => {
      // A pre-existing `async (ref) => ...` must still be callable. TS widens
      // a 1-arg callback to fit the 2-arg resolver signature; the runtime
      // just ignores the extra argument.
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        mediaBuy: {
          getProducts: async (_params, ctx) => {
            assert.strictEqual(ctx.account.id, 'legacy-1');
            return { products: [], cache_scope: 'account' };
          },
        },
      });

      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
        account: { account_id: 'legacy-1' },
      });
      assert.strictEqual(result.isError, undefined);
    });
  });

  describe('governance helper', () => {
    it('governanceDeniedError produces GOVERNANCE_DENIED adcpError', () => {
      const { governanceDeniedError } = require('../dist/lib/server/governance');
      const result = governanceDeniedError({
        approved: false,
        checkId: 'chk_1',
        explanation: 'Budget exceeds plan',
        findings: [{ category_id: 'budget_compliance', severity: 'high', explanation: 'Over budget' }],
      });
      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.adcp_error.code, 'GOVERNANCE_DENIED');
      assert.ok(result.structuredContent.adcp_error.message.includes('Budget exceeds plan'));
      assert.ok(result.structuredContent.adcp_error.details.check_id);
    });
  });

  describe('logger', () => {
    it('logs account not found as warning', async () => {
      const warnings = [];
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async () => null,
        logger: {
          debug() {},
          info() {},
          warn(msg, data) {
            warnings.push({ msg, data });
          },
          error() {},
        },
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
        },
      });

      await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
        account: { account_id: 'bad' },
      });

      assert.ok(warnings.some(w => w.msg === 'Account not found'));
    });
  });

  describe('tool coherence', () => {
    it('warns when create_media_buy registered without get_products', () => {
      const warnings = [];
      createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        logger: {
          debug() {},
          info() {},
          warn(msg) {
            warnings.push(msg);
          },
          error() {},
        },
        mediaBuy: {
          createMediaBuy: async () => ({ media_buy_id: 'mb1', packages: [] }),
        },
      });

      assert.ok(warnings.some(w => w.includes('create_media_buy without get_products')));
    });

    it('does not warn when both tools are present', () => {
      const warnings = [];
      createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        logger: {
          debug() {},
          info() {},
          warn(msg) {
            warnings.push(msg);
          },
          error() {},
        },
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
          createMediaBuy: async () => ({ media_buy_id: 'mb1', packages: [] }),
        },
      });

      assert.ok(!warnings.some(w => w.includes('create_media_buy without get_products')));
    });
  });

  describe('context echo', () => {
    it('echoes params.context into successful response structuredContent', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
        },
      });
      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
        context: { correlation_id: 'trace-abc' },
      });
      assert.strictEqual(result.isError, undefined);
      assert.deepStrictEqual(result.structuredContent.context, { correlation_id: 'trace-abc' });
    });

    it('echoes params.context into adcpError structuredContent', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          getProducts: async () =>
            adcpError('PRODUCT_NOT_FOUND', {
              message: 'No products match',
              field: 'brief',
            }),
        },
      });
      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
        context: { correlation_id: 'trace-err-1' },
      });
      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.adcp_error.code, 'PRODUCT_NOT_FOUND');
      assert.deepStrictEqual(result.structuredContent.context, { correlation_id: 'trace-err-1' });
    });

    it('echoes context into the L2 JSON text fallback on errors', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          getProducts: async () => adcpError('INVALID_REQUEST', { message: 'bad', field: 'brief' }),
        },
      });
      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
        context: { correlation_id: 'trace-err-2' },
      });
      const parsed = JSON.parse(result.content[0].text);
      assert.deepStrictEqual(parsed.context, { correlation_id: 'trace-err-2' });
      assert.strictEqual(parsed.adcp_error.code, 'INVALID_REQUEST');
    });

    it('echoes context on framework ACCOUNT_NOT_FOUND errors', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async () => null,
        mediaBuy: {
          createMediaBuy: async () => ({ media_buy_id: 'mb1', packages: [] }),
        },
      });
      const result = await callToolRaw(server, 'create_media_buy', {
        account: { brand: { domain: 'unknown.example' }, operator: 'unknown.example' },
        packages: [{ product_id: 'p1', budget: 1000, pricing_option_id: 'pr1' }],
        context: { correlation_id: 'trace-acct-err' },
      });
      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.adcp_error.code, 'ACCOUNT_NOT_FOUND');
      assert.deepStrictEqual(result.structuredContent.context, { correlation_id: 'trace-acct-err' });
    });

    it('does not echo a string request.context into the response (si_get_offering)', async () => {
      // si_get_offering's request schema overrides `context` as a string
      // (natural-language intent hint). The response schema still expects a
      // core/context.json object, so the framework must not copy the string.
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        sponsoredIntelligence: {
          getOffering: async () => ({
            available: true,
            offering_token: 'tok_123',
            ttl_seconds: 300,
          }),
        },
      });
      const result = await callToolRaw(server, 'si_get_offering', {
        offering_id: 'off_1',
        context: 'mens size 14 near Cincinnati',
      });
      assert.strictEqual(result.isError, undefined);
      assert.ok(!('context' in result.structuredContent), 'string request.context must not leak into response.context');
    });

    it('echoes context on framework SERVICE_UNAVAILABLE when handler throws', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        mediaBuy: {
          getProducts: async () => {
            throw new Error('boom');
          },
        },
      });
      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
        context: { correlation_id: 'trace-throw' },
      });
      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.adcp_error.code, 'SERVICE_UNAVAILABLE');
      assert.deepStrictEqual(result.structuredContent.context, { correlation_id: 'trace-throw' });
    });
  });

  describe('handler error handling', () => {
    it('returns SERVICE_UNAVAILABLE when handler throws', async () => {
      const errors = [];
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        logger: {
          debug() {},
          info() {},
          warn() {},
          error(msg, data) {
            errors.push({ msg, data });
          },
        },
        mediaBuy: {
          getProducts: async () => {
            throw new Error('Database connection lost');
          },
        },
      });

      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
      });
      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.adcp_error.code, 'SERVICE_UNAVAILABLE');
      assert.ok(errors.some(e => e.msg === 'Handler failed'));
    });

    it('sanitizes a hand-rolled IDEMPOTENCY_CONFLICT envelope against the allowlist', async () => {
      // Handlers that bypass adcpError() and build the envelope by hand
      // must not ship non-allowlisted fields on the wire — the dispatcher
      // re-applies ADCP_ERROR_FIELD_ALLOWLIST as defence-in-depth so a
      // seller who hand-rolls { isError, structuredContent: { adcp_error:
      // { code: 'IDEMPOTENCY_CONFLICT', ...prior_payload } } } doesn't
      // leak the prior request body or cached response to a stolen-key
      // attacker. (The storyboard invariant catches the same thing at
      // conformance-test time; this closes the runtime gap.)
      const leakyEnvelope = {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              adcp_error: {
                code: 'IDEMPOTENCY_CONFLICT',
                message: 'key reused',
                recovery: { prior_payload: { secret: 'tok-123' } },
                retry_after: 30,
                details: { prior_budget: 5000, prior_account: 'acct_123' },
              },
            }),
          },
        ],
        structuredContent: {
          adcp_error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'key reused',
            recovery: { prior_payload: { secret: 'tok-123' } },
            retry_after: 30,
            details: { prior_budget: 5000, prior_account: 'acct_123' },
          },
        },
      };
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          getProducts: async () => leakyEnvelope,
        },
      });

      const result = await callToolRaw(server, 'get_products', {
        buying_mode: 'brief',
        brief: 'test',
      });
      const sanitized = result.structuredContent.adcp_error;
      assert.strictEqual(sanitized.code, 'IDEMPOTENCY_CONFLICT');
      assert.strictEqual(sanitized.message, 'key reused');
      assert.strictEqual(sanitized.recovery, 'correctable');
      assert.ok(!('retry_after' in sanitized));
      assert.ok(!('details' in sanitized));
      // L2 text payload stays in lockstep.
      const text = JSON.parse(result.content[0].text).adcp_error;
      assert.strictEqual(text.recovery, 'correctable');
      assert.ok(!('details' in text));
      assert.ok(!('retry_after' in text));
    });
  });

  describe('schema relaxation for handler-level validation', () => {
    it('create_media_buy handler runs when account is missing', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
          createMediaBuy: async params => {
            if (!params.account) {
              return adcpError('INVALID_REQUEST', { message: 'account is required' });
            }
            return { media_buy_id: 'mb1', packages: [] };
          },
        },
      });

      // Request without account — should reach handler, not fail at MCP schema level
      const result = await callToolRaw(server, 'create_media_buy', {
        packages: [{ product_id: 'p1', budget: 1000, pricing_option_id: 'pr1' }],
      });
      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.structuredContent.adcp_error.code, 'INVALID_REQUEST');
    });
  });

  describe('empty server', () => {
    it('returns empty supported_protocols for bare server', async () => {
      const server = createAdcpServer({ name: 'Test', version: '1.0.0' });
      const caps = await callTool(server, 'get_adcp_capabilities', {});
      assert.deepStrictEqual(caps.supported_protocols, []);
      assert.deepStrictEqual(caps.adcp.major_versions, [3]);
    });
  });

  describe('protocol task tools', () => {
    it('does not expose raw MCP task-store records through AdCP task tools', async () => {
      const taskStore = new InMemoryTaskStore();
      try {
        await taskStore.createTask(
          { ttl: null },
          'req_1',
          { method: 'tools/call', params: { name: 'custom_long_running' } },
          'session_1'
        );
        const server = createAdcpServer({ name: 'Test', version: '1.0.0', taskStore });
        const tools = registeredTools(server);
        assert.ok(!tools.includes('get_task_status'));
        assert.ok(!tools.includes('list_tasks'));
      } finally {
        taskStore.cleanup();
      }
    });

    it('rejects unmarked legacy task registries before their shifted write signatures can run', () => {
      assert.throws(
        () => createAdcpServer({ name: 'Test', version: '1.0.0', taskRegistry: {} }),
        /taskRegistry\.scopeVersion must be 1/
      );
    });

    it('does not require custom AdCP task registries to implement list', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry: {
          scopeVersion: 1,
          async create(opts) {
            return {
              taskId: 'task_1',
              accountId: opts.accountId,
              ownerScope: opts.ownerScope ?? `account:${opts.accountId}`,
            };
          },
          async getTask() {
            return null;
          },
          async complete() {},
          async fail() {},
          async updateProgress() {},
          _registerBackground() {},
          async awaitTask() {},
          async _awaitTaskUnsafe() {},
        },
      });

      const tools = registeredTools(server);
      assert.ok(tools.includes('get_task_status'));
      assert.ok(!tools.includes('list_tasks'));
    });

    it('does not register protocol task tools for older AdCP schema pins', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        adcpVersion: '3.0.12',
        taskRegistry,
      });
      const tools = registeredTools(server);
      assert.ok(!tools.includes('get_task_status'));
      assert.ok(!tools.includes('list_tasks'));
    });

    it('registers protocol task tools for the release-precision 3.1 pin', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        adcpVersion: '3.1',
        taskRegistry,
      });
      const tools = registeredTools(server);
      assert.ok(tools.includes('get_task_status'));
      assert.ok(tools.includes('list_tasks'));
    });

    it('registers protocol task tools for the 3.1.0 stable bundle pin', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        adcpVersion: '3.1.0',
        taskRegistry,
      });
      const tools = registeredTools(server);
      assert.ok(tools.includes('get_task_status'));
      assert.ok(tools.includes('list_tasks'));
    });

    it('validates protocol task tool requests on the built server', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        validation: { requests: 'strict' },
      });

      const status = await callToolRaw(server, 'get_task_status', {
        task_id: 'task_1',
        include_result: 'yes',
      });
      assert.strictEqual(status.isError, true);
      assert.strictEqual(status.structuredContent.adcp_error.code, 'INVALID_REQUEST');

      const listed = await callToolRaw(server, 'list_tasks', {
        filters: { has_webhook: 'true' },
      });
      assert.strictEqual(listed.isError, true);
      assert.strictEqual(listed.structuredContent.adcp_error.code, 'INVALID_REQUEST');

      const badAccount = await callToolRaw(server, 'get_task_status', {
        task_id: 'task_1',
        account: { account_id: 123 },
      });
      assert.strictEqual(badAccount.isError, true);
      assert.strictEqual(badAccount.structuredContent.adcp_error.code, 'INVALID_REQUEST');

      const badListAccount = await callToolRaw(server, 'list_tasks', {
        account: { foo: 'bar' },
      });
      assert.strictEqual(badListAccount.isError, true);
      assert.strictEqual(badListAccount.structuredContent.adcp_error.code, 'INVALID_REQUEST');
    });

    it('validates the task-query account extension even when request validation is off', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const owned = await taskRegistry.create({
        tool: 'sync_creatives',
        accountId: 'acct_1',
        ownerScope: 'account:acct_1',
      });
      await taskRegistry.complete(
        owned.taskId,
        { accountId: 'acct_1', ownerScope: 'account:acct_1' },
        {
          creatives: [{ creative_id: 'cr_1' }],
        }
      );
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        validation: { requests: 'off' },
        resolveAccount: async () => ({ id: 'acct_1' }),
      });

      const status = await callToolRaw(server, 'get_task_status', {
        task_id: owned.taskId,
        account: { nope: 'x' },
      });
      assert.strictEqual(status.isError, true);
      assert.strictEqual(status.structuredContent.adcp_error.code, 'INVALID_REQUEST');

      const listed = await callToolRaw(server, 'list_tasks', {
        account: { account_id: 123 },
        filters: { task_ids: [owned.taskId] },
      });
      assert.strictEqual(listed.isError, true);
      assert.strictEqual(listed.structuredContent.adcp_error.code, 'INVALID_REQUEST');
    });

    it('rejects include_history on protocol task polling aliases because history is not stored', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const owned = await taskRegistry.create({
        tool: 'sync_creatives',
        accountId: 'acct_1',
        ownerScope: 'account:acct_1',
      });
      await taskRegistry.complete(
        owned.taskId,
        { accountId: 'acct_1', ownerScope: 'account:acct_1' },
        {
          creatives: [{ creative_id: 'cr_1' }],
        }
      );
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        resolveAccount: async () => ({ id: 'acct_1' }),
      });

      const status = await callToolRaw(server, 'get_task_status', {
        task_id: owned.taskId,
        include_history: true,
        account: { account_id: 'acct_1' },
      });
      assert.strictEqual(status.isError, true);
      assert.strictEqual(status.structuredContent.adcp_error.code, 'INVALID_REQUEST');
      assert.match(status.structuredContent.adcp_error.message, /include_history/);

      const listed = await callToolRaw(server, 'list_tasks', {
        include_history: true,
        account: { account_id: 'acct_1' },
      });
      assert.strictEqual(listed.isError, true);
      assert.strictEqual(listed.structuredContent.adcp_error.code, 'INVALID_REQUEST');
      assert.match(listed.structuredContent.adcp_error.message, /include_history/);
    });

    it('validates protocol task tool responses on the built server', async () => {
      const invalidTask = {
        taskId: 'task_invalid_status',
        tool: 'sync_creatives',
        accountId: 'acct_1',
        ownerScope: 'api_key:buyer-1',
        status: 'not-a-real-status',
        createdAt: '2026-05-01T00:00:00.000Z',
        updatedAt: '2026-05-01T00:01:00.000Z',
      };
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        validation: { responses: 'strict' },
        taskRegistry: {
          scopeVersion: 1,
          async create(opts) {
            return {
              taskId: invalidTask.taskId,
              accountId: opts.accountId,
              ownerScope: opts.ownerScope ?? `account:${opts.accountId}`,
            };
          },
          async getTask(taskId) {
            return taskId === invalidTask.taskId ? invalidTask : null;
          },
          async list() {
            return { tasks: [invalidTask] };
          },
          async complete() {},
          async fail() {},
          async updateProgress() {},
          _registerBackground() {},
          async awaitTask() {},
          async _awaitTaskUnsafe() {},
        },
        resolveAccountFromAuth: async () => ({ id: 'acct_1' }),
      });
      const buyerOne = { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-1' } } };

      const status = await callToolRaw(server, 'get_task_status', { task_id: invalidTask.taskId }, buyerOne);
      assert.strictEqual(status.isError, true);
      assert.strictEqual(status.structuredContent.adcp_error.code, 'VALIDATION_ERROR');

      const listed = await callToolRaw(server, 'list_tasks', {}, buyerOne);
      assert.strictEqual(listed.isError, true);
      assert.strictEqual(listed.structuredContent.adcp_error.code, 'VALIDATION_ERROR');
    });

    it('projects a decorating registry ext onto get_task_status and list_tasks items', async () => {
      const inner = createInMemoryTaskRegistry();
      const held = await inner.create({ tool: 'create_media_buy', accountId: 'acct_1', ownerScope: 'api_key:buyer-1' });
      const ext = { acme: { media_buy_id: 'mb_42', campaign_link: 'https://acme.example/c/42' } };
      // A vendor decorator attaches the extension at read time; the built-in registry never stores it.
      const taskRegistry = {
        ...inner,
        getTask: async (taskId, scope) => {
          const record = await inner.getTask(taskId, scope);
          return record && record.taskId === held.taskId ? { ...record, ext } : record;
        },
        list: async opts => {
          const listed = await inner.list(opts);
          return { ...listed, tasks: listed.tasks.map(t => (t.taskId === held.taskId ? { ...t, ext } : t)) };
        },
      };
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        resolveAccountFromAuth: async () => ({ id: 'acct_1' }),
      });
      const buyerOne = { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-1' } } };

      const status = await callTool(server, 'get_task_status', { task_id: held.taskId }, buyerOne);
      assert.strictEqual(status.status, 'submitted');
      assert.deepStrictEqual(status.ext, ext);

      const listed = await callTool(server, 'list_tasks', {}, buyerOne);
      assert.strictEqual(listed.tasks.length, 1);
      assert.deepStrictEqual(listed.tasks[0].ext, ext);
    });

    it('answers get_task_status/list_tasks from the scoped AdCP task registry only', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const owned = await taskRegistry.create({
        tool: 'sync_creatives',
        accountId: 'acct_1',
        ownerScope: 'api_key:buyer-1',
        hasWebhook: true,
      });
      await taskRegistry.complete(
        owned.taskId,
        { accountId: 'acct_1', ownerScope: 'api_key:buyer-1' },
        {
          creatives: [{ creative_id: 'cr_1' }],
        }
      );
      const other = await taskRegistry.create({
        tool: 'activate_signal',
        accountId: 'acct_2',
        ownerScope: 'api_key:buyer-2',
      });

      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        resolveAccountFromAuth: async ctx => ({
          id:
            ctx.authInfo?.credential?.kind === 'api_key' && ctx.authInfo.credential.key_id === 'buyer-1'
              ? 'acct_1'
              : 'acct_2',
        }),
      });

      const buyerOne = { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-1' } } };
      const buyerTwo = { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-2' } } };

      const status = await callTool(
        server,
        'get_task_status',
        { task_id: owned.taskId, include_result: true, context: { trace_id: 'trace_1' } },
        buyerOne
      );
      assert.strictEqual(status.task_id, owned.taskId);
      assert.strictEqual(status.status, 'completed');
      assert.strictEqual(status.task_type, 'sync_creatives');
      assert.strictEqual(status.protocol, 'media-buy');
      assert.strictEqual(status.has_webhook, true);
      assert.strictEqual(status.adcp_version, toReleasePrecisionVersion(DEFAULT_ADCP_VERSION));
      assert.deepStrictEqual(status.result, { creatives: [{ creative_id: 'cr_1' }] });
      assert.deepStrictEqual(status.context, { trace_id: 'trace_1' });

      const failed = await taskRegistry.create({
        tool: 'sync_creatives',
        accountId: 'acct_1',
        ownerScope: 'api_key:buyer-1',
      });
      const failure = { code: 'SERVICE_UNAVAILABLE', message: 'seller unavailable', recovery: 'transient' };
      const failureArtifact = { errors: [failure] };
      await taskRegistry.fail(
        failed.taskId,
        { accountId: 'acct_1', ownerScope: 'api_key:buyer-1' },
        failure,
        failureArtifact
      );
      const failedWithoutResult = await callTool(server, 'get_task_status', { task_id: failed.taskId }, buyerOne);
      assert.strictEqual(failedWithoutResult.status, 'failed');
      assert.strictEqual(failedWithoutResult.result, undefined);
      const failedWithResult = await callTool(
        server,
        'get_task_status',
        { task_id: failed.taskId, include_result: true },
        buyerOne
      );
      assert.deepStrictEqual(failedWithResult.result, failureArtifact);
      assert.strictEqual(failedWithResult.error.code, 'SERVICE_UNAVAILABLE');

      const crossTenant = await callToolRaw(server, 'get_task_status', { task_id: owned.taskId }, buyerTwo);
      assert.strictEqual(crossTenant.isError, true);
      assert.strictEqual(crossTenant.structuredContent.adcp_error.code, 'REFERENCE_NOT_FOUND');

      const listed = await callTool(
        server,
        'list_tasks',
        {
          filters: { protocols: ['media-buy'], statuses: ['completed'], context_contains: 'cr_1', has_webhook: true },
          pagination: { max_results: 1 },
        },
        buyerOne
      );
      assert.strictEqual(listed.query_summary.total_matching, 1);
      assert.strictEqual(listed.query_summary.returned, 1);
      assert.deepStrictEqual(listed.query_summary.status_breakdown, { completed: 1 });
      assert.strictEqual(listed.tasks.length, 1);
      assert.strictEqual(listed.tasks[0].task_id, owned.taskId);
      assert.strictEqual(listed.tasks[0].task_type, 'sync_creatives');
      assert.strictEqual(listed.tasks[0].has_webhook, true);
      assert.strictEqual(listed.pagination.total_count, 1);
      assert.strictEqual(listed.adcp_version, toReleasePrecisionVersion(DEFAULT_ADCP_VERSION));

      const buyerTwoList = await callTool(
        server,
        'list_tasks',
        { filters: { task_ids: [owned.taskId, other.taskId] } },
        buyerTwo
      );
      assert.strictEqual(buyerTwoList.tasks.length, 1);
      assert.strictEqual(buyerTwoList.tasks[0].task_id, other.taskId);

      const badCursor = await callToolRaw(server, 'list_tasks', { pagination: { cursor: 'not-a-number' } }, buyerOne);
      assert.strictEqual(badCursor.isError, true);
      assert.strictEqual(badCursor.structuredContent.adcp_error.code, 'INVALID_REQUEST');
      assert.strictEqual(badCursor.structuredContent.adcp_version, toReleasePrecisionVersion(DEFAULT_ADCP_VERSION));

      const opaqueTaskId = 'opaque_' + 'x'.repeat(160);
      const opaque = await taskRegistry.create({
        tool: 'sync_creatives',
        accountId: 'acct_1',
        ownerScope: 'api_key:buyer-1',
        overrideTaskId: opaqueTaskId,
      });
      await taskRegistry.complete(
        opaque.taskId,
        { accountId: 'acct_1', ownerScope: 'api_key:buyer-1' },
        {
          creatives: [{ creative_id: 'cr_opaque' }],
        }
      );
      const opaqueStatus = await callTool(server, 'get_task_status', { task_id: opaqueTaskId }, buyerOne);
      assert.strictEqual(opaqueStatus.task_id, opaqueTaskId);

      const tooManyTaskIds = await callToolRaw(
        server,
        'list_tasks',
        { filters: { task_ids: Array.from({ length: 101 }, (_, i) => `task_${i}`) } },
        buyerOne
      );
      assert.strictEqual(tooManyTaskIds.isError, true);
      assert.strictEqual(tooManyTaskIds.structuredContent.adcp_error.code, 'INVALID_REQUEST');
    });

    it('returns a produced rejected artifact only when include_result is true', async () => {
      const now = new Date().toISOString();
      const record = {
        taskId: 'task_rejected_artifact',
        tool: 'sync_creatives',
        accountId: 'acct_1',
        ownerScope: 'api_key:buyer-1',
        status: 'rejected',
        statusMessage: 'Business policy declined the request',
        result: { errors: [{ code: 'POLICY_VIOLATION', message: 'rejected by policy' }] },
        createdAt: now,
        updatedAt: now,
      };
      const taskRegistry = {
        scopeVersion: 1,
        create: async opts => ({
          taskId: record.taskId,
          accountId: opts.accountId,
          ownerScope: opts.ownerScope ?? `account:${opts.accountId}`,
        }),
        getTask: async taskId => (taskId === record.taskId ? record : null),
        complete: async () => {},
        fail: async () => {},
        updateProgress: async () => {},
        _registerBackground: () => {},
        awaitTask: async () => {},
        _awaitTaskUnsafe: async () => {},
      };
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        resolveAccountFromAuth: async () => ({ id: 'acct_1' }),
      });
      const buyer = { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-1' } } };
      const summary = await callTool(server, 'get_task_status', { task_id: record.taskId }, buyer);
      assert.strictEqual(summary.status, 'rejected');
      assert.strictEqual(summary.completed_at, now);
      assert.strictEqual(summary.message, record.statusMessage);
      assert.strictEqual(summary.error, undefined, 'a business rejection is not a structured execution error');
      assert.strictEqual(summary.result, undefined);
      const detailed = await callTool(
        server,
        'get_task_status',
        { task_id: record.taskId, include_result: true },
        buyer
      );
      assert.strictEqual(detailed.status, 'rejected');
      assert.strictEqual(detailed.message, record.statusMessage);
      assert.strictEqual(detailed.error, undefined);
      assert.deepStrictEqual(detailed.result, record.result);
    });

    it('polls and lists every task type newly admitted by the 3.2 enum', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const taskTypes = [
        'buy_products',
        'accept_proposal',
        'control_media_buy',
        'request_proposals',
        'refine_proposals',
        'decline_proposals',
        'sync_agent_notification_configs',
        'build_creative',
        'preview_creative',
        'update_rights',
      ];
      const tasks = [];
      for (const tool of taskTypes) {
        const task = await taskRegistry.create({
          tool,
          accountId: 'acct_1',
          ownerScope: 'api_key:buyer-1',
        });
        await taskRegistry.complete(
          task.taskId,
          { accountId: 'acct_1', ownerScope: 'api_key:buyer-1' },
          {
            outcome: 'completed',
          }
        );
        tasks.push(task);
      }
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        resolveAccountFromAuth: async () => ({ id: 'acct_1' }),
      });
      const buyer = { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-1' } } };

      for (let index = 0; index < tasks.length; index++) {
        const status = await callTool(server, 'get_task_status', { task_id: tasks[index].taskId }, buyer);
        assert.strictEqual(status.task_type, taskTypes[index]);
      }
      const listed = await callTool(
        server,
        'list_tasks',
        { filters: { task_ids: tasks.map(task => task.taskId) } },
        buyer
      );
      assert.deepStrictEqual(new Set(listed.tasks.map(task => task.task_type)), new Set(taskTypes));
      assert.strictEqual(listed.tasks.find(task => task.task_type === 'build_creative').domain, 'creative');
    });

    it('uses the task protocol map for media-buy event task filters', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const owned = await taskRegistry.create({
        tool: 'sync_event_sources',
        accountId: 'acct_1',
        ownerScope: 'api_key:buyer-1',
      });
      await taskRegistry.complete(
        owned.taskId,
        { accountId: 'acct_1', ownerScope: 'api_key:buyer-1' },
        {
          event_sources: [{ event_source_id: 'evt_1' }],
        }
      );
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        resolveAccountFromAuth: async () => ({ id: 'acct_1' }),
      });
      const buyerOne = { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-1' } } };

      const status = await callTool(server, 'get_task_status', { task_id: owned.taskId }, buyerOne);
      assert.strictEqual(status.protocol, 'media-buy');

      const mediaBuy = await callTool(server, 'list_tasks', { filters: { protocol: 'media-buy' } }, buyerOne);
      assert.strictEqual(mediaBuy.tasks.length, 1);
      assert.strictEqual(mediaBuy.tasks[0].task_id, owned.taskId);

      const measurement = await callTool(server, 'list_tasks', { filters: { protocol: 'measurement' } }, buyerOne);
      assert.deepStrictEqual(measurement.tasks, []);
    });

    it('does not leak tasks between credentials that resolve to the same account', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const owned = await taskRegistry.create({
        tool: 'sync_creatives',
        accountId: 'acct_shared',
        ownerScope: 'api_key:buyer-1',
      });
      await taskRegistry.complete(
        owned.taskId,
        { accountId: 'acct_shared', ownerScope: 'api_key:buyer-1' },
        {
          creatives: [{ creative_id: 'cr_1' }],
        }
      );
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        resolveAccountFromAuth: async () => ({ id: 'acct_shared' }),
      });
      const buyerTwo = { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-2' } } };

      const status = await callToolRaw(server, 'get_task_status', { task_id: owned.taskId }, buyerTwo);
      assert.strictEqual(status.isError, true);
      assert.strictEqual(status.structuredContent.adcp_error.code, 'REFERENCE_NOT_FOUND');

      const listed = await callTool(server, 'list_tasks', { filters: { task_ids: [owned.taskId] } }, buyerTwo);
      assert.deepStrictEqual(listed.tasks, []);
    });

    it('uses sessionKey ahead of shared credentials for task alias ownership', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const channelA = await taskRegistry.create({
        tool: 'sync_creatives',
        accountId: 'acct_shared',
        ownerScope: 'session:channel-a',
      });
      await taskRegistry.complete(
        channelA.taskId,
        { accountId: 'acct_shared', ownerScope: 'session:channel-a' },
        {
          creatives: [{ creative_id: 'cr_a' }],
        }
      );
      const channelB = await taskRegistry.create({
        tool: 'sync_creatives',
        accountId: 'acct_shared',
        ownerScope: 'session:channel-b',
      });
      await taskRegistry.complete(
        channelB.taskId,
        { accountId: 'acct_shared', ownerScope: 'session:channel-b' },
        {
          creatives: [{ creative_id: 'cr_b' }],
        }
      );
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        resolveAccountFromAuth: async () => ({ id: 'acct_shared' }),
        resolveSessionKey: async ({ params }) => params?.context?.publisher_account_id,
      });
      const sharedCredential = { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-1' } } };

      const owned = await callTool(
        server,
        'get_task_status',
        { task_id: channelA.taskId, context: { publisher_account_id: 'channel-a' } },
        sharedCredential
      );
      assert.strictEqual(owned.task_id, channelA.taskId);

      const crossSession = await callToolRaw(
        server,
        'get_task_status',
        { task_id: channelA.taskId, context: { publisher_account_id: 'channel-b' } },
        sharedCredential
      );
      assert.strictEqual(crossSession.isError, true);
      assert.strictEqual(crossSession.structuredContent.adcp_error.code, 'REFERENCE_NOT_FOUND');

      const listed = await callTool(
        server,
        'list_tasks',
        {
          filters: { task_ids: [channelA.taskId, channelB.taskId] },
          context: { publisher_account_id: 'channel-b' },
        },
        sharedCredential
      );
      assert.deepStrictEqual(
        listed.tasks.map(task => task.task_id),
        [channelB.taskId]
      );
    });

    it('filters list_tasks datetime boundaries by instant, not lexicographic string order', async () => {
      const tasks = [
        {
          taskId: 'task_equal_boundary',
          tool: 'sync_creatives',
          accountId: 'acct_1',
          ownerScope: 'api_key:buyer-1',
          status: 'completed',
          createdAt: '2026-05-01T05:00:00.000Z',
          updatedAt: '2026-05-01T05:00:00.000Z',
          result: { creatives: [{ creative_id: 'cr_equal' }] },
        },
        {
          taskId: 'task_after_boundary',
          tool: 'sync_creatives',
          accountId: 'acct_1',
          ownerScope: 'api_key:buyer-1',
          status: 'completed',
          createdAt: '2026-05-01T05:01:00.000Z',
          updatedAt: '2026-05-01T05:01:00.000Z',
          result: { creatives: [{ creative_id: 'cr_after' }] },
        },
      ];
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry: {
          scopeVersion: 1,
          async create(opts) {
            return {
              taskId: 'unused',
              accountId: opts.accountId,
              ownerScope: opts.ownerScope ?? `account:${opts.accountId}`,
            };
          },
          async getTask(taskId) {
            return tasks.find(task => task.taskId === taskId) ?? null;
          },
          async list() {
            return { tasks };
          },
          async complete() {},
          async fail() {},
          async updateProgress() {},
          _registerBackground() {},
          async awaitTask() {},
          async _awaitTaskUnsafe() {},
        },
        resolveAccountFromAuth: async () => ({ id: 'acct_1' }),
      });
      const buyerOne = { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-1' } } };

      const listed = await callTool(
        server,
        'list_tasks',
        { filters: { created_after: '2026-05-01T00:00:00-05:00' } },
        buyerOne
      );
      assert.deepStrictEqual(
        listed.tasks.map(task => task.task_id),
        ['task_after_boundary']
      );
    });

    it('defensively rechecks owner scope after custom taskRegistry.list results', async () => {
      const task = {
        taskId: 'task_owned_by_buyer_1',
        tool: 'sync_creatives',
        accountId: 'acct_shared',
        ownerScope: 'api_key:buyer-1',
        status: 'completed',
        createdAt: '2026-05-01T00:00:00.000Z',
        updatedAt: '2026-05-01T00:01:00.000Z',
        result: { creatives: [{ creative_id: 'cr_1' }] },
      };
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry: {
          scopeVersion: 1,
          async create(opts) {
            return {
              taskId: task.taskId,
              accountId: opts.accountId,
              ownerScope: opts.ownerScope ?? `account:${opts.accountId}`,
            };
          },
          async getTask(taskId) {
            return taskId === task.taskId ? task : null;
          },
          async list() {
            return { tasks: [task] };
          },
          async complete() {},
          async fail() {},
          async updateProgress() {},
          _registerBackground() {},
          async awaitTask() {},
          async _awaitTaskUnsafe() {},
        },
        resolveAccountFromAuth: async () => ({ id: 'acct_shared' }),
      });
      const buyerTwo = { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-2' } } };

      const listed = await callTool(server, 'list_tasks', { filters: { task_ids: [task.taskId] } }, buyerTwo);
      assert.deepStrictEqual(listed.tasks, []);
    });

    it('does not ignore explicit task-query accounts when explicit resolution is unavailable', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const owned = await taskRegistry.create({
        tool: 'sync_creatives',
        accountId: 'acct_auth',
        ownerScope: 'api_key:buyer-1',
      });
      await taskRegistry.complete(
        owned.taskId,
        { accountId: 'acct_auth', ownerScope: 'api_key:buyer-1' },
        {
          creatives: [{ creative_id: 'cr_1' }],
        }
      );
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        resolveAccountFromAuth: async () => ({ id: 'acct_auth' }),
      });
      const buyerOne = { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-1' } } };

      const status = await callToolRaw(
        server,
        'get_task_status',
        { task_id: owned.taskId, account: { account_id: 'acct_other' } },
        buyerOne
      );
      assert.strictEqual(status.isError, true);
      assert.strictEqual(status.structuredContent.adcp_error.code, 'ACCOUNT_NOT_FOUND');

      const listed = await callToolRaw(
        server,
        'list_tasks',
        { account: { account_id: 'acct_other' }, filters: { task_ids: [owned.taskId] } },
        buyerOne
      );
      assert.strictEqual(listed.isError, true);
      assert.strictEqual(listed.structuredContent.adcp_error.code, 'ACCOUNT_NOT_FOUND');
    });

    it('serves legacy ownerless task records only through account-fallback scope', async () => {
      const task = {
        taskId: 'task_legacy_ownerless',
        tool: 'sync_creatives',
        accountId: 'acct_legacy',
        status: 'completed',
        createdAt: '2026-05-01T00:00:00.000Z',
        updatedAt: '2026-05-01T00:01:00.000Z',
        result: { creatives: [{ creative_id: 'cr_legacy' }] },
      };
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry: {
          scopeVersion: 1,
          async create(opts) {
            return {
              taskId: task.taskId,
              accountId: opts.accountId,
              ownerScope: opts.ownerScope ?? `account:${opts.accountId}`,
            };
          },
          async getTask(taskId) {
            return taskId === task.taskId ? task : null;
          },
          async list() {
            return { tasks: [task] };
          },
          async complete() {},
          async fail() {},
          async updateProgress() {},
          _registerBackground() {},
          async awaitTask() {},
          async _awaitTaskUnsafe() {},
        },
        resolveAccount: async ref => ({ id: ref.account_id }),
      });

      const status = await callToolRaw(server, 'get_task_status', {
        task_id: task.taskId,
        account: { account_id: 'acct_legacy' },
      });
      assert.notStrictEqual(status.isError, true, JSON.stringify(status.structuredContent));
      assert.strictEqual(status.structuredContent.task_id, task.taskId);

      const listed = await callTool(server, 'list_tasks', {
        account: { account_id: 'acct_legacy' },
        filters: { task_ids: [task.taskId] },
      });
      assert.strictEqual(listed.tasks.length, 1);
      assert.strictEqual(listed.tasks[0].task_id, task.taskId);

      const credentialScoped = await callToolRaw(
        server,
        'get_task_status',
        {
          task_id: task.taskId,
          account: { account_id: 'acct_legacy' },
        },
        { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-1' } } }
      );
      assert.strictEqual(credentialScoped.isError, true);
      assert.strictEqual(credentialScoped.structuredContent.adcp_error.code, 'REFERENCE_NOT_FOUND');
    });

    it('applies authInfo credential scanning to protocol task aliases', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const owned = await taskRegistry.create({
        tool: 'sync_creatives',
        accountId: 'acct_1',
        ownerScope: 'api_key:buyer-1',
      });
      await taskRegistry.complete(
        owned.taskId,
        { accountId: 'acct_1', ownerScope: 'api_key:buyer-1' },
        {
          creatives: [{ creative_id: 'cr_1' }],
        }
      );
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        credentialPolicy: { policy: 'authInfo-only', scanAuthInfo: true },
        resolveAccountFromAuth: async () => ({ id: 'acct_1' }),
      });
      const extra = {
        authInfo: {
          credential: { kind: 'api_key', key_id: 'buyer-1' },
          extra: { upstream_access_token: 'sekret' },
        },
      };

      const status = await callToolRaw(server, 'get_task_status', { task_id: owned.taskId }, extra);
      assert.strictEqual(status.isError, true);
      assert.strictEqual(status.structuredContent.adcp_error.code, 'PERMISSION_DENIED');
      assert.strictEqual(status.structuredContent.adcp_version, toReleasePrecisionVersion(DEFAULT_ADCP_VERSION));

      const listed = await callToolRaw(server, 'list_tasks', {}, extra);
      assert.strictEqual(listed.isError, true);
      assert.strictEqual(listed.structuredContent.adcp_error.code, 'PERMISSION_DENIED');
      assert.strictEqual(listed.structuredContent.adcp_version, toReleasePrecisionVersion(DEFAULT_ADCP_VERSION));

      const contextLeak = await callToolRaw(
        server,
        'get_task_status',
        { task_id: owned.taskId, context: { upstream_access_token: 'sekret-context' } },
        { authInfo: { credential: { kind: 'api_key', key_id: 'buyer-1' } } }
      );
      assert.strictEqual(contextLeak.isError, true);
      assert.strictEqual(contextLeak.structuredContent.adcp_error.code, 'PERMISSION_DENIED');
      assert.strictEqual(contextLeak.structuredContent.context, undefined);
      assert.ok(!JSON.stringify(contextLeak).includes('sekret-context'));
    });

    it('fails closed when task polling has no account scope', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const owned = await taskRegistry.create({ tool: 'sync_creatives', accountId: 'acct_1' });
      await taskRegistry.complete(
        owned.taskId,
        { accountId: 'acct_1', ownerScope: 'account:acct_1' },
        {
          creatives: [{ creative_id: 'cr_1' }],
        }
      );
      const other = await taskRegistry.create({ tool: 'activate_signal', accountId: 'acct_2' });
      const server = createAdcpServer({ name: 'Test', version: '1.0.0', taskRegistry });

      const status = await callToolRaw(server, 'get_task_status', { task_id: owned.taskId, include_result: true });
      assert.strictEqual(status.isError, true);
      assert.strictEqual(status.structuredContent.adcp_error.code, 'REFERENCE_NOT_FOUND');

      const listed = await callTool(server, 'list_tasks', { filters: { task_ids: [owned.taskId, other.taskId] } });
      assert.deepStrictEqual(listed.tasks, []);
    });

    it('returns ACCOUNT_REQUIRED when auth-derived task scope cannot select an account', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const owned = await taskRegistry.create({ tool: 'sync_creatives', accountId: 'acct_1' });
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        stateStore: new InMemoryStateStore(),
        resolveAccountFromAuth: async () => null,
      });

      const status = await callToolRaw(server, 'get_task_status', { task_id: owned.taskId });
      assert.strictEqual(status.isError, true);
      assert.strictEqual(status.structuredContent.adcp_error.code, 'ACCOUNT_REQUIRED');
      assert.strictEqual(status.structuredContent.adcp_error.recovery, 'correctable');
      assert.strictEqual(status.structuredContent.adcp_error.field, 'account');
      assert.match(status.structuredContent.adcp_error.suggestion, /list_accounts|pass account/i);

      const listed = await callToolRaw(server, 'list_tasks', {});
      assert.strictEqual(listed.isError, true);
      assert.strictEqual(listed.structuredContent.adcp_error.code, 'ACCOUNT_REQUIRED');
      assert.strictEqual(listed.structuredContent.adcp_error.recovery, 'correctable');
      assert.strictEqual(listed.structuredContent.adcp_error.field, 'account');
      assert.match(listed.structuredContent.adcp_error.suggestion, /list_accounts|pass account/i);

      const throwingServer = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        stateStore: new InMemoryStateStore(),
        resolveAccountFromAuth: async () => {
          throw adcpError('ACCOUNT_NOT_FOUND', { message: 'credential did not select an account' });
        },
      });
      const projected = await callToolRaw(throwingServer, 'get_task_status', { task_id: owned.taskId });
      assert.strictEqual(projected.structuredContent.adcp_error.code, 'ACCOUNT_REQUIRED');
      assert.strictEqual(projected.structuredContent.adcp_error.field, 'account');
    });

    it('returns ACCOUNT_NOT_FOUND for explicit nonexistent task-query accounts', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const owned = await taskRegistry.create({ tool: 'sync_creatives', accountId: 'acct_1' });
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        resolveAccount: async () => null,
      });

      const status = await callToolRaw(server, 'get_task_status', {
        task_id: owned.taskId,
        account: { account_id: 'missing' },
      });
      assert.strictEqual(status.isError, true);
      assert.strictEqual(status.structuredContent.adcp_error.code, 'ACCOUNT_NOT_FOUND');

      const listed = await callToolRaw(server, 'list_tasks', {
        account: { account_id: 'missing' },
        filters: { task_ids: [owned.taskId] },
      });
      assert.strictEqual(listed.isError, true);
      assert.strictEqual(listed.structuredContent.adcp_error.code, 'ACCOUNT_NOT_FOUND');
    });

    it('applies responseEnhancer once on protocol task account-resolution errors', async () => {
      const taskRegistry = createInMemoryTaskRegistry();
      const owned = await taskRegistry.create({ tool: 'sync_creatives', accountId: 'acct_1' });
      let enhancerCalls = 0;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        taskRegistry,
        resolveAccount: async () => {
          throw new Error('account-db-down');
        },
        responseEnhancer: response => {
          enhancerCalls += 1;
          response.structuredContent = {
            ...(response.structuredContent ?? {}),
            enhancer_calls: enhancerCalls,
          };
        },
      });

      const status = await callToolRaw(server, 'get_task_status', {
        task_id: owned.taskId,
        account: { account_id: 'acct_1' },
      });
      assert.strictEqual(status.isError, true);
      assert.strictEqual(status.structuredContent.adcp_error.code, 'SERVICE_UNAVAILABLE');
      assert.strictEqual(status.structuredContent.enhancer_calls, 1);
      assert.strictEqual(enhancerCalls, 1);
    });
  });

  describe('duplicate tool logging', () => {
    it('logs warning when tool registered by multiple domains', () => {
      const warnings = [];
      createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        logger: {
          debug() {},
          info() {},
          warn(msg) {
            warnings.push(msg);
          },
          error() {},
        },
        mediaBuy: {
          listCreativeFormats: async () => ({ formats: [] }),
        },
        creative: {
          listCreativeFormats: async () => ({ formats: [] }),
        },
      });
      assert.ok(warnings.some(w => w.includes('list_creative_formats') && w.includes('already registered')));
    });
  });

  describe('eventTracking domain', () => {
    it('registers event tracking utilities without advertising an unrelated protocol domain', async () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        eventTracking: {
          syncEventSources: async () => ({ event_sources: [] }),
          logEvent: async () => ({ accepted: true }),
          syncAudiences: async () => ({ audiences: [] }),
          syncCatalogs: async () => ({ catalogs: [] }),
        },
      });
      const tools = registeredTools(server);
      assert.ok(tools.includes('sync_event_sources'));
      assert.ok(tools.includes('log_event'));
      assert.ok(tools.includes('sync_audiences'));
      assert.ok(tools.includes('sync_catalogs'));

      const caps = await callTool(server, 'get_adcp_capabilities', {});
      assert.deepStrictEqual(caps.supported_protocols, []);
    });
  });

  describe('tool annotations', () => {
    it('sets readOnlyHint on read tools', () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
        },
      });
      const tool = registeredTool(server, 'get_products');
      assert.strictEqual(tool.annotations.readOnlyHint, true);
    });

    it('sets destructiveHint false on mutation tools', () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
          createMediaBuy: async () => ({ media_buy_id: 'mb1', packages: [] }),
        },
      });
      const tool = registeredTool(server, 'create_media_buy');
      assert.strictEqual(tool.annotations.readOnlyHint, false);
      assert.strictEqual(tool.annotations.destructiveHint, false);
    });

    it('sets destructiveHint true on destructive tools', () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        governance: {
          deletePropertyList: async () => ({ deleted: true }),
        },
      });
      const tool = registeredTool(server, 'delete_property_list');
      assert.strictEqual(tool.annotations.destructiveHint, true);
    });

    it('sets idempotentHint on sync tools', () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          syncCreatives: async () => ({ creatives: [] }),
        },
      });
      const tool = registeredTool(server, 'sync_creatives');
      assert.strictEqual(tool.annotations.idempotentHint, true);
    });

    it('does not advertise keyless get_creative_features calls as idempotent', () => {
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        governance: {
          getCreativeFeatures: async () => ({ features: [] }),
        },
      });
      const tool = registeredTool(server, 'get_creative_features');
      assert.strictEqual(tool.annotations.readOnlyHint, false);
      assert.strictEqual(tool.annotations.destructiveHint, false);
      assert.strictEqual(tool.annotations.idempotentHint, undefined);
    });
  });

  describe('unknown handler key warning', () => {
    it('warns when handler key is not recognized (typo)', () => {
      const warnings = [];
      createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        logger: {
          debug() {},
          info() {},
          warn(msg) {
            warnings.push(msg);
          },
          error() {},
        },
        mediaBuy: {
          getProduct: async () => ({ products: [] }), // typo: getProduct instead of getProducts
        },
      });
      assert.ok(warnings.some(w => w.includes('Unknown handler key "getProduct"')));
    });

    it('does not warn on valid handler keys', () => {
      const warnings = [];
      createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        logger: {
          debug() {},
          info() {},
          warn(msg) {
            warnings.push(msg);
          },
          error() {},
        },
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
        },
      });
      assert.ok(!warnings.some(w => w.includes('Unknown handler key')));
    });
  });

  describe('state store', () => {
    it('provides ctx.store to handlers (InMemoryStateStore by default)', async () => {
      let receivedStore;
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        mediaBuy: {
          getProducts: async (params, ctx) => {
            receivedStore = ctx.store;
            return { products: [] };
          },
        },
      });

      await callTool(server, 'get_products', { buying_mode: 'brief', brief: 'test' });
      assert.ok(receivedStore);
      assert.strictEqual(typeof receivedStore.get, 'function');
      assert.strictEqual(typeof receivedStore.put, 'function');
      assert.strictEqual(typeof receivedStore.delete, 'function');
      assert.strictEqual(typeof receivedStore.list, 'function');
    });

    it('accepts a custom state store', async () => {
      const store = new InMemoryStateStore();
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        resolveAccount: async ref => ({ id: ref.account_id }),
        stateStore: store,
        mediaBuy: {
          createMediaBuy: async (params, ctx) => {
            const buy = { media_buy_id: 'mb_1', status: 'active', packages: [] };
            await ctx.store.put('media_buys', buy.media_buy_id, buy);
            return buy;
          },
          getMediaBuys: async (params, ctx) => {
            const result = await ctx.store.list('media_buys');
            return { media_buys: result.items };
          },
        },
      });

      // Create a media buy
      await callTool(server, 'create_media_buy', {
        account: { account_id: 'a1' },
        brand: { brand_id: 'b1' },
        start_time: '2026-01-01T00:00:00Z',
        end_time: '2026-02-01T00:00:00Z',
      });

      // Verify it's in the store
      assert.strictEqual(store.size('media_buys'), 1);
      const stored = await store.get('media_buys', 'mb_1');
      assert.strictEqual(stored.status, 'active');

      // Read it back through the handler
      const buys = await callTool(server, 'get_media_buys', {});
      assert.strictEqual(buys.media_buys.length, 1);
      assert.strictEqual(buys.media_buys[0].media_buy_id, 'mb_1');
    });

    it('shares state store across domain handlers', async () => {
      const store = new InMemoryStateStore();
      const server = createAdcpServer({
        name: 'Test',
        version: '1.0.0',
        stateStore: store,
        mediaBuy: {
          getProducts: async (params, ctx) => {
            await ctx.store.put('shared', 'flag', { set_by: 'mediaBuy' });
            return { products: [] };
          },
        },
        signals: {
          getSignals: async (params, ctx) => {
            const flag = await ctx.store.get('shared', 'flag');
            return { signals: [{ signal_id: 'test', source: flag?.set_by }] };
          },
        },
      });

      await callTool(server, 'get_products', { buying_mode: 'brief', brief: 'test' });
      const result = await callTool(server, 'get_signals', {});
      assert.strictEqual(result.signals[0].source, 'mediaBuy');
    });
  });

  describe('InMemoryStateStore', () => {
    it('get returns null for missing documents', async () => {
      const store = new InMemoryStateStore();
      const result = await store.get('col', 'missing');
      assert.strictEqual(result, null);
    });

    it('put and get roundtrip', async () => {
      const store = new InMemoryStateStore();
      await store.put('col', 'id1', { name: 'test', value: 42 });
      const result = await store.get('col', 'id1');
      assert.deepStrictEqual(result, { name: 'test', value: 42 });
    });

    it('put overwrites existing documents', async () => {
      const store = new InMemoryStateStore();
      await store.put('col', 'id1', { v: 1 });
      await store.put('col', 'id1', { v: 2 });
      const result = await store.get('col', 'id1');
      assert.strictEqual(result.v, 2);
    });

    it('delete returns true for existing, false for missing', async () => {
      const store = new InMemoryStateStore();
      await store.put('col', 'id1', { v: 1 });
      assert.strictEqual(await store.delete('col', 'id1'), true);
      assert.strictEqual(await store.delete('col', 'id1'), false);
      assert.strictEqual(await store.get('col', 'id1'), null);
    });

    it('list returns all documents in collection', async () => {
      const store = new InMemoryStateStore();
      await store.put('buys', 'mb1', { status: 'active' });
      await store.put('buys', 'mb2', { status: 'paused' });
      await store.put('other', 'x', { unrelated: true });

      const result = await store.list('buys');
      assert.strictEqual(result.items.length, 2);
    });

    it('list filters by field values', async () => {
      const store = new InMemoryStateStore();
      await store.put('buys', 'mb1', { status: 'active' });
      await store.put('buys', 'mb2', { status: 'paused' });
      await store.put('buys', 'mb3', { status: 'active' });

      const result = await store.list('buys', { filter: { status: 'active' } });
      assert.strictEqual(result.items.length, 2);
    });

    it('list respects limit', async () => {
      const store = new InMemoryStateStore();
      for (let i = 0; i < 10; i++) {
        await store.put('col', `id${i}`, { i });
      }

      const result = await store.list('col', { limit: 3 });
      assert.strictEqual(result.items.length, 3);
      assert.ok(result.nextCursor);
    });

    it('get returns a copy (mutations do not affect store)', async () => {
      const store = new InMemoryStateStore();
      await store.put('col', 'id1', { name: 'original' });
      const result = await store.get('col', 'id1');
      result.name = 'mutated';
      const result2 = await store.get('col', 'id1');
      assert.strictEqual(result2.name, 'original');
    });

    it('patch merges fields into existing document', async () => {
      const store = new InMemoryStateStore();
      await store.put('col', 'id1', { status: 'active', budget: 1000 });
      await store.patch('col', 'id1', { status: 'paused' });
      const result = await store.get('col', 'id1');
      assert.strictEqual(result.status, 'paused');
      assert.strictEqual(result.budget, 1000);
    });

    it('patch creates document if it does not exist', async () => {
      const store = new InMemoryStateStore();
      await store.patch('col', 'id1', { status: 'new' });
      const result = await store.get('col', 'id1');
      assert.strictEqual(result.status, 'new');
    });

    it('cursor-based pagination roundtrip', async () => {
      const store = new InMemoryStateStore();
      for (let i = 0; i < 5; i++) {
        await store.put('col', `id${i}`, { i });
      }

      const page1 = await store.list('col', { limit: 2 });
      assert.strictEqual(page1.items.length, 2);
      assert.ok(page1.nextCursor);

      const page2 = await store.list('col', { limit: 2, cursor: page1.nextCursor });
      assert.strictEqual(page2.items.length, 2);
      assert.ok(page2.nextCursor);

      const page3 = await store.list('col', { limit: 2, cursor: page2.nextCursor });
      assert.strictEqual(page3.items.length, 1);
      assert.strictEqual(page3.nextCursor, undefined);

      // All 5 items across 3 pages, no duplicates
      const allItems = [...page1.items, ...page2.items, ...page3.items];
      assert.strictEqual(allItems.length, 5);
      const allValues = allItems.map(item => item.i).sort();
      assert.deepStrictEqual(allValues, [0, 1, 2, 3, 4]);
    });

    it('list returns copies (mutations do not affect store)', async () => {
      const store = new InMemoryStateStore();
      await store.put('col', 'id1', { name: 'original' });
      const result = await store.list('col');
      result.items[0].name = 'mutated';
      const result2 = await store.list('col');
      assert.strictEqual(result2.items[0].name, 'original');
    });

    it('list caps limit at MAX_PAGE_SIZE', async () => {
      const store = new InMemoryStateStore();
      // Just verify it doesn't crash — we can't easily test the cap value
      const result = await store.list('col', { limit: 999999 });
      assert.ok(Array.isArray(result.items));
    });

    it('clear removes all data', async () => {
      const store = new InMemoryStateStore();
      await store.put('a', '1', { v: 1 });
      await store.put('b', '2', { v: 2 });
      store.clear();
      assert.strictEqual(store.size('a'), 0);
      assert.strictEqual(store.size('b'), 0);
    });
  });

  describe('cross-domain specialism declaration', () => {
    // Drift class from matrix issue #785: an agent wires creative/signals/
    // brandRights handlers but forgets to claim the matching specialism in
    // capabilities.specialisms. The conformance runner then reports "No
    // applicable tracks found for this agent" silently. createAdcpServer
    // logs an error so the mismatch surfaces in boot diagnostics — not
    // thrown so middleware-only test harnesses keep working.

    const noopHandler = async () => ({});

    function captureLoggerErrors() {
      const errors = [];
      return {
        logger: {
          error: msg => errors.push(msg),
          warn: () => {},
          info: () => {},
          debug: () => {},
        },
        errors,
      };
    }

    it('logs error when creative handlers are wired without a creative specialism', () => {
      const { logger, errors } = captureLoggerErrors();
      createAdcpServer({
        name: 'test',
        version: '1.0.0',
        logger,
        creative: { listCreativeFormats: noopHandler },
        capabilities: { specialisms: [] },
      });
      assert.ok(
        errors.some(e => e.includes('creative handlers are wired but capabilities.specialisms does not include')),
        `expected creative-specialism warning, got: ${JSON.stringify(errors)}`
      );
    });

    it('does NOT log when creative handlers + creative-template claim are aligned', () => {
      const { logger, errors } = captureLoggerErrors();
      createAdcpServer({
        name: 'test',
        version: '1.0.0',
        logger,
        creative: { listCreativeFormats: noopHandler },
        capabilities: { specialisms: ['creative-template'] },
      });
      assert.ok(
        !errors.some(e => e.includes('creative handlers are wired')),
        `did not expect creative-specialism warning, got: ${JSON.stringify(errors)}`
      );
    });

    it('logs error when signals handlers are wired without a signals specialism', () => {
      const { logger, errors } = captureLoggerErrors();
      createAdcpServer({
        name: 'test',
        version: '1.0.0',
        logger,
        signals: { getSignals: noopHandler },
        capabilities: { specialisms: ['creative-template'] },
      });
      assert.ok(
        errors.some(e => e.includes('signals handlers are wired but capabilities.specialisms does not include')),
        `expected signals-specialism warning, got: ${JSON.stringify(errors)}`
      );
    });

    it('logs error when brandRights handlers are wired without brand-rights claimed', () => {
      const { logger, errors } = captureLoggerErrors();
      createAdcpServer({
        name: 'test',
        version: '1.0.0',
        logger,
        brandRights: { acquireRights: noopHandler },
        capabilities: { specialisms: ['creative-template'] },
      });
      assert.ok(
        errors.some(e => e.includes('brandRights handlers are wired but capabilities.specialisms does not include')),
        `expected brandRights-specialism warning, got: ${JSON.stringify(errors)}`
      );
    });

    it('does not warn on mediaBuy without a specialism (commercial-significance carve-out)', () => {
      const { logger, errors } = captureLoggerErrors();
      createAdcpServer({
        name: 'test',
        version: '1.0.0',
        logger,
        mediaBuy: { getProducts: noopHandler },
        capabilities: { specialisms: [] },
      });
      assert.ok(
        !errors.some(e => e.includes('mediaBuy handlers are wired')),
        `mediaBuy should be exempt; got: ${JSON.stringify(errors)}`
      );
    });

    it('does not warn when no domain handlers are wired', () => {
      const { logger, errors } = captureLoggerErrors();
      createAdcpServer({
        name: 'test',
        version: '1.0.0',
        logger,
        capabilities: { specialisms: [] },
      });
      assert.ok(
        !errors.some(e => e.includes('handlers are wired but')),
        `no warning expected when no handlers wired; got: ${JSON.stringify(errors)}`
      );
    });

    it('logs error when governance handlers are wired without a governance specialism', () => {
      const { logger, errors } = captureLoggerErrors();
      createAdcpServer({
        name: 'test',
        version: '1.0.0',
        logger,
        governance: { getPropertyList: noopHandler },
        capabilities: { specialisms: ['creative-template'] },
      });
      assert.ok(
        errors.some(e => e.includes('governance handlers are wired but capabilities.specialisms does not include')),
        `expected governance-specialism warning, got: ${JSON.stringify(errors)}`
      );
    });

    it('accepts governance handlers when property-lists is claimed', () => {
      const { logger, errors } = captureLoggerErrors();
      createAdcpServer({
        name: 'test',
        version: '1.0.0',
        logger,
        governance: { getPropertyList: noopHandler },
        capabilities: { specialisms: ['property-lists'] },
      });
      assert.ok(
        !errors.some(e => e.includes('governance handlers are wired')),
        `did not expect governance warning, got: ${JSON.stringify(errors)}`
      );
    });

    it('does not warn for an empty domain handlers object', () => {
      const { logger, errors } = captureLoggerErrors();
      createAdcpServer({
        name: 'test',
        version: '1.0.0',
        logger,
        creative: {},
        capabilities: { specialisms: [] },
      });
      assert.ok(
        !errors.some(e => e.includes('creative handlers are wired')),
        `empty creative {} should not trigger warning; got: ${JSON.stringify(errors)}`
      );
    });

    it('does not warn when handler keys are present but values are undefined', () => {
      // Repro of the edge case where `{ ...maybeHandlers }` spreads in a key
      // with an undefined value — Object.keys would count the key, but no
      // real handler is wired. Filter to function-valued keys.
      const { logger, errors } = captureLoggerErrors();
      createAdcpServer({
        name: 'test',
        version: '1.0.0',
        logger,
        creative: { listCreativeFormats: undefined, buildCreative: undefined },
        capabilities: { specialisms: [] },
      });
      assert.ok(
        !errors.some(e => e.includes('creative handlers are wired')),
        `undefined-value keys should not trigger warning; got: ${JSON.stringify(errors)}`
      );
    });
  });
});
