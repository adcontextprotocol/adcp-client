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

  async function insertConfiguration(accountId, grain, name = grain) {
    const configurationId = `${accountId}-${name}`;
    await pool.query(
      `INSERT INTO adcp_reporting_configurations
         (configuration_id, account_id, delivery_config_id, delivery_config_version,
          semantic_fingerprint, data, created_at)
       VALUES ($1, $2, $3, 1, $1, '{}'::jsonb, clock_timestamp())`,
      [configurationId, accountId, name]
    );
    return configurationId;
  }

  async function insertObligations({
    accountId,
    configurationId,
    grain,
    count,
    retryAt,
    periodEndAt = retryAt,
    finality = 'snapshot',
    history = false,
  }) {
    const periodMilliseconds = grain === 'pt5m' ? 300_000 : 86_400_000;
    await pool.query(
      `INSERT INTO adcp_reporting_obligations
         (obligation_id, configuration_id, account_id, period_ordinal, period_start, period_end,
          next_attempt_at, state, semantic_fingerprint, data, created_at)
       SELECT obligation_id, $1, $2, ordinal, $8::timestamptz - ($5::bigint * INTERVAL '1 millisecond'),
              $8::timestamptz, $4::timestamptz, 'pending', obligation_id,
              jsonb_build_object(
                'reporting_obligation_id', obligation_id,
                'configurationId', $1::text,
                'account', jsonb_build_object('account_id', $2::text),
                'schedule', jsonb_build_object('periodMilliseconds', $5::integer,
                                               'periodDuration', $3::text),
                'requiredFinality', $6::text,
                'history', $9::boolean
              ), clock_timestamp()
         FROM generate_series(1, $7::integer) AS ordinal
         CROSS JOIN LATERAL (SELECT $1::text || '-' || ordinal::text AS obligation_id) AS identity`,
      [
        configurationId,
        accountId,
        grain === 'pt5m' ? 'PT5M' : 'P1D',
        retryAt,
        periodMilliseconds,
        finality,
        count,
        periodEndAt,
        history,
      ]
    );
  }

  async function claim(accountId, owner, { now = '2026-12-17T15:00:00.000Z', preferHistory = false } = {}) {
    return store.claimObligation({
      owner,
      account_id: accountId,
      now,
      leaseMilliseconds: 60_000,
      preferHistory,
    });
  }

  test('claims four due daily snapshots in pass one despite 1,209 PT5M retries older than a day', async () => {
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
        retryAt: '2026-12-16T13:30:00.000Z',
      });
      for (const feed of ['package', 'creative']) {
        const daily = await insertConfiguration(accountId, `p1d-${feed}`);
        await insertObligations({
          accountId,
          configurationId: daily,
          grain: 'p1d',
          count: 1,
          retryAt: '2026-12-17T14:00:00.000Z',
        });
      }
      const firstPass = [];
      for (let index = 0; index < 25; index += 1) {
        firstPass.push((await claim(accountId, `${accountId}-pass-one`)).obligation);
      }
      assert.deepEqual(
        firstPass
          .slice(0, 2)
          .map(obligation => obligation.reporting_obligation_id)
          .sort(),
        [`${accountId}-p1d-creative-1`, `${accountId}-p1d-package-1`]
      );
      assert.ok(firstPass.slice(0, 2).every(obligation => obligation.requiredFinality === 'snapshot'));
      assert.ok(firstPass.slice(2).every(obligation => obligation.schedule.periodDuration === 'PT5M'));
      const secondPass = [];
      for (let index = 0; index < 25; index += 1) {
        secondPass.push((await claim(accountId, `${accountId}-pass-two`)).obligation);
      }
      assert.ok(secondPass.every(obligation => obligation.schedule.periodDuration === 'PT5M'));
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

  test('reserves intraday claims in each pass while daily work stays due', async () => {
    const accountId = 'priority-bound';
    const intraday = await insertConfiguration(accountId, 'pt5m');
    const daily = await insertConfiguration(accountId, 'p1d');
    await insertObligations({
      accountId,
      configurationId: intraday,
      grain: 'pt5m',
      count: 30,
      retryAt: '2026-12-16T13:59:00.000Z',
    });
    await insertObligations({
      accountId,
      configurationId: daily,
      grain: 'p1d',
      count: 30,
      retryAt: '2026-12-17T14:00:00.000Z',
    });
    for (const pass of ['one', 'two']) {
      const claimed = [];
      for (let index = 0; index < 25; index += 1) {
        claimed.push((await claim(accountId, `${accountId}-${pass}`)).obligation);
      }
      assert.equal(claimed[0].schedule.periodDuration, 'P1D');
      assert.ok(claimed.some(obligation => obligation.schedule.periodDuration === 'PT5M'));
      assert.ok(claimed.some(obligation => obligation.schedule.periodDuration === 'P1D'));
      if (pass === 'one') {
        assert.equal(claimed.filter(obligation => obligation.schedule.periodDuration === 'PT5M').length, 5);
      }
    }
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
    assert.equal((await claim(accountId, `${accountId}-pass`)).obligation.requiredFinality, 'official');
    assert.equal((await claim(accountId, `${accountId}-pass`)).obligation.requiredFinality, 'snapshot');
  });

  test('a fresh turn keeps due daily and Official ordering when no live PT5M is due', async () => {
    const accountId = 'priority-freshness-fallback';
    const daily = await insertConfiguration(accountId, 'p1d');
    const official = await insertConfiguration(accountId, 'pt5m', 'pt5m-official');
    await insertObligations({
      accountId,
      configurationId: daily,
      grain: 'p1d',
      count: 6,
      retryAt: '2026-12-17T14:00:00.000Z',
    });
    await insertObligations({
      accountId,
      configurationId: official,
      grain: 'pt5m',
      count: 1,
      retryAt: '2026-12-17T14:30:00.000Z',
      finality: 'official',
    });
    for (let index = 0; index < 5; index += 1) {
      const selected = await claim(accountId, 'priority-freshness-fallback-pass');
      assert.equal(selected.obligation.configurationId, daily);
    }
  });

  test('a rotating live turn claims the freshest due PT5M interval across configurations', async () => {
    const accountId = 'priority-live-freshness';
    const older = await insertConfiguration(accountId, 'pt5m', 'older-retries');
    const earlier = await insertConfiguration(accountId, 'pt5m', 'earlier-live');
    const latest = await insertConfiguration(accountId, 'pt5m', 'latest-live');
    const daily = await insertConfiguration(accountId, 'p1d');
    const history = await insertConfiguration(accountId, 'pt5m', 'history');
    await insertObligations({
      accountId,
      configurationId: older,
      grain: 'pt5m',
      count: 479,
      retryAt: '2026-12-16T13:30:00.000Z',
    });
    await insertObligations({
      accountId,
      configurationId: earlier,
      grain: 'pt5m',
      count: 8,
      periodEndAt: '2026-12-17T17:30:00.000Z',
      retryAt: '2026-12-17T17:35:00.000Z',
    });
    await insertObligations({
      accountId,
      configurationId: latest,
      grain: 'pt5m',
      count: 7,
      periodEndAt: '2026-12-17T17:35:00.000Z',
      retryAt: '2026-12-17T17:40:00.000Z',
    });
    await insertObligations({
      accountId,
      configurationId: daily,
      grain: 'p1d',
      count: 1,
      retryAt: '2026-12-17T17:00:00.000Z',
    });
    await insertObligations({
      accountId,
      configurationId: history,
      grain: 'pt5m',
      count: 1,
      retryAt: '2026-12-16T13:30:00.000Z',
      history: true,
    });

    const beforeDue = [];
    for (let index = 0; index < 5; index += 1) {
      beforeDue.push(
        (await claim(accountId, 'priority-live-before-due', { now: '2026-12-17T17:39:59.000Z' })).obligation
      );
    }
    assert.equal(beforeDue[0].configurationId, daily, 'a due daily claim keeps the first turn');
    assert.ok(beforeDue.slice(1, 4).every(obligation => obligation.configurationId === older));
    assert.equal(beforeDue[4].configurationId, earlier, 'the live turn claims the newest eligible interval');
    assert.ok(
      beforeDue.every(obligation => obligation.configurationId !== latest),
      'the 17:35 interval is not due yet'
    );

    const historical = await claim(accountId, 'priority-live-before-due', {
      now: '2026-12-17T17:39:59.000Z',
      preferHistory: true,
    });
    assert.equal(historical.obligation.configurationId, history, 'the history turn remains available');

    const afterDue = [];
    for (let index = 0; index < 15; index += 1) {
      afterDue.push(
        (await claim(accountId, 'priority-live-after-due', { now: '2026-12-17T17:40:00.000Z' })).obligation
      );
    }
    assert.equal(afterDue[4].configurationId, latest, 'the next live turn claims across configurations');
    assert.equal(afterDue[9].configurationId, older, 'the other intraday turn continues older retries');
    assert.equal(afterDue[14].configurationId, latest, 'a later live turn is available in the same pass');
  });

  test('older retries drain while daily work and newer PT5M intervals keep arriving', async () => {
    const accountId = 'priority-backlog-drain';
    const backlog = await insertConfiguration(accountId, 'pt5m', 'backlog');
    const daily = await insertConfiguration(accountId, 'p1d');
    await insertObligations({
      accountId,
      configurationId: backlog,
      grain: 'pt5m',
      count: 10,
      retryAt: '2026-12-16T13:30:00.000Z',
    });
    await insertObligations({
      accountId,
      configurationId: daily,
      grain: 'p1d',
      count: 200,
      retryAt: '2026-12-17T14:00:00.000Z',
    });

    for (let pass = 0; pass < 5; pass += 1) {
      const arrivals = await insertConfiguration(accountId, 'pt5m', `arrivals-${pass}`);
      await insertObligations({
        accountId,
        configurationId: arrivals,
        grain: 'pt5m',
        count: 15,
        retryAt: `2026-12-17T14:${10 + pass * 5}:00.000Z`,
      });
      const claimedPerConfiguration = {};
      for (let index = 0; index < 25; index += 1) {
        const { obligation } = await claim(accountId, `${accountId}-pass-${pass}`, {
          preferHistory: index % 5 === 4,
        });
        claimedPerConfiguration[obligation.configurationId] =
          (claimedPerConfiguration[obligation.configurationId] ?? 0) + 1;
      }
      assert.deepEqual(claimedPerConfiguration, { [daily]: 21, [arrivals]: 2, [backlog]: 2 }, `pass ${pass + 1}`);
    }

    const unclaimed = await pool.query(
      `SELECT COUNT(*) AS count FROM adcp_reporting_obligations
        WHERE configuration_id = $1 AND lease_generation = 0`,
      [backlog]
    );
    assert.equal(Number(unclaimed.rows[0].count), 0);
  });
});
