const assert = require('node:assert/strict');
const test = require('node:test');

const { canonicalReportingInstant, compareReportingInstants } = require('../../dist/lib/reporting/ledger/instant.js');

test('compareReportingInstants preserves subsecond precision across equivalent UTC spellings', () => {
  assert.equal(compareReportingInstants('2026-12-22T19:42:35Z', '2026-12-22T19:42:35.000000Z'), 0);
  assert.equal(compareReportingInstants('2026-12-22T19:42:35.578Z', '2026-12-22T19:42:35.578000+00:00'), 0);
  assert.equal(compareReportingInstants('2026-12-22T19:42:35.578Z', '2026-12-22T19:42:35.578001Z'), -1);
});

test('compareReportingInstants accepts conformant bare and compact offsets', () => {
  assert.equal(compareReportingInstants('2026-03-02T04:00:00+00', '2026-03-02T04:00:00Z'), 0);
  assert.equal(compareReportingInstants('2026-03-02t05:00:00+0100', '2026-03-02T04:00:00Z'), 0);
  assert.equal(compareReportingInstants('2026-03-02 04:00:00.000001z', '2026-03-02T04:00:00.000000Z'), 1);
});

test('compareReportingInstants validates days and leap years before comparing', () => {
  assert.throws(() => compareReportingInstants('2026-02-30T04:00:00Z', '2026-03-02T04:00:00Z'), TypeError);
  assert.throws(() => compareReportingInstants('2026-04-31T00:00:00Z', '2026-05-01T00:00:00Z'), TypeError);
  assert.throws(() => compareReportingInstants('2027-02-29T00:00:00Z', '2027-03-01T00:00:00Z'), TypeError);
  assert.equal(compareReportingInstants('2028-02-29T00:00:00Z', '2028-03-01T00:00:00Z'), -1);
  assert.throws(() => compareReportingInstants('1900-02-29T00:00:00Z', '1900-03-01T00:00:00Z'), TypeError);
  assert.equal(compareReportingInstants('2000-02-29T00:00:00Z', '2000-03-01T00:00:00Z'), -1);
});

test('compareReportingInstants preserves valid leap seconds', () => {
  assert.equal(compareReportingInstants('2016-12-31T23:59:60Z', '2017-01-01T00:00:00Z'), 0);
  assert.throws(() => compareReportingInstants('2016-12-31T23:58:60Z', '2017-01-01T00:00:00Z'), TypeError);
});

test('canonicalReportingInstant trims adversarial fractional zeros in linear time', () => {
  const significantFraction = `${'0'.repeat(100_000)}1`;
  assert.equal(
    canonicalReportingInstant(`2026-09-14T00:00:00.${significantFraction}Z`),
    `2026-09-14T00:00:00.${significantFraction}Z`
  );
  assert.equal(canonicalReportingInstant(`2026-09-14T00:00:00.1${'0'.repeat(100_000)}Z`), '2026-09-14T00:00:00.1Z');
});
