/**
 * A compliance version is resolved like a schema version: a release line, a
 * patch the package doesn't ship and a prerelease alias select the bundle it
 * does ship, in every function that takes a version. The CLI's
 * `--compliance-version` is in `cli-compliance-version-selection.test.js`.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const path = require('node:path');

const storyboards = require('../../dist/lib/testing/storyboard/index.js');
const { namesReleaseOf } = require('../../dist/lib/testing/storyboard/compliance.js');
const signing = require('../../dist/lib/testing/storyboard/request-signing/index.js');
const { loadRequestSchema } = require('../../dist/lib/conformance/schemaLoader.js');
const { getSchemaBundleRoot, hasSchemaBundle } = require('../../dist/lib/validation/schema-loader.js');
const { ADCP_VERSION, DEFAULT_ADCP_VERSION } = require('../../dist/lib/version.js');

const ROOT = path.join(__dirname, '../..');
const CACHE = path.join(ROOT, 'compliance/cache');
const PACKAGED = readdirSync(CACHE).filter(name => /^\d/.test(name) && !name.endsWith('.previous'));
const STABLE = PACKAGED.filter(version => !version.includes('-'));
const line = version => version.split('.').slice(0, 2).join('.');
const [, MAJOR, , PRERELEASE] = ADCP_VERSION.match(/^(\d+\.\d+)\.(\d+)-(.+)$/) ?? [];

const load = version => storyboards.loadComplianceIndex({ version }).adcp_version;

describe('a compliance version', () => {
  test('may be the release line or any patch of a bundle the package ships', () => {
    assert.ok(STABLE.length >= 4, STABLE.join());
    for (const version of STABLE) {
      assert.equal(load(version), version);
      assert.equal(load(line(version)), version);
      assert.equal(load(`${line(version)}.0`), version);
      assert.equal(load(`${line(version)}.999`), version);
    }
    assert.equal(storyboards.loadComplianceIndex().adcp_version, DEFAULT_ADCP_VERSION);
  });

  test('may be the release-precision form of a prerelease', { skip: !PRERELEASE }, () => {
    assert.equal(load(ADCP_VERSION), ADCP_VERSION);
    assert.equal(load(`${MAJOR}-${PRERELEASE}`), ADCP_VERSION);
    assert.equal(load(`${MAJOR}-${PRERELEASE.split('.')[0]}`), ADCP_VERSION);
  });

  test('selects the release the schema loader selects, or nothing when it has nothing', () => {
    const unshipped = ['3.9', '3.9.1', '9.9', '3.3.0-rc.1', '3.3-rc', `${MAJOR ?? '9.0'}`, '2.5', 'v3', 'nonsense'];
    const requests = PACKAGED.flatMap(version => [version, line(version), `${line(version)}.0`]).concat(unshipped);
    if (PRERELEASE) requests.push(`${MAJOR}-${PRERELEASE}`, `${MAJOR}-beta`);
    for (const request of requests) {
      let selected;
      try {
        selected = load(request);
      } catch {
        // Compared below.
      }
      assert.equal(selected !== undefined, hasSchemaBundle(request), request);
      if (!selected) continue;
      const schemas = JSON.parse(readFileSync(path.join(getSchemaBundleRoot(request), 'index.json'), 'utf8'));
      assert.equal(selected, schemas.adcp_version, request);
    }
  });

  test('that selects nothing fails with the versions there are', () => {
    for (const version of ['3.9', '9.9.9', 'nonsense', '../3.3.7', ...(PRERELEASE ? [MAJOR] : [])]) {
      assert.throws(
        () => storyboards.loadComplianceIndex({ version }),
        error => {
          assert.ok(error.message.startsWith(`Compliance cache not found for AdCP ${JSON.stringify(version)}.`), error);
          for (const packaged of PACKAGED) assert.ok(error.message.includes(packaged), error.message);
          assert.doesNotMatch(error.message, /latest/);
          return true;
        }
      );
    }
  });
});

test('every function that takes a version resolves it', () => {
  const caps = { supported_protocols: ['media_buy'], specialisms: [] };
  for (const exact of STABLE) {
    const [specialism] = storyboards.listSpecialisms({ version: exact });
    const [bundle] = storyboards.listBundles({ version: exact });
    const [{ id }] = storyboards.listAllComplianceStoryboards({ version: exact });
    const functions = {
      getComplianceCacheDir: options => storyboards.getComplianceCacheDir(options),
      loadComplianceIndex: options => storyboards.loadComplianceIndex(options),
      listBundles: options => storyboards.listBundles(options),
      listSpecialisms: options => storyboards.listSpecialisms(options),
      loadSpecialismDetail: options => storyboards.loadSpecialismDetail(specialism.id, options),
      findBundleById: options => storyboards.findBundleById(bundle.id, options),
      listAllComplianceStoryboards: options => storyboards.listAllComplianceStoryboards(options),
      getComplianceStoryboardById: options => storyboards.getComplianceStoryboardById(id, options),
      resolveBundleOrStoryboard: options => storyboards.resolveBundleOrStoryboard(bundle.id, options),
      resolveStoryboardsForCapabilities: options => storyboards.resolveStoryboardsForCapabilities(caps, options),
      loadRequestSigningVectors: options => signing.loadRequestSigningVectors(options),
      loadSignedRequestsRunnerContract: options => signing.loadSignedRequestsRunnerContract(options),
      'conformance loadRequestSchema': options => loadRequestSchema('get_products', options),
    };
    for (const [name, call] of Object.entries(functions)) {
      const expected = call({ version: exact });
      assert.ok(expected, `${name} ${exact}`);
      for (const version of [line(exact), `${line(exact)}.0`]) {
        assert.deepEqual(call({ version }), expected, `${name} ${version}`);
      }
    }
  }
  if (PRERELEASE) {
    assert.deepEqual(
      loadRequestSchema('get_products', { version: `${MAJOR}-${PRERELEASE}` }),
      loadRequestSchema('get_products', { version: ADCP_VERSION })
    );
  }
});

test('a release line names its own releases and nothing else', () => {
  for (const [requested, declared, expected] of [
    ['3.3.7', '3.3.7', true],
    ['3.3', '3.3.7', true],
    ['3.3', '3.30.1', false],
    ['3.3.0', '3.3.7', false],
    ['4.0-beta.1', '4.0.0-beta.1', true],
    ['4.0-beta', '4.0.0-beta.1', true],
    ['4.0-beta.1', '4.0.0-beta.10', false],
    ['4.0', '4.0.0-beta.1', false],
    ['latest', '3.3.7', false],
  ]) {
    assert.equal(namesReleaseOf(requested, declared), expected, `${requested} ${declared}`);
  }
});
