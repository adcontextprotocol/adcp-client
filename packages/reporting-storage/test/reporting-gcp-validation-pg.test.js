/**
 * Drives scripts/validate-reporting-gcp.mjs against in-memory BigQuery and
 * Storage doubles and a real PostgreSQL, so the script's logic (configuration,
 * checks, reporting, cleanup safety) is exercised without GCP credentials.
 * It does not prove anything about real BigQuery or GCS behavior; that is what
 * the live run is for.
 *
 * REPORTING_LEDGER_PG_URL=postgres://localhost/test npm test --workspace=@adcp/reporting-storage -- test/reporting-gcp-validation-pg.test.js
 */
const assert = require('node:assert/strict');
const { after, before, describe, test } = require('node:test');

const { createRowStorageFixture } = require('./helpers/reporting-row-storage-fixture.js');
const { createFakeBigQuery } = require('./helpers/fake-bigquery.js');
const { createFakeStorage } = require('./helpers/fake-gcs-storage.js');

const DATABASE_URL = process.env.REPORTING_LEDGER_PG_URL;

const baseEnv = () => ({
  REPORTING_LEDGER_PG_URL: DATABASE_URL ?? 'postgres://localhost/test',
  GCP_BQ_PROJECT: 'dest-project-1',
  GCS_BUCKET: 'rows-bucket',
});

const slowUploadCheck =
  '[#3234] an upload slower than the load deadline converges, loads the rows once, and is not uploaded again once its job exists';

