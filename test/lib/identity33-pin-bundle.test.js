/**
 * Which bundle an identity33 lookup of `3.3` reads, by primary pin.
 *
 * SDK 18 moves the pin to AdCP 4.x while carrying 3.3 as a maintained side
 * bundle. The identity33 scope used to redirect the `3.3` key to the pin
 * whenever the pin's own key was not `3.3`, which under a 4.x pin would have
 * validated identity33 traffic against the 4.x bundle. Only a 3.3 prerelease
 * pin borrows the pin's bundle.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  identity33BorrowsPinBundle,
  resolveSchemaRoot,
  withIdentity33SchemaScope,
} = require('../../dist/lib/validation/schema-loader.js');
const { ADCP_VERSION } = require('../../dist/lib/version.js');

test('only a 3.3 prerelease pin lends its bundle to the identity33 3.3 key', () => {
  for (const pin of ['3.3.0-beta.6', '3.3.0-rc.3']) assert.equal(identity33BorrowsPinBundle('3.3', pin), true, pin);
  for (const pin of ['3.3.0', '3.3.4', '4.0.0-beta.0', '4.0.0-rc.1', '4.0.0', '3.2.8']) {
    assert.equal(identity33BorrowsPinBundle('3.3', pin), false, pin);
  }
});

test('other keys never borrow the pin bundle', () => {
  for (const key of ['3.2', '4.0.0-beta.0', '3.3.0-rc.3']) {
    assert.equal(identity33BorrowsPinBundle(key, '3.3.0-rc.3'), false, key);
  }
});

test('the current pin resolves the identity33 3.3 key to the 3.3 bundle', () => {
  const scoped = withIdentity33SchemaScope(() => resolveSchemaRoot('3.3'));
  assert.equal(scoped, resolveSchemaRoot('3.3'));
  assert.equal(identity33BorrowsPinBundle('3.3'), /^3\.3\.0-/.test(ADCP_VERSION));
});
