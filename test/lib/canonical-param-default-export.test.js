/**
 * `canonicalParamDefault` is public from `@adcp/sdk/v2/projection` so a
 * downstream readiness check can compare an omitted canonical-format parameter
 * as the format's default, the same way the SDK's `v1_format_ref` narrowing
 * check does (#3863), instead of comparing literally.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

describe('canonicalParamDefault public export', () => {
  it('is exported from @adcp/sdk/v2/projection in CJS and ESM', async () => {
    const cjs = require('@adcp/sdk/v2/projection');
    const esm = await import('@adcp/sdk/v2/projection');
    assert.equal(typeof cjs.canonicalParamDefault, 'function');
    assert.equal(typeof esm.canonicalParamDefault, 'function');
    assert.deepEqual(cjs.canonicalParamDefault('display_tag', 'asset_source'), { value: 'buyer_uploaded' });
    assert.deepEqual(esm.canonicalParamDefault('display_tag', 'asset_source'), { value: 'buyer_uploaded' });
  });

  it('is the same rule the server-side narrowing check uses', () => {
    const { canonicalParamDefault } = require('@adcp/sdk/v2/projection');
    const internal = require('../../dist/lib/v2/projection/canonical-properties');
    for (const [kind, key] of [
      ['display_tag', 'asset_source'],
      ['image', 'asset_source'],
      ['display_tag', 'width'],
      ['not_a_kind', 'asset_source'],
    ]) {
      assert.deepEqual(canonicalParamDefault(kind, key), internal.canonicalParamDefault(kind, key), `${kind}.${key}`);
    }
  });

  it('returns undefined when no agreed default exists', () => {
    const { canonicalParamDefault } = require('@adcp/sdk/v2/projection');
    assert.equal(canonicalParamDefault('display_tag', 'width'), undefined);
    assert.equal(canonicalParamDefault('display_tag', 'not_a_parameter'), undefined);
    assert.equal(canonicalParamDefault('not_a_kind', 'asset_source'), undefined);
  });

  it('returns a fresh result each call, so a caller cannot corrupt the memoized default', () => {
    const { canonicalParamDefault } = require('@adcp/sdk/v2/projection');
    const first = canonicalParamDefault('display_tag', 'asset_source');
    first.value = 'agent_synthesized';
    assert.deepEqual(canonicalParamDefault('display_tag', 'asset_source'), { value: 'buyer_uploaded' });
  });
});