describe('validate-reporting-gcp configuration', () => {
  let script;
  before(async () => {
    script = await import('../scripts/validate-reporting-gcp.mjs');
  });

  test('requires the documented variables and names every problem', () => {
    assert.throws(
      () => script.parseConfig({}, []),
      error =>
        error instanceof script.ConfigError &&
        error.problems.some(problem => /REPORTING_LEDGER_PG_URL is required/.test(problem)) &&
        error.problems.some(problem => /GCP_BQ_PROJECT is required/.test(problem)) &&
        error.problems.some(problem => /GCS_BUCKET is required/.test(problem))
    );
    assert.throws(() => script.parseConfig({ ...baseEnv(), GCP_BQ_PROJECT: 'Bad Project' }, []), /not a valid project/);
    assert.throws(() => script.parseConfig({ ...baseEnv(), GCS_PREFIX: 'a/../b' }, []), /GCS_PREFIX/);
    assert.throws(() => script.parseConfig(baseEnv(), ['--bogus']), /unknown argument/);
    assert.throws(() => script.parseConfig(baseEnv(), ['--skip-bigquery', '--skip-gcs']), /nothing to validate/);
  });

  test('derives unique names, defaults and the confirmation gate', () => {
    const config = script.parseConfig(baseEnv(), [], { runId: '20261012101530_abc123' });
    assert.equal(config.location, 'US');
    assert.equal(config.datasetId, 'adcp_sink_validation_20261012101530_abc123');
    assert.equal(config.gcsRunPrefix, 'adcp-reporting-validation/20261012101530_abc123');
    assert.equal(config.confirmed, false);
    assert.equal(script.parseConfig({ ...baseEnv(), CONFIRM: '1' }, []).confirmed, true);
    assert.equal(script.parseConfig(baseEnv(), ['--yes']).confirmed, true);
    const custom = script.parseConfig(
      {
        ...baseEnv(),
        GCS_PREFIX: '/team/tests/',
        GCP_DATASET_PREFIX: 'x_',
        KEEP: '1',
        GCP_BQ_LOCATION: 'europe-west1',
      },
      []
    );
    assert.ok(custom.gcsRunPrefix.startsWith('team/tests/'));
    assert.ok(custom.datasetId.startsWith('x_'));
    assert.equal(custom.keep, true);
    assert.equal(custom.location, 'europe-west1');
    assert.equal(
      script.parseConfig({ ...baseEnv(), GCP_BQ_PROJECT: undefined }, ['--skip-bigquery']).skipBigQuery,
      true
    );
    assert.notEqual(script.parseConfig(baseEnv(), []).runId, script.parseConfig(baseEnv(), []).runId);
  });

  test('the report redacts secrets and masks resource names in markdown', () => {
    const lines = [];
    const report = new script.Report({ print: line => lines.push(line), secrets: ['hunter2'] });
    report.fail('S', 'check', 'failed with postgres://user:hunter2@host/db and ya29.token-value and hunter2');
    report.info('S', 'dest', 'project dest-project-1 bucket rows-bucket', '{"a":1}');
    assert.ok(!lines.join('\n').match(/hunter2|ya29\.token/));
    const markdown = report.markdown(
      ['project dest-project-1'],
      [
        ['dest-project-1', '<destination-project>'],
        ['rows-bucket', '<bucket>'],
      ]
    );
    assert.ok(!/dest-project-1|rows-bucket/.test(markdown));
    assert.match(markdown, /\*\*Result: FAIL\*\*/);
    assert.match(markdown, /<details>/);
  });

  test('applies the projection fence migration only when the SDK exports it', async () => {
    const ledger = {
      REPORTING_LEDGER_MIGRATION: 'ledger',
      REPORTING_CONFIGURATION_PROJECTION_FENCE_MIGRATION: 'fence',
      REPORTING_ROW_STORAGE_MIGRATION: 'rows',
      REPORTING_LEDGER_CHANGES_MIGRATION: 'changes',
    };
    const bigquery = { REPORTING_WAREHOUSE_SINK_MIGRATION: 'sink' };
    const queries = [];
    const pool = { query: async sql => queries.push(sql) };

    await script.applyLedgerMigrations(pool, ledger, bigquery, true);
    assert.deepEqual(queries, ['ledger', 'fence', 'rows', 'changes', 'sink', 'sink']);

    queries.length = 0;
    const earlierLedger = { ...ledger };
    delete earlierLedger.REPORTING_CONFIGURATION_PROJECTION_FENCE_MIGRATION;
    await script.applyLedgerMigrations(pool, earlierLedger, bigquery, false);
    assert.deepEqual(queries, ['ledger', 'rows']);

    const failure = new Error('migration failed');
    await assert.rejects(
      script.applyLedgerMigrations(
        {
          query: async sql => {
            if (sql === 'fence') throw failure;
          },
        },
        ledger,
        bigquery,
        false
      ),
      error => error === failure
    );
  });
});

