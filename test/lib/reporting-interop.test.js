const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { mergedLedger } = require('../../scripts/reporting-interop/storage-compat.cjs');
const { run } = require('../../scripts/reporting-interop/typescript.cjs');

test('reporting interoperability applies projection fences to its disposable ledger schema', () => {
  const modules = new Map([
    ['@adcp/sdk/reporting/ledger', { sdk: true }],
    [
      '@adcp/reporting-storage',
      {
        REPORTING_LEDGER_MIGRATION: 'ledger',
        REPORTING_CONFIGURATION_PROJECTION_FENCE_MIGRATION: 'projection',
      },
    ],
    ['@adcp/reporting-storage/managed', { managed: true }],
    ['@adcp/reporting-storage/notifications', { notifications: true }],
  ]);
  const storage = modules.get('@adcp/reporting-storage');
  const merged = mergedLedger(specifier => modules.get(specifier));

  assert.equal(merged.REPORTING_LEDGER_MIGRATION, 'ledger\nprojection');
  assert.equal(storage.REPORTING_LEDGER_MIGRATION, 'ledger');
  assert.equal(merged.sdk, true);
  assert.equal(merged.managed, true);
  assert.equal(merged.notifications, true);
});

test('shared reporting vectors independently inspect the manifest and construct revision and adjustment receipts', async () => {
  const result = await run({
    packageRoot: path.resolve(__dirname, '../..'),
    fixtureRoot: path.resolve(__dirname, '../fixtures'),
  });
  assert.equal(result.revision_receipts[0].status, 'accepted');
  assert.deepEqual(result.revision_receipts[1].rejection_codes, ['ROW_COUNT_MISMATCH']);
  assert.equal(result.adjustments.length, 7);
  assert.equal(result.adjustments.find(item => item.id === 'tampered_digest').receipt.status, 'rejected');
  assert.notEqual(
    result.adjustments.find(item => item.id === 'unicode_composed').receipt.observed_adjustment_sha256,
    result.adjustments.find(item => item.id === 'unicode_decomposed').receipt.observed_adjustment_sha256
  );
  const fixture = require('../fixtures/reporting-interop/evidence-v1.json');
  const peer = structuredClone(result);
  peer.adjustments = fixture.adjustments.map(vector => ({
    id: vector.id,
    canonical_utf8_hex: vector.canonical_utf8_hex,
    receipt: vector.expected_python_receipt ?? vector.expected_receipt,
  }));
  await run({
    packageRoot: path.resolve(__dirname, '../..'),
    fixtureRoot: path.resolve(__dirname, '../fixtures'),
    peer,
  });
  peer.adjustments[0].receipt.observed_adjustment_sha256 = '0'.repeat(64);
  await assert.rejects(
    run({
      packageRoot: path.resolve(__dirname, '../..'),
      fixtureRoot: path.resolve(__dirname, '../fixtures'),
      peer,
    }),
    { name: 'AssertionError', code: 'ERR_ASSERTION' }
  );
});
