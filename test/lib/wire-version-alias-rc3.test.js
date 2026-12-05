/**
 * A GA seller accepts the last release candidate's wire version as an alias
 * for its GA release (adcontextprotocol/adcp#9223).
 *
 * AdCP 3.3.0-rc.3 -> 3.3.0 adds only maxItems / maxLength bounds, so a seller
 * on @adcp/sdk 17 serves `adcp_version: "3.3-rc.3"` as 3.3: the request is
 * validated and dispatched as 3.3, the response echoes the alias the buyer
 * sent, and `get_adcp_capabilities` lists the alias after its target so a
 * buyer that sends a prerelease pin only on exact evidence can find it. The
 * alias is removed in SDK 18.0.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const sdk = require('../../dist/lib/index.js');
const versionEntry = require('../../dist/lib/entrypoints/version.js');
const { createAdcpServer } = require('../../dist/lib/server/create-adcp-server.js');

const ALIAS = '3.3-rc.3';

function buildServer(options = {}) {
  const seen = [];
  const server = createAdcpServer({
    name: 'alias-seller',
    version: '1.0.0',
    idempotency: 'disabled',
    validation: { requests: 'strict', responses: 'strict' },
    ...options,
    mediaBuy: {
      getProducts: async (params, ctx) => {
        seen.push({ adcp_version: params.adcp_version, served: ctx.servedAdcpVersion });
        return { products: [] };
      },
    },
  });
  return { server, seen };
}

function getProducts(server, adcpVersion, extra = {}) {
  return server.invoke({
    toolName: 'get_products',
    args: {
      buying_mode: 'brief',
      brief: 'Coffee drinkers in New York',
      ...(adcpVersion !== undefined && { adcp_version: adcpVersion }),
      ...extra,
    },
  });
}

describe('ADCP_WIRE_VERSION_ALIASES', () => {
  test('lists 3.3-rc.3 -> 3.3 and is exported from the root and @adcp/sdk/version', () => {
    assert.deepEqual({ ...sdk.ADCP_WIRE_VERSION_ALIASES }, { [ALIAS]: '3.3' });
    assert.equal(Object.isFrozen(sdk.ADCP_WIRE_VERSION_ALIASES), true);
    assert.equal(versionEntry.ADCP_WIRE_VERSION_ALIASES, sdk.ADCP_WIRE_VERSION_ALIASES);
    assert.equal(versionEntry.resolveAdcpWireVersionAlias, sdk.resolveAdcpWireVersionAlias);
  });

  test('resolves only the exact release-precision alias', () => {
    assert.equal(sdk.resolveAdcpWireVersionAlias(ALIAS), '3.3');
    assert.equal(sdk.resolveAdcpWireVersionAlias('3.3.0-rc.3'), '3.3.0-rc.3');
    assert.equal(sdk.resolveAdcpWireVersionAlias('3.3-rc.0'), '3.3-rc.0');
    assert.equal(sdk.resolveAdcpWireVersionAlias('3.3'), '3.3');
    assert.equal(sdk.resolveAdcpWireVersionAlias('toString'), 'toString');
  });
});

describe('a GA seller serving the 3.3-rc.3 alias', () => {
  test('dispatches the request as 3.3 and echoes the alias', async () => {
    const { server, seen } = buildServer();
    const result = await getProducts(server, ALIAS);

    assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
    assert.equal(result.structuredContent.adcp_version, ALIAS);
    assert.deepEqual(seen, [{ adcp_version: '3.3', served: '3.3' }]);
  });

  test('a 3.3 request is unchanged', async () => {
    const { server, seen } = buildServer();
    const result = await getProducts(server, '3.3');

    assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
    assert.equal(result.structuredContent.adcp_version, '3.3');
    assert.deepEqual(seen, [{ adcp_version: '3.3', served: '3.3' }]);
  });

  test('the request is validated as 3.3, including the bounds rc.3 lacked', async () => {
    const { server, seen } = buildServer();
    // A schema violation at 3.3 is refused for the alias just as for 3.3.
    const result = await getProducts(server, ALIAS, { buying_mode: 'not-a-mode' });

    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.adcp_error.code, 'VALIDATION_ERROR');
    assert.equal(seen.length, 0);
  });

  test('other prereleases are still refused', async () => {
    const { server, seen } = buildServer();
    for (const version of ['3.3-rc.0', '3.3-rc.2', '3.3.0-rc.3']) {
      const result = await getProducts(server, version);
      assert.equal(result.isError, true, version);
      assert.equal(result.structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED', version);
    }
    assert.equal(seen.length, 0);
  });

  test('get_adcp_capabilities lists the alias after 3.3 and echoes it to an rc.3 caller', async () => {
    const { server } = buildServer();
    const unpinned = await server.invoke({ toolName: 'get_adcp_capabilities', args: {} });
    const supported = unpinned.structuredContent.adcp.supported_versions;
    assert.ok(supported.includes('3.3'), JSON.stringify(supported));
    assert.equal(supported.at(-1), ALIAS, JSON.stringify(supported));

    const pinned = await server.invoke({ toolName: 'get_adcp_capabilities', args: { adcp_version: ALIAS } });
    assert.notEqual(pinned.isError, true, JSON.stringify(pinned.structuredContent));
    assert.equal(pinned.structuredContent.adcp_version, ALIAS);
  });

  test('a configured supported_versions list gains the alias only when it lists 3.3', async () => {
    const withTarget = buildServer({ capabilities: { supported_versions: ['3.2', '3.3'] } }).server;
    const caps = await withTarget.invoke({ toolName: 'get_adcp_capabilities', args: {} });
    assert.deepEqual(caps.structuredContent.adcp.supported_versions, ['3.2', '3.3', ALIAS]);

    const { server, seen } = buildServer({ adcpVersion: '3.2', capabilities: { supported_versions: ['3.2'] } });
    const older = await server.invoke({ toolName: 'get_adcp_capabilities', args: {} });
    assert.deepEqual(older.structuredContent.adcp.supported_versions, ['3.2']);
    // A prerelease pin never negotiates down: a seller without 3.3 refuses it.
    const refused = await getProducts(server, ALIAS);
    assert.equal(refused.structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED');
    assert.equal(seen.length, 0);
  });

  test('wireVersionAliases: false refuses the alias and does not advertise it', async () => {
    const { server, seen } = buildServer({ wireVersionAliases: false });
    const refused = await getProducts(server, ALIAS);
    assert.equal(refused.structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED');
    assert.equal(seen.length, 0);

    const caps = await server.invoke({ toolName: 'get_adcp_capabilities', args: {} });
    assert.ok(!(caps.structuredContent.adcp.supported_versions ?? []).includes(ALIAS));
  });
});

describe('schema bundle directory resolver (adcp-client#3855)', () => {
  const path = require('node:path');
  const fs = require('node:fs');

  test('GA bundles resolve at release precision', () => {
    const root = sdk.getSchemaBundleRoot(sdk.ADCP_VERSION);
    assert.equal(path.basename(root), '3.3');
    assert.ok(fs.existsSync(path.join(root, 'protocol', 'get-adcp-capabilities-response.json')));
    assert.equal(sdk.getSchemaBundleRoot('3.3'), root);
    assert.equal(sdk.getSchemaBundleRoot('3.3.0'), root);
  });

  test('resolveBundleKey maps stable versions to release precision and keeps prereleases exact', () => {
    assert.equal(sdk.resolveBundleKey('3.3.0'), '3.3');
    assert.equal(sdk.resolveBundleKey('3.2.8'), '3.2');
    assert.equal(sdk.resolveBundleKey('3.3'), '3.3');
    assert.equal(sdk.resolveBundleKey('3.3.0-rc.3'), '3.3.0-rc.3');
    assert.throws(() => sdk.resolveBundleKey('../etc'), /not a recognized version format/);
  });

  test('a version with no bundle throws, and hasSchemaBundle says so first', () => {
    assert.equal(sdk.hasSchemaBundle('3.3.0'), true);
    assert.equal(sdk.hasSchemaBundle('3.9.0'), false);
    assert.throws(() => sdk.getSchemaBundleRoot('3.9.0'), /not found/);
  });

  test('the resolver is exported from @adcp/sdk/version too', () => {
    assert.equal(versionEntry.getSchemaBundleRoot, sdk.getSchemaBundleRoot);
    assert.equal(versionEntry.resolveBundleKey, sdk.resolveBundleKey);
    assert.equal(versionEntry.hasSchemaBundle, sdk.hasSchemaBundle);
  });
});