describe(
  'validate-reporting-gcp against in-memory doubles',
  { skip: !DATABASE_URL && 'PostgreSQL URL not set' },
  () => {
    let script;
    let sdk;
    let Pool;
    let admin;
    const leftoverSchemas = [];

    before(async () => {
      script = await import('../scripts/validate-reporting-gcp.mjs');
      Pool = require('pg').Pool;
      sdk = {
        ledger: require('./helpers/ledger.js'),
        bigquery: require('@adcp/reporting-storage/bigquery'),
        gcs: require('@adcp/reporting-storage/gcs'),
        createRowStorageFixture,
      };
      admin = new Pool({ connectionString: DATABASE_URL });
    });

    after(async () => {
      for (const schema of leftoverSchemas) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    });

    const schemasFor = async config =>
      (
        await admin.query(`SELECT nspname FROM pg_namespace WHERE nspname LIKE $1`, [
          `adcp_validation_${config.runId}%`,
        ])
      ).rows.map(row => row.nspname);

    const execute = async (env, argv, doubles) => {
      const config = script.parseConfig({ ...baseEnv(), CONFIRM: '1', ...env }, argv);
      const lines = [];
      const report = new script.Report({ print: line => lines.push(line) });
      await script.run(config, {
        sdk,
        Pool,
        report,
        sleep: async () => {},
        clientProject: doubles.clientProject,
        bigquery: doubles.bigquery,
        storage: doubles.storage,
      });
      return { config, report, lines };
    };
    const statusOf = (report, name) => report.entries.find(entry => entry.name === name)?.status;

    test('a full same-project run passes, reports the probes, and cleans up only what it created', async () => {
      const bigquery = createFakeBigQuery({ clientProject: 'dest-project-1' });
      const storage = createFakeStorage();
      // Neighbouring objects the run must never touch.
      const neighbour = storage.bucket('rows-bucket').file('adcp-reporting-validation-other/keep.jsonl');
      await neighbour.save(Buffer.from('keep'), { preconditionOpts: { ifGenerationMatch: 0 } });
      const sibling = storage.bucket('rows-bucket').file('adcp-reporting-validation/neighbour/keep.jsonl');
      await sibling.save(Buffer.from('keep'), { preconditionOpts: { ifGenerationMatch: 0 } });

      const { config, report } = await execute({}, [], { clientProject: 'dest-project-1', bigquery, storage });
      assert.deepEqual(
        report.failures.map(entry => `${entry.name}: ${entry.detail}`),
        []
      );
      for (const name of [
        'create temporary dataset',
        'runOnce loads every committed revision',
        'row and revision counts in BigQuery match, with no duplicates',
        'load jobs exist in the destination project and location with deterministic job IDs',
        'current_rows returns exactly one revision per obligation',
        'period_date: set up non-UTC obligations and load them',
        'period_date in BigQuery is the period start in its source timezone',
        'crash replay: no duplicate rows or revisions in BigQuery',
        'deadline: a run past its deadline rejects, keeps the plan and the job ID, and grows that table deadline',
        'deadline: the job BigQuery created ends DONE without an error (nothing cancelled it)',
        'deadline: later runs converge with the rows loaded once, the same job ID and no second upload',
        slowUploadCheck,
        'runReportingRowObjectProviderConformanceV1',
        'read the revision back from GCS, verified against the recorded digests',
        'object keys carry {period_date} as one YYYY-MM-DD segment in the source timezone, and chunk rows match the objects',
      ]) {
        assert.equal(statusOf(report, name), 'PASS', name);
      }
      assert.equal(
        statusOf(
          report,
          'the sink sends no job-level fields (labels, jobTimeoutMs) that BigQuery drops from configuration.load'
        ),
        'PASS'
      );
      assert.deepEqual(bigquery.state.droppedLoadFields, [], 'the service dropped nothing the sink sent');
      assert.deepEqual(
        bigquery.state.cancels.map(entry => entry.jobId).filter(id => !id.startsWith('adcp_cancel_probe_')),
        [],
        'the sink never cancels a load; only the service probe does'
      );
      const probes = report.entries.filter(entry => /#3196/.test(entry.name));
      assert.equal(probes.length, 2);
      assert.ok(probes.every(entry => entry.status === 'INFO'));

      // Cleanup removed exactly what the run made.
      assert.deepEqual(bigquery.state.deletedDatasets, [`dest-project-1.${config.datasetId}`]);
      assert.equal(bigquery.state.datasets.size, 0);
      const remaining = [...storage.objects].filter(([, versions]) => versions.length).map(([key]) => key);
      assert.deepEqual(remaining.sort(), [
        'rows-bucket/adcp-reporting-validation-other/keep.jsonl',
        'rows-bucket/adcp-reporting-validation/neighbour/keep.jsonl',
      ]);
      assert.deepEqual(await schemasFor(config), []);
      assert.equal(statusOf(report, 'delete the GCS objects under the run prefix'), 'PASS');
      assert.equal(statusOf(report, 'delete the temporary BigQuery dataset'), 'PASS');
    });

    test('a cross-project run passes and cleans up', async () => {
      const bigquery = createFakeBigQuery({ clientProject: 'client-project-1' });
      const { config, report } = await execute({ GCP_CLIENT_PROJECT: 'client-project-1' }, ['--skip-gcs'], {
        clientProject: 'client-project-1',
        bigquery,
        storage: createFakeStorage(),
      });
      // The crash replay's status check and the deadline lookups must address the destination project.
      assert.deepEqual(
        report.failures.map(entry => `${entry.name}: ${entry.detail}`),
        []
      );
      assert.equal(
        statusOf(report, 'load jobs exist in the destination project and location with deterministic job IDs'),
        'PASS'
      );
      assert.ok(
        report.entries.some(entry => entry.name === 'the same job looked up through the client default project')
      );
      assert.deepEqual(bigquery.state.deletedDatasets, [`dest-project-1.${config.datasetId}`]);
      assert.deepEqual(await schemasFor(config), []);
    });

    test('jobs created outside the destination project are reported as a failure', async () => {
      const bigquery = createFakeBigQuery({ clientProject: 'client-project-1', jobProject: 'client' });
      const { config, report } = await execute({ GCP_CLIENT_PROJECT: 'client-project-1' }, ['--skip-gcs'], {
        clientProject: 'client-project-1',
        bigquery,
        storage: createFakeStorage(),
      });
      assert.equal(
        statusOf(report, 'load jobs exist in the destination project and location with deterministic job IDs'),
        'FAIL'
      );
      assert.deepEqual(bigquery.state.deletedDatasets, [`dest-project-1.${config.datasetId}`]);
    });

    test('the period_date check fails when the service stores the UTC date or splits an obligation across dates', async () => {
      const name = 'period_date in BigQuery is the period start in its source timezone';
      const utcRegression = createFakeBigQuery({
        clientProject: 'dest-project-1',
        transformLoadedLine: (tableId, line) =>
          tableId === 'period_revisions' ? { ...line, period_date: line.period_start.slice(0, 10) } : line,
      });
      const first = await execute({}, ['--skip-gcs'], { clientProject: 'dest-project-1', bigquery: utcRegression });
      assert.equal(statusOf(first.report, name), 'FAIL');
      const detail = first.report.entries.find(entry => entry.name === name).detail;
      assert.match(detail, /period_revisions\.period_date for a America\/Los_Angeles period starting/);
      assert.match(detail, /the UTC date is 2026-10-02/);

      const split = createFakeBigQuery({
        clientProject: 'dest-project-1',
        transformLoadedLine: (tableId, line) =>
          tableId === 'period_rows' && line.ordinal === 1 ? { ...line, period_date: '2000-01-01' } : line,
      });
      const second = await execute({}, ['--skip-gcs'], { clientProject: 'dest-project-1', bigquery: split });
      assert.equal(statusOf(second.report, name), 'FAIL');
      assert.match(
        second.report.entries.find(entry => entry.name === name).detail,
        /distinct \(obligation, period_date\) pairs in period_rows/
      );
    });

    test('a load still running at its deadline is found by its job ID on the next run, never cancelled or uploaded again', async () => {
      const bigquery = createFakeBigQuery({
        clientProject: 'client-project-1',
        loadDurationMs: tableId => (tableId === 'deadline_rows' ? 1_200 : 0),
      });
      const { report } = await execute({ GCP_CLIENT_PROJECT: 'client-project-1' }, ['--skip-gcs'], {
        clientProject: 'client-project-1',
        bigquery,
        storage: createFakeStorage(),
      });
      for (const name of [
        'deadline: a run past its deadline rejects, keeps the plan and the job ID, and grows that table deadline',
        'deadline: the job BigQuery created ends DONE without an error (nothing cancelled it)',
        'deadline: later runs converge with the rows loaded once, the same job ID and no second upload',
      ]) {
        assert.equal(statusOf(report, name), 'PASS', name);
      }
      const converged = report.entries.find(
        entry =>
          entry.name === 'deadline: later runs converge with the rows loaded once, the same job ID and no second upload'
      );
      assert.match(converged.detail, /rows job adcp_rr_[0-9a-f]+_rows uploaded once/);
      assert.ok(
        !bigquery.state.cancels.some(entry => /_rows(_a\d+)?$/.test(entry.jobId)),
        'the sink did not cancel the running load'
      );
    });

    const detailOf = (report, name) => report.entries.find(entry => entry.name === name)?.detail;
    const cancelProbe = 'BigQuery and a cancel sent while a load job is running';
    const slowUpload = slowUploadCheck;

    test('the cancel probe reports whether the service stopped a running load', async () => {
      const honoring = createFakeBigQuery({
        clientProject: 'dest-project-1',
        loadDurationMs: tableId => (tableId === 'cancel_probe' ? 5_000 : 0),
      });
      const stopped = await execute({}, ['--skip-gcs'], { clientProject: 'dest-project-1', bigquery: honoring });
      assert.match(
        detailOf(stopped.report, cancelProbe),
        /cancel response showed RUNNING, the job ended DONE stopped \(stopped\), 0 rows landed\. BigQuery honored the cancel\./
      );

      const finishing = createFakeBigQuery({ clientProject: 'dest-project-1' });
      const finished = await execute({}, ['--skip-gcs'], { clientProject: 'dest-project-1', bigquery: finishing });
      assert.match(
        detailOf(finished.report, cancelProbe),
        /the job ended DONE successfully, 5000 rows landed\. BigQuery accepted the cancel but let the load finish/
      );
    });

    test('the #3234 check passes when every upload outlasts the deadline: the sink converges, loads once, and finds the job', async () => {
      const bigquery = createFakeBigQuery({
        clientProject: 'dest-project-1',
        uploadMs: tableId => (tableId === 'upload_rows' ? 1_300 : 0),
      });
      const { report } = await execute({}, ['--skip-gcs'], { clientProject: 'dest-project-1', bigquery });
      assert.deepEqual(report.failures, []);
      assert.equal(statusOf(report, slowUpload), 'PASS');
      const detail = detailOf(report, slowUpload);
      assert.match(detail, /converged after \d+ run\(s\); rows 50000 \(distinct 50000\)/);
      assert.doesNotMatch(detail, /too fast to exercise/);
    });

    test('the #3234 check fails when the sink never converges', async () => {
      const real = createFakeBigQuery({ clientProject: 'dest-project-1' });
      // The service refuses every upload into the rows table, so no run can finish.
      const refusing = {
        state: real.state,
        job: real.job,
        query: real.query,
        dataset: (datasetId, options) => {
          const dataset = real.dataset(datasetId, options);
          return {
            ...dataset,
            table: tableId =>
              tableId === 'upload_rows'
                ? {
                    ...dataset.table(tableId),
                    createLoadJob: async () => {
                      throw Object.assign(new Error('quota exceeded'), { code: 403 });
                    },
                  }
                : dataset.table(tableId),
          };
        },
      };
      const { report } = await execute({}, ['--skip-gcs'], { clientProject: 'dest-project-1', bigquery: refusing });
      assert.equal(statusOf(report, slowUpload), 'FAIL');
      assert.match(detailOf(report, slowUpload), /did not reach idle in 8 runs.*quota exceeded/);
    });

    test('the #3234 check notes a link too fast to exercise the timeout path, and still passes', async () => {
      const bigquery = createFakeBigQuery({ clientProject: 'dest-project-1' });
      const { report } = await execute({}, ['--skip-gcs'], { clientProject: 'dest-project-1', bigquery });
      assert.equal(statusOf(report, slowUpload), 'PASS');
      const detail = detailOf(report, slowUpload);
      assert.match(detail, /converged after 2 run\(s\)/);
      assert.match(detail, /The first upload beat the deadline/);
    });

    test('--skip-gcs and --skip-bigquery leave the other service untouched', async () => {
      const bigquery = createFakeBigQuery({ clientProject: 'dest-project-1' });
      const storage = createFakeStorage();
      const onlyGcs = await execute({}, ['--skip-bigquery'], { clientProject: 'dest-project-1', bigquery, storage });
      assert.deepEqual(onlyGcs.report.failures, []);
      assert.equal(bigquery.state.queries.length, 0);
      assert.equal(bigquery.state.datasets.size, 0);
      assert.ok(onlyGcs.report.entries.some(entry => entry.section === 'GCS row provider'));
      assert.ok(!onlyGcs.report.entries.some(entry => entry.section === 'BigQuery sink'));

      const onlyBigQuery = await execute({}, ['--skip-gcs'], { clientProject: 'dest-project-1', bigquery, storage });
      assert.deepEqual(onlyBigQuery.report.failures, []);
      assert.ok(!onlyBigQuery.report.entries.some(entry => entry.section === 'GCS row provider'));
    });

    test('KEEP=1 leaves the dataset, objects and schemas in place and says how to remove them', async () => {
      const bigquery = createFakeBigQuery({ clientProject: 'dest-project-1' });
      const storage = createFakeStorage();
      const { config, report } = await execute({ KEEP: '1' }, [], {
        clientProject: 'dest-project-1',
        bigquery,
        storage,
      });
      assert.deepEqual(report.failures, []);
      assert.deepEqual(bigquery.state.deletedDatasets, []);
      assert.equal(bigquery.state.datasets.size, 1);
      assert.ok([...storage.objects.keys()].some(key => key.startsWith(`rows-bucket/${config.gcsRunPrefix}/`)));
      const schemas = await schemasFor(config);
      assert.ok(schemas.length > 0);
      leftoverSchemas.push(...schemas);
      const kept = report.entries.find(entry => entry.name === 'KEEP=1: nothing was deleted');
      assert.match(kept.detail, /bq rm -r -f -d dest-project-1:/);
      assert.match(kept.detail, /gcloud storage rm -r gs:\/\/rows-bucket\//);
    });

    test('an unsafe bucket fails the probe and conformance, and cleanup still runs', async () => {
      const storage = createFakeStorage({
        bucketMetadata: {
          iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'enforced' },
          lifecycle: { rule: [{ action: { type: 'Delete' }, condition: { age: 1 } }] },
        },
      });
      const { config, report } = await execute({}, ['--skip-bigquery'], { clientProject: 'dest-project-1', storage });
      assert.equal(
        statusOf(report, 'provider probe: uniform bucket-level access, public access prevention, lifecycle rules'),
        'FAIL'
      );
      assert.equal(statusOf(report, 'runReportingRowObjectProviderConformanceV1'), 'FAIL');
      assert.match(
        report.entries.find(entry => entry.name === 'runReportingRowObjectProviderConformanceV1').detail,
        /lifecycle rule can delete live row objects/
      );
      assert.deepEqual(await schemasFor(config), []);
    });

    test('a failed dataset creation stops the BigQuery section and never deletes a dataset', async () => {
      const bigquery = createFakeBigQuery({ clientProject: 'dest-project-1' });
      bigquery.dataset = () => ({
        async create() {
          throw Object.assign(new Error('Access Denied: bigquery.datasets.create'), { code: 403 });
        },
        async delete() {
          throw new Error('delete must not be called');
        },
      });
      const { report } = await execute({}, ['--skip-gcs'], {
        clientProject: 'dest-project-1',
        bigquery,
        storage: createFakeStorage(),
      });
      assert.equal(statusOf(report, 'create temporary dataset'), 'FAIL');
      assert.match(report.failures[0].detail, /Access Denied/);
      assert.equal(report.failures.length, 1);
      assert.ok(!report.entries.some(entry => /delete the temporary BigQuery dataset/.test(entry.name)));
    });
  }
);
