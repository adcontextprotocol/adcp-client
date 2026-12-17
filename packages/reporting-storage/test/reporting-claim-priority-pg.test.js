const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');
const { Pool } = require('pg');
const {
  newReportingLedgerStoreForTest,
  reportingLedgerMigrationForTest,
} = require('./helpers/reporting-row-storage-mode.js');

const databaseUrl = process.env.REPORTING_LEDGER_PG_URL;

describe('PostgreSQL reporting claim priority', { skip: !databaseUrl && 'PostgreSQL URL not set' }, () => {
  const schema = `adcp_reporting_claim_priority_${process.pid}`;
  let bootstrap;
  let pool;
  let store;

  before(async () => {
    bootstrap = new Pool({ connectionString: databaseUrl });
    await bootstrap.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path="${schema}"` });
    store = newReportingLedgerStoreForTest(require('./helpers/ledger.js'), pool, {
      acknowledgeIsolatedDatabase: true,
    });
    await pool.query(reportingLedgerMigrationForTest(require('./helpers/ledger.js')));
  });

  after(async () => {
    await pool?.end();
    if (bootstrap) {
      await bootstrap.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await bootstrap.end();
    }
  });

  async function insertConfiguration(accountId, grain) {
    const configurationId = `${accountId}-${grain}`;
    await pool.query(
      `INSERT INTO adcp_reporting_configurations
         (configuration_id, account_id, delivery_config_id, delivery_config_version,
          semantic_fingerprint, data, created_at)
       VALUES ($1, $2, $3, 1, $1, '{}'::jsonb, clock_timestamp())`,
      [configurationId, accountId, grain]
    );
    return configurationId;
  }

  async function insertObligations({ accountId, configurationId, grain, count, retryAt, finality = 'snapshot' }) {
    const periodMilliseconds = grain === 'pt5m' ? 300_000 : 86_400_000;
    await pool.query(
      `INSERT INTO adcp_reporting_obligations
         (obligation_id, configuration_id, account_id, period_ordinal, period_start, period_end,
          next_attempt_at, state, semantic_fingerprint, data, created_at)
       SELECT obligation_id, $1, $2, ordinal, $4::timestamptz - INTERVAL '1 day',
              $4::timestamptz, $4::timestamptz, 'pending', obligation_id,
              jsonb_build_object(
                'reporting_obligation_id', obligation_id,
                'account', jsonb_build_object('account_id', $2::text),
                'schedule', jsonb_build_object('periodMilliseconds', $5::integer,
                                               'periodDuration', $3::text),
                'requiredFinality', $6::text
              ), clock_timestamp()
         FROM generate_series(1, $7::integer) AS ordinal
         CROSS JOIN LATERAL (SELECT $1::text || '-' || ordinal::text AS obligation_id) AS identity`,
      [configurationId, accountId, grain === 'pt5m' ? 'PT5M' : 'P1D', retryAt, periodMilliseconds, finality, count]
    );
  }

  async function claim(accountId) {
    return store.claimObligation({
      owner: 'priority-test',
      account_id: accountId,
      now: '2026-12-17T15:00:00.000Z',
      leaseMilliseconds: 60_000,
    });
  }

  test('claims four due P1D snapshot and Official obligations before 1,209 older PT5M retries', async () => {
    for (const [accountId, count] of [
      ['priority-a', 604],
      ['priority-b', 605],
    ]) {
      const intraday = await insertConfiguration(accountId, 'pt5m');
      await insertObligations({
        accountId,
        configurationId: intraday,
        grain: 'pt5m',
        count,
        retryAt: '2026-12-17T13:30:00.000Z',
      });
      for (const finality of ['snapshot', 'official']) {
        const daily = await insertConfiguration(accountId, `p1d-${finality}`);
        await insertObligations({
          accountId,
          configurationId: daily,
          grain: 'p1d',
          count: 1,
          retryAt: '2026-12-17T14:00:00.000Z',
          finality,
        });
      }
      const firstTwo = [await claim(accountId), await claim(accountId)];
      assert.deepEqual(firstTwo.map(lease => lease.obligation.requiredFinality).sort(), ['official', 'snapshot']);
      assert.ok(firstTwo.every(lease => lease.obligation.schedule.periodDuration === 'P1D'));
      assert.equal((await claim(accountId)).obligation.schedule.periodDuration, 'PT5M');
    }
    const pending = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE data->'schedule'->>'periodDuration' = 'PT5M') AS intraday,
              COUNT(*) FILTER (WHERE data->'schedule'->>'periodDuration' = 'P1D') AS daily
         FROM adcp_reporting_obligations
        WHERE account_id IN ('priority-a', 'priority-b')`
    );
    assert.equal(Number(pending.rows[0].intraday), 1_209);
    assert.equal(Number(pending.rows[0].daily), 4);
  });

  test('an intraday retry older than the daily priority window still gets a turn', async () => {
    const accountId = 'priority-bound';
    const intraday = await insertConfiguration(accountId, 'pt5m');
    const daily = await insertConfiguration(accountId, 'p1d');
    await insertObligations({
      accountId,
      configurationId: intraday,
      grain: 'pt5m',
      count: 1,
      retryAt: '2026-12-16T13:59:00.000Z',
    });
    await insertObligations({
      accountId,
      configurationId: daily,
      grain: 'p1d',
      count: 1,
      retryAt: '2026-12-17T14:00:00.000Z',
    });
    assert.equal((await claim(accountId)).obligation.schedule.periodDuration, 'PT5M');
    assert.equal((await claim(accountId)).obligation.schedule.periodDuration, 'P1D');
  });

  test('an Official obligation has the same bounded priority on a shorter schedule', async () => {
    const accountId = 'priority-official';
    const intraday = await insertConfiguration(accountId, 'pt5m');
    const official = await insertConfiguration(accountId, 'pt5m-official');
    await insertObligations({
      accountId,
      configurationId: intraday,
      grain: 'pt5m',
      count: 1,
      retryAt: '2026-12-17T13:30:00.000Z',
    });
    await insertObligations({
      accountId,
      configurationId: official,
      grain: 'pt5m',
      count: 1,
      retryAt: '2026-12-17T14:00:00.000Z',
      finality: 'official',
    });
    assert.equal((await claim(accountId)).obligation.requiredFinality, 'official');
    assert.equal((await claim(accountId)).obligation.requiredFinality, 'snapshot');
  });
});
