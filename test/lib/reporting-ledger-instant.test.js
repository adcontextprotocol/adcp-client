const assert = require('node:assert/strict');
const test = require('node:test');

const { canonicalReportingInstant, compareReportingInstants } = require('../../dist/lib/reporting/ledger/instant.js');

test('compareReportingInstants preserves subsecond precision across equivalent UTC spellings', () => {
  assert.equal(compareReportingInstants('2026-12-22T19:42:35Z', '2026-12-22T19:42:35.000000Z'), 0);
  assert.equal(compareReportingInstants('2026-12-22T19:42:35.578Z', '2026-12-22T19:42:35.578000+00:00'), 0);
  assert.equal(compareReportingInstants('2026-12-22T19:42:35.578Z', '2026-12-22T19:42:35.578001Z'), -1);
});

test('canonicalReportingInstant trims adversarial fractional zeros in linear time', () => {
  const significantFraction = `${'0'.repeat(100_000)}1`;
  assert.equal(
    canonicalReportingInstant(`2026-09-14T00:00:00.${significantFraction}Z`),
    `2026-09-14T00:00:00.${significantFraction}Z`
  );
  assert.equal(canonicalReportingInstant(`2026-09-14T00:00:00.1${'0'.repeat(100_000)}Z`), '2026-09-14T00:00:00.1Z');
});
