const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { test } = require('node:test');

const { createReportingProducer } = require('../../dist/lib/reporting/ledger/index.js');
const { redactedReportingSourceOfferingV1 } = require('../../dist/lib/reporting/source/index.js');

function planningFixture(configurationCount, obligationsPerConfiguration) {
  const installedAt = '2026-01-01T00:00:00.000Z';
  const configurations = [];
  const obligations = new Map();
  for (let index = 0; index < configurationCount; index += 1) {
    const accountId = `account-${Math.floor(index / 10)}`;
    const configurationId = `configuration-${index}`;
    configurations.push({
      configurationId,
      account: { account_id: accountId },
      delivery_config_id: `delivery-${index}`,
      delivery_config_version: 1,
      installedAt,
      offeringId: 'offering',
      sourceTimezone: 'Australia/Lord_Howe',
      schedule: {
        anchor: installedAt,
        alignment: 'source_timezone',
        periodTimezone: 'Australia/Lord_Howe',
        periodDuration: 'PT5M',
        periodMilliseconds: 300_000,
      },
    });
    const accountObligations = obligations.get(accountId) ?? [];
    for (let ordinal = 0; ordinal < obligationsPerConfiguration; ordinal += 1) {
      accountObligations.push({ configurationId, periodOrdinal: ordinal });
    }
    obligations.set(accountId, accountObligations);
  }
  const store = {
    async listConfigurations() {
      return configurations;
    },
    async listObligations(accountId) {
      return obligations.get(accountId) ?? [];
    },
    async listRetiredObligationOrdinals() {
      return [];
    },
    async putObligation() {
      throw new Error('The fixture covers every due ordinal');
    },
  };
  const producer = createReportingProducer({
    store,
    source: {},
    offerings: [redactedReportingSourceOfferingV1],
    contact: { name: 'Reporting operations' },
  });
  return { producer, now: '2026-01-01T00:01:00.000Z' };
}

test('large reporting planning yields to the event loop', async () => {
  const warmup = planningFixture(1, 1);
  await warmup.producer.planObligations(warmup.now);
  const fixture = planningFixture(1200, 20);
  const intervals = [];
  let previous = performance.now();
  const timer = setInterval(() => {
    const current = performance.now();
    intervals.push(current - previous);
    previous = current;
  }, 5);
  try {
    assert.deepEqual(await fixture.producer.planObligations(fixture.now), []);
  } finally {
    intervals.push(performance.now() - previous);
    clearInterval(timer);
  }
  assert.ok(intervals.length > 0);
  assert.ok(Math.max(...intervals) < 500, `Maximum blocking slice: ${Math.max(...intervals)} ms`);
});
