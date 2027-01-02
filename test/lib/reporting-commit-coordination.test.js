const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
require('tsx/cjs');
const {
  createReliableReportingConsumerV1,
  buildReportingReceipt,
} = require('../../src/lib/reporting/consumer/index.ts');
const { ReportingCommitExecution } = require('../../src/lib/reporting/commit-coordination.ts');
const { canonicalJsonSha256 } = require('../../src/lib/utils/jcs.ts');
const { memoryStorage } = require('../../src/lib/storage/index.ts');
const ACCOUNT_ID = 'account-a';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function page({ checkpoint, total }) {
  return {
    status: 'completed',
    view: 'periods',
    account_id: ACCOUNT_ID,
    ledger_snapshot_id: 'snapshot-a',
    ledger_as_of: '2026-09-05T00:00:00.000Z',
    changes_checkpoint: checkpoint,
    periods: [],
    revisions: [],
    materializations: [],
    receipts: [],
    consumer_statuses: [],
    pagination: { total_count: total, has_more: false },
  };
}

function revisionWork(count = 3, periodMs = 86_400_000, start = Date.parse('2026-09-01T00:00:00.000Z')) {
  const periods = Array.from({ length: count }, (_, index) => {
    const periodStart = new Date(start + index * periodMs).toISOString();
    const periodEnd = new Date(start + (index + 1) * periodMs).toISOString();
    const coverage = {
      status: 'full',
      media_buy_ids: ['runtime-buy-0001'],
      fully_covered_media_buy_ids: ['runtime-buy-0001'],
      partially_covered_media_buy_ids: [],
      unsupported_media_buy_ids: [],
      unknown_media_buy_ids: [],
      package_ids: [],
      covered_package_ids: [],
      unsupported_package_ids: [],
      unknown_package_ids: [],
      limitations: [],
    };
    return {
      obligation: {
        reporting_obligation_id: `runtime-obligation-000${index}`,
        delivery_config_id: 'runtime-delivery-config',
        delivery_config_version: 1,
        report_definition_id: 'runtime-delivery-v1',
        feed_purpose: 'analytics',
        reporting_profile: 'delivery',
        account_id: ACCOUNT_ID,
        media_buy_ids: ['runtime-buy-0001'],
        scope_resolved_at: periodEnd,
        coverage: { ...coverage, evaluated_at: periodEnd },
        period: { start: periodStart, end: periodEnd, source_timezone: 'UTC' },
        expected_at: new Date(Date.parse(periodEnd) + 3_600_000).toISOString(),
        schedule: {
          period_duration: 'P1D',
          alignment: 'billing_cycle',
          period_anchor: new Date(start).toISOString(),
          period_timezone: 'UTC',
          delivery_sla: 'PT1H',
        },
        required_finality: 'snapshot',
        reconciliation_mode: 'delivery_only',
        reconciliation_status: 'not_required',
        health: 'complete',
        production_status: 'published',
        revision_count: 1,
        adjustment_count: 0,
        consumer_status_count: 0,
        issues: [],
      },
      revision: {
        reporting_revision_id: `runtime-revision-000${index}`,
        revision_content_sha256: 'a'.repeat(64),
        report_definition_id: 'runtime-delivery-v1',
        report_definition_uri: 'https://contracts.example/reporting/runtime-delivery-v1',
        report_definition_sha256: 'b'.repeat(64),
        reporting_profile: 'delivery',
        schema_version: '1.0.0',
        schema_uri: 'https://contracts.example/reporting/runtime-delivery-v1/schema',
        schema_sha256: 'c'.repeat(64),
        schema_dialect: 'https://json-schema.org/draft/2020-12/schema',
        schema_ref_policy: 'local_fragment_only',
        account_id: ACCOUNT_ID,
        media_buy_ids: ['runtime-buy-0001'],
        coverage: { ...coverage, evaluated_at: periodEnd },
        period: { start: periodStart, end: periodEnd, source_timezone: 'UTC' },
        finality: 'snapshot',
        observed_at: periodEnd,
        data_through: periodEnd,
        data_through_precision: 'exact',
        row_count: 0,
        control_totals: [],
        created_at: periodEnd,
      },
      expected: {
        deliveryConfigId: 'runtime-delivery-config',
        deliveryConfigVersion: 1,
        reportDefinitionId: 'runtime-delivery-v1',
        feedPurpose: 'analytics',
        reportingProfile: 'delivery',
        mediaBuyIds: ['runtime-buy-0001'],
        requiredFinality: 'snapshot',
        reconciliationMode: 'delivery_only',
        coverageRequirement: 'full',
        coverage: {
          status: coverage.status,
          media_buy_ids: coverage.media_buy_ids,
          fully_covered_media_buy_ids: coverage.fully_covered_media_buy_ids,
          partially_covered_media_buy_ids: coverage.partially_covered_media_buy_ids,
          unsupported_media_buy_ids: coverage.unsupported_media_buy_ids,
          unknown_media_buy_ids: coverage.unknown_media_buy_ids,
          package_ids: coverage.package_ids,
          covered_package_ids: coverage.covered_package_ids,
          unsupported_package_ids: coverage.unsupported_package_ids,
          unknown_package_ids: coverage.unknown_package_ids,
        },
        reportDefinitionUri: 'https://contracts.example/reporting/runtime-delivery-v1',
        reportDefinitionSha256: 'b'.repeat(64),
        schemaVersion: '1.0.0',
        schemaUri: 'https://contracts.example/reporting/runtime-delivery-v1/schema',
        schemaSha256: 'c'.repeat(64),
        schemaDialect: 'https://json-schema.org/draft/2020-12/schema',
        schemaRefPolicy: 'local_fragment_only',
        verificationProfile: 'manifest_checksums',
        periodStart,
        periodEnd,
        deliverySlaSeconds: 3_600,
        automatedRecoveryWindowSeconds: 3_600,
      },
    };
  });
  return periods;
}

function revisionLedgerPage(work) {
  return {
    ...page({ checkpoint: 'runtime-revision-checkpoint', total: work.length * 2 }),
    ledger_as_of: '2026-09-05T00:00:00.000Z',
    scope: {
      period_start: work[0].obligation.period.start,
      period_end: work.at(-1).obligation.period.end,
      all_accessible_media_buys: true,
      delivery_config_generations: [
        { delivery_config_id: 'runtime-delivery-config', delivery_config_version: 1, feed_purpose: 'analytics' },
      ],
      feed_purposes: ['analytics'],
      finality: ['snapshot'],
      scope_closed: true,
      coverage_complete: true,
    },
    periods: work.map(item => item.obligation),
    revisions: work.map(item => item.revision),
  };
}

function exactRevisionResponse(revision, rows = []) {
  const content = JSON.stringify({
    control_totals: [],
    reporting_revision_id: revision.reporting_revision_id,
    reporting_rows: rows,
    row_count: rows.length,
  });
  const contentSha256 = createHash('sha256').update(content).digest('hex');
  revision.revision_content_sha256 = contentSha256;
  return {
    status: 'completed',
    reporting_rows: rows,
    reporting_revision_binding: {
      reporting_revision_id: revision.reporting_revision_id,
      row_count: rows.length,
      control_totals: [],
      content_sha256: contentSha256,
    },
    pagination: { total_count: rows.length, has_more: false },
  };
}

function operationStore(events = []) {
  let active;
  const records = new Map();
  return {
    durability: 'durable',
    records,
    async begin(origin) {
      if (active) throw new Error('durable conflict');
      active = origin;
      events.push('begin');
    },
    async register(origin, operation) {
      assert.strictEqual(origin, active);
      assert.equal(records.has(operation.operationId), false);
      records.set(operation.operationId, { ...operation });
      events.push('register:' + operation.kind);
    },
    async recordSettlement(origin, id, settlement) {
      assert.strictEqual(origin, active);
      const record = records.get(id);
      assert.equal(record.kind, 'effect');
      record.settlement = settlement;
      events.push(settlement.state + ':' + id);
    },
    async completeInvocation(origin, id) {
      assert.strictEqual(origin, active);
      for (const record of records.values()) {
        if (record.kind === 'effect' && (!record.settlement || record.settlement.state === 'unresolved')) {
          throw new Error('unresolved effect');
        }
      }
      records.get(id).closed = true;
      events.push('invocation-closed');
    },
    async complete(origin) {
      assert.strictEqual(origin, active);
      for (const record of records.values()) {
        if (record.kind === 'invocation') assert.equal(record.closed, true);
        else assert.ok(record.settlement && record.settlement.state !== 'unresolved');
      }
      active = undefined;
      records.clear();
      events.push('complete');
    },
  };
}

function origin() {
  return {
    namespace: 'buyer',
    consumerScope: 'seller-a',
    scopeKey: 'scope-a',
    accountId: ACCOUNT_ID,
    ownerToken: 'original-owner',
    generation: 1,
    accountGenerationToken: 'roster:seller:1',
    readDeadline: Date.now() + 165000,
    settlementDeadline: Date.now() + 180000,
  };
}

const committed = { state: 'terminal', outcome: 'committed', proof: 'authoritative-receipt' };

function execution(t, store = operationStore(), lease = new AbortController()) {
  const run = new ReportingCommitExecution(
    origin(),
    store,
    () => lease.signal.throwIfAborted(),
    () => true,
    lease.signal
  );
  t.after(() => run.dispose());
  return run;
}

test('joins nested work and independent settlement after a rejected result', async t => {
  const events = [];
  const store = operationStore(events);
  const run = execution(t, store);
  await run.begin();
  const terminal = deferred();
  const started = deferred();
  let child;
  const invocation = run.invoke(undefined, async commit => {
    child = commit.run('parent', nested => {
      assert.ok(store.records.has('parent'));
      void nested.run('child', () => ({ result: Promise.resolve('child'), settle: () => terminal.promise }));
      started.resolve();
      return { result: Promise.reject(new Error('ack lost')), settle: async () => committed };
    });
    void child.catch(() => {});
    return 'client returned';
  });
  await started.promise;
  const draining = run.drain();
  await new Promise(setImmediate);
  assert.equal(events.includes('invocation-closed'), false);
  terminal.resolve(committed);
  await draining;
  assert.equal(await invocation, 'client returned');
  await assert.rejects(child, /ack lost/);
  assert.throws(() => run.assertSettled(), /barrier/);
  assert.equal(await run.complete(), true);
  assert.ok(events.indexOf('terminal:child') < events.indexOf('invocation-closed'));
});

test('submission rejection stays unresolved and blocks a later execution', async t => {
  const store = operationStore();
  const run = execution(t, store);
  await run.begin();
  await assert.rejects(
    run.invoke(undefined, commit =>
      commit.run('unknown-job', () => {
        throw new Error('submission unknown');
      })
    )
  );
  await run.drain();
  assert.deepEqual(store.records.get('unknown-job').settlement, { state: 'unresolved', operationId: 'unknown-job' });
  assert.equal(await run.complete(), false);
  const restarted = execution(t, store);
  await assert.rejects(restarted.begin(), /durable conflict/);
});

test('terminal unknown closes invocation bookkeeping but cannot clear replay blocking', async t => {
  const events = [];
  const store = operationStore(events);
  const run = execution(t, store);
  await run.begin();
  await assert.rejects(
    run.invoke(undefined, commit =>
      commit.run('ambiguous-commit', () => ({
        result: Promise.resolve('not consumption proof'),
        settle: async () => ({ state: 'terminal', outcome: 'unknown', proof: 'authoritative-quiescence-receipt' }),
      }))
    )
  );
  await run.drain();
  assert.ok(events.includes('invocation-closed'));
  assert.equal(await run.complete(), false);
  assert.equal(events.includes('complete'), false);
  assert.equal(store.records.get('ambiguous-commit').settlement.outcome, 'unknown');
  await assert.rejects(execution(t, store).begin(), /durable conflict/);
});

test('accepted empty work can register after read cutoff without admitting new reads', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const run = execution(t);
  await run.begin();
  run.reserveEmpty('obligation:empty');
  t.mock.timers.tick(165000);
  assert.throws(() => run.invoke(undefined, async () => 'not dispatched'), /registration is closed/);
  await run.invoke(
    undefined,
    commit =>
      commit.run('empty-merge', () => ({
        result: Promise.resolve('empty committed'),
        settle: async () => committed,
      })),
    ['obligation:empty']
  );
  await run.drain();
  run.assertSettled();
  assert.equal(await run.complete(), true);
});

test('loss rejects nested submissions while accepted work still drains', async t => {
  const lease = new AbortController();
  const run = execution(t, operationStore(), lease);
  await run.begin();
  const terminal = deferred();
  const started = deferred();
  let nested;
  const work = run.invoke(undefined, commit =>
    commit.run('accepted', child => {
      nested = child;
      started.resolve();
      return { result: Promise.resolve(1), settle: () => terminal.promise };
    })
  );
  await started.promise;
  lease.abort(new Error('original lease lost'));
  let dispatched = false;
  assert.throws(
    () =>
      nested.run('later', () => {
        dispatched = true;
      }),
    /original lease lost/
  );
  assert.equal(dispatched, false);
  terminal.resolve(committed);
  await work;
  assert.equal(await run.complete(), false);
});

test('a registered operation not dispatched after the bound remains unresolved', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const store = operationStore();
  const registered = deferred();
  const releaseRegistration = deferred();
  const register = store.register;
  store.register = async (...args) => {
    await register(...args);
    if (args[1].kind === 'effect') {
      registered.resolve();
      await releaseRegistration.promise;
    }
  };
  const run = execution(t, store);
  await run.begin();
  let dispatched = false;
  const work = run.invoke(undefined, commit =>
    commit.run('not-dispatched', () => {
      dispatched = true;
    })
  );
  const rejected = assert.rejects(work);
  await registered.promise;
  t.mock.timers.tick(180000);
  releaseRegistration.resolve();
  await rejected;
  assert.equal(dispatched, false);
  assert.deepEqual(store.records.get('not-dispatched').settlement, {
    state: 'unresolved',
    operationId: 'not-dispatched',
  });
  assert.equal(await run.complete(), false);
});

test('public run retains original lease through the 165s race until the 174s terminal commit', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.parse('2026-09-05T00:00:00Z') });
  const events = [];
  const persistence = memoryStorage().consumer;
  const release = persistence.workLeases.release;
  persistence.workLeases.release = async lease => {
    events.push('release');
    return release(lease);
  };
  const work = revisionWork(1);
  work[0].revision.row_count = 1;
  const response = exactRevisionResponse(work[0].revision, [{ media_buy_id: 'runtime-buy-0001' }]);
  const reading = deferred();
  const started = deferred();
  let original;
  const client = {
    commitCoordination: 'v1',
    async getReportingStatus() {
      return revisionLedgerPage(work);
    },
    async getMediaBuyDelivery(_params, { commit }) {
      original = commit.origin;
      reading.resolve();
      await new Promise(resolve => setTimeout(resolve, 89000));
      await commit.run('warehouse-job', context => {
        assert.strictEqual(context.origin, original);
        const finished = new Promise(resolve =>
          setTimeout(() => {
            events.push('effect-finished');
            resolve();
          }, 85000)
        );
        started.resolve();
        return {
          result: finished,
          settle: async () => {
            await finished;
            return committed;
          },
        };
      });
      return response;
    },
    async commitEmptyRevisions() {
      return new Map();
    },
    async syncReportingReceipts() {
      return { status: 'completed', results: [] };
    },
    async syncReportingStatus() {
      events.push('status');
      return { status: 'completed', results: [] };
    },
  };
  const account = {
    consumerScope: 'seller-a',
    accountId: ACCOUNT_ID,
    accountGenerationToken: 'roster:seller:1',
    reconciliation: {
      client,
      request: { account: { account_id: ACCOUNT_ID } },
      expectedPeriods: work.map(item => item.expected),
      inspect: async () => ({ rowCount: 0, controlTotals: [] }),
      ledgerLimits: { maxLoadMs: 180000 },
    },
  };
  const consumer = createReliableReportingConsumerV1({
    accounts: [account],
    persistence,
    ownerToken: 'original-owner',
    leaseMilliseconds: 120000,
    runOnStart: false,
    commitCoordination: { namespace: 'buyer', store: operationStore(events) },
  });
  const running = consumer.runAccount(ACCOUNT_ID, 'manual', 'seller-a');
  const rejected = assert.rejects(running, { code: 'REPORTING_COMMIT_UNCONFIRMED' });
  await reading.promise;
  for (const step of [40000, 40000, 9000]) {
    t.mock.timers.tick(step);
    await new Promise(setImmediate);
  }
  await started.promise;
  for (const step of [31000, 40000, 6000]) {
    t.mock.timers.tick(step);
    await new Promise(setImmediate);
  }
  assert.equal(events.includes('release'), false);
  assert.equal(events.includes('status'), false);
  assert.equal(events.includes('effect-finished'), false);
  assert.equal(
    await persistence.workLeases.claim({ key: account, ownerToken: 'peer-owner', leaseMilliseconds: 120000 }),
    null
  );
  assert.equal(original.ownerToken, 'original-owner');
  assert.equal(original.generation, 1);
  assert.equal(original.accountGenerationToken, 'roster:seller:1');
  assert.ok(Object.isFrozen(original));
  t.mock.timers.tick(8000);
  await rejected;
  assert.equal(
    (await persistence.revisionReadStateStore.get(account)).retryRevisionId,
    work[0].revision.reporting_revision_id
  );
  assert.ok(events.indexOf('effect-finished') < events.indexOf('release'));
  const peer = await persistence.workLeases.claim({
    key: account,
    ownerToken: 'peer-owner',
    leaseMilliseconds: 120000,
  });
  assert.equal(peer.generation, 2);
  await persistence.workLeases.release(peer);
  const firstStop = consumer.stop();
  assert.strictEqual(consumer.stop(), firstStop);
  await firstStop;
});

test('stop callers join the raw invocation, retired generation callback, and safe release', async () => {
  const events = [];
  const persistence = memoryStorage().consumer;
  const release = persistence.workLeases.release;
  persistence.workLeases.release = async lease => {
    events.push('release');
    return release(lease);
  };
  const read = deferred();
  const started = deferred();
  const callback = deferred();
  const callbackStarted = deferred();
  const work = revisionWork(1);
  const account = {
    consumerScope: 'seller-a',
    accountId: ACCOUNT_ID,
    accountGenerationToken: 'generation-a',
    reconciliation: {
      client: {
        commitCoordination: 'v1',
        getReportingStatus: async () => {
          started.resolve();
          return read.promise;
        },
      },
      request: { account: { account_id: ACCOUNT_ID } },
      expectedPeriods: [],
      inspect: async () => ({ rowCount: 0, controlTotals: [] }),
    },
  };
  const consumer = createReliableReportingConsumerV1({
    accounts: [account],
    persistence,
    ownerToken: 'original-owner',
    runOnStart: false,
    commitCoordination: { namespace: 'buyer', store: operationStore(events) },
    onAccountGenerationDrained: async token => {
      assert.equal(token, 'generation-a');
      callbackStarted.resolve();
      await callback.promise;
    },
  });
  const running = assert.rejects(consumer.runAccount(ACCOUNT_ID));
  await started.promise;
  consumer.replaceAccounts([]);
  const stop = consumer.stop();
  assert.strictEqual(consumer.stop(), stop);
  let stopped = false;
  void stop.then(() => {
    stopped = true;
  });
  await new Promise(setImmediate);
  assert.equal(stopped, false);
  assert.equal(events.includes('release'), false);
  read.resolve(revisionLedgerPage(work));
  await running;
  await callbackStarted.promise;
  assert.equal(stopped, false);
  callback.resolve();
  await stop;
  assert.equal(events.at(-1), 'release');
});

test('an outstanding renewal must settle before proof finalization and release', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.parse('2026-09-05T00:00:00Z') });
  const persistence = memoryStorage().consumer;
  const renew = deferred();
  const renewalStarted = deferred();
  const read = deferred();
  const reading = deferred();
  const events = [];
  const release = persistence.workLeases.release;
  persistence.workLeases.release = async lease => {
    events.push('release');
    return release(lease);
  };
  const originalRenew = persistence.workLeases.renew;
  persistence.workLeases.renew = async (lease, duration) => {
    renewalStarted.resolve();
    await renew.promise;
    return originalRenew(lease, duration);
  };
  const account = {
    consumerScope: 'seller-a',
    accountId: ACCOUNT_ID,
    accountGenerationToken: 'generation-a',
    reconciliation: {
      client: {
        commitCoordination: 'v1',
        getReportingStatus: async () => {
          reading.resolve();
          return read.promise;
        },
      },
      request: { account: { account_id: ACCOUNT_ID } },
      expectedPeriods: [],
      inspect: async () => ({ rowCount: 0, controlTotals: [] }),
      ledgerLimits: { maxLoadMs: 180000 },
    },
  };
  const consumer = createReliableReportingConsumerV1({
    accounts: [account],
    persistence,
    ownerToken: 'original-owner',
    runOnStart: false,
    leaseMilliseconds: 120000,
    commitCoordination: { namespace: 'buyer', store: operationStore(events) },
    onResult: () => events.push('result'),
  });
  const running = consumer.runAccount(ACCOUNT_ID);
  await reading.promise;
  t.mock.timers.tick(40000);
  await renewalStarted.promise;
  read.resolve(revisionLedgerPage(revisionWork(1)));
  await new Promise(setImmediate);
  assert.equal(events.includes('result'), false);
  assert.equal(events.includes('release'), false);
  renew.resolve();
  assert.equal((await running).state, 'reconciled');
  assert.ok(events.indexOf('result') < events.indexOf('release'));
  await consumer.stop();
});

function coordinatedRuntime(client, options = {}) {
  const persistence = memoryStorage().consumer;
  const events = [];
  const store = operationStore(events);
  const work = revisionWork(1);
  const account = {
    consumerScope: 'seller-a',
    accountId: ACCOUNT_ID,
    accountGenerationToken: 'generation-a',
    reconciliation: {
      client: { commitCoordination: 'v1', getReportingStatus: async () => revisionLedgerPage(work), ...client },
      request: { account: { account_id: ACCOUNT_ID } },
      expectedPeriods: [],
      inspect: async () => ({ rowCount: 0, controlTotals: [] }),
      ledgerLimits: { maxLoadMs: 180000 },
    },
  };
  const consumer = createReliableReportingConsumerV1({
    accounts: [account],
    persistence,
    ownerToken: 'original-owner',
    runOnStart: false,
    leaseMilliseconds: 300000,
    commitCoordination: { namespace: 'buyer', store },
    onResult: () => events.push('result'),
    ...options,
  });
  return { consumer, account, persistence, events, store, work };
}

for (const mode of ['unchanged', 'reconciled']) {
  test(`a ${mode} checkpoint crossing the bound cannot return success or acknowledge notification`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.parse('2026-09-05T00:00:00Z') });
    const fixture = coordinatedRuntime(
      mode === 'unchanged' ? { getReportingStatus: async () => page({ checkpoint: 'after', total: 0 }) } : {}
    );
    const { consumer, account, persistence, events } = fixture;
    if (mode === 'unchanged') await persistence.changesCheckpointStore.compareAndSet(account, null, 'before');
    const cas = persistence.changesCheckpointStore.compareAndSet;
    persistence.changesCheckpointStore.compareAndSet = async (...args) => {
      const result = await cas(...args);
      t.mock.timers.tick(180001);
      return result;
    };
    const marked = t.mock.method(persistence.notifications, 'markProcessed');
    await assert.rejects(
      consumer.handleAuthenticatedNotification(
        {
          notification_type: 'reporting.ledger_changed',
          account_id: ACCOUNT_ID,
          idempotency_key: 'notification-crossed-bound',
        },
        { consumerScope: account.consumerScope }
      ),
      { code: 'REPORTING_COMMIT_UNCONFIRMED' }
    );
    assert.equal(events.includes('result'), false);
    assert.equal(marked.mock.callCount(), 0);
    assert.equal(events.includes('complete'), false);
    await consumer.stop();
  });
}

test('renewal loss during onResult cannot survive as a positive notification result', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.parse('2026-09-05T00:00:00Z') });
  const { consumer, account, persistence, events } = coordinatedRuntime(
    {},
    {
      leaseMilliseconds: 1000,
      onResult: async () => {
        t.mock.timers.tick(333);
        await new Promise(setImmediate);
      },
    }
  );
  persistence.workLeases.renew = async () => null;
  const marked = t.mock.method(persistence.notifications, 'markProcessed');
  await assert.rejects(
    consumer.handleAuthenticatedNotification(
      {
        notification_type: 'reporting.status_changed',
        account_id: ACCOUNT_ID,
        idempotency_key: 'notification-lost-in-hook',
      },
      { consumerScope: account.consumerScope }
    ),
    { code: 'WORK_LEASE_LOST' }
  );
  assert.equal(marked.mock.callCount(), 0);
  assert.equal(events.includes('complete'), false);
  await consumer.stop();
});

for (const condition of ['cutoff', 'replacement']) {
  test(`subscription summary cannot dispatch after ${condition}`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.parse('2026-09-05T00:00:00Z') });
    let calls = 0;
    const { consumer, account, persistence } = coordinatedRuntime({
      getReportingStatus: async () => {
        calls++;
        throw new Error('unexpected dispatch');
      },
    });
    account.subscriptionExpectations = async () => [];
    persistence.changesCheckpointStore.get = async () => {
      if (condition === 'cutoff') t.mock.timers.tick(165000);
      else consumer.replaceAccounts([{ ...account, accountGenerationToken: 'replacement' }]);
      return undefined;
    };
    await assert.rejects(consumer.runAccount(ACCOUNT_ID), { code: 'REPORTING_COMMIT_UNCONFIRMED' });
    assert.equal(calls, 0);
    await consumer.stop();
  });
}

test('optional pending count is read before admission seals', async () => {
  const work = revisionWork(1);
  const { consumer } = coordinatedRuntime({
    getReportingStatus: async ({ view }) =>
      view === 'summary'
        ? { status: 'completed', account_id: ACCOUNT_ID, obligation_counts: { consumer_status_pending: 7 } }
        : revisionLedgerPage(work),
    syncReportingStatus: async () => ({ status: 'completed', results: [] }),
  });
  const result = await consumer.runAccount(ACCOUNT_ID);
  assert.equal(result.reconciliation.consumerStatusPending, 7);
  await consumer.stop();
});

test('a timed-out raw status write remains joined by stop and cannot clear durable blocking', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.parse('2026-09-05T00:00:00Z') });
  const work = revisionWork(1);
  const response = exactRevisionResponse(work[0].revision);
  const writing = deferred();
  const finish = deferred();
  let writeSignal;
  const { consumer, account, persistence, events } = coordinatedRuntime({
    getReportingStatus: async ({ view }) =>
      view === 'summary'
        ? { status: 'completed', account_id: ACCOUNT_ID, obligation_counts: { consumer_status_pending: 0 } }
        : revisionLedgerPage(work),
    getMediaBuyDelivery: async (_params, { commit }) =>
      commit.run('consumed', () => ({ result: Promise.resolve(response), settle: async () => committed })),
    syncReportingStatus: async (_params, { signal }) => {
      writeSignal = signal;
      writing.resolve();
      return finish.promise;
    },
  });
  account.reconciliation.expectedPeriods = work.map(item => item.expected);
  const rejected = assert.rejects(consumer.runAccount(ACCOUNT_ID));
  await writing.promise;
  t.mock.timers.tick(180001);
  const stop = consumer.stop();
  let stopped = false;
  void stop.then(() => {
    stopped = true;
  });
  await new Promise(setImmediate);
  assert.equal(writeSignal.aborted, true);
  assert.equal(stopped, false);
  assert.equal(events.includes('complete'), false);
  finish.resolve({ status: 'completed', results: [] });
  await rejected;
  await stop;
  assert.equal(events.includes('complete'), false);
  assert.equal(await persistence.changesCheckpointStore.get(account), undefined);
});

test('stop waits for a retired generation held by a failed notification joiner', async () => {
  const read = deferred();
  const started = deferred();
  const errorStarted = deferred();
  const finishError = deferred();
  const callbackStarted = deferred();
  const finishCallback = deferred();
  const failure = new Error('original transport failure');
  const { consumer, account } = coordinatedRuntime(
    {
      getReportingStatus: async () => {
        started.resolve();
        return read.promise;
      },
    },
    {
      onError: async error => {
        assert.strictEqual(error, failure);
        errorStarted.resolve();
        await finishError.promise;
      },
      onAccountGenerationDrained: async () => {
        callbackStarted.resolve();
        await finishCallback.promise;
      },
    }
  );
  const running = assert.rejects(consumer.runAccount(ACCOUNT_ID), error => error === failure);
  await started.promise;
  const joined = consumer.handleAuthenticatedNotification(
    {
      notification_type: 'reporting.status_changed',
      account_id: ACCOUNT_ID,
      idempotency_key: 'notification-join-failed',
    },
    { consumerScope: account.consumerScope }
  );
  await new Promise(setImmediate);
  consumer.replaceAccounts([]);
  read.reject(failure);
  await running;
  await errorStarted.promise;
  const stop = consumer.stop();
  let stopped = false;
  void stop.then(() => {
    stopped = true;
  });
  await new Promise(setImmediate);
  assert.equal(stopped, false);
  finishError.resolve();
  await callbackStarted.promise;
  assert.equal(stopped, false);
  finishCallback.resolve();
  assert.equal(await joined, null);
  await stop;
});

test('a later status batch cannot dispatch after the original settlement deadline', async t => {
  const now = Date.parse('2026-09-05T00:00:00Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now });
  const work = revisionWork(101, 3600000, now - 102 * 3600000);
  const responses = new Map(
    work.map(({ revision }) => [revision.reporting_revision_id, exactRevisionResponse(revision)])
  );
  let calls = 0;
  const { consumer, account, persistence, events } = coordinatedRuntime({
    getReportingStatus: async ({ view }) =>
      view === 'summary'
        ? { status: 'completed', account_id: ACCOUNT_ID, obligation_counts: { consumer_status_pending: 101 } }
        : revisionLedgerPage(work),
    getMediaBuyDelivery: async ({ reporting_revision_id }) => responses.get(reporting_revision_id),
    syncReportingStatus: async ({ statuses }) => {
      calls++;
      return {
        status: 'completed',
        results: statuses.map(status => ({
          result: 'recorded',
          consumer_status: { ...status, recorded_at: new Date(now).toISOString() },
        })),
      };
    },
  });
  account.reconciliation.expectedPeriods = work.map(item => item.expected);
  const put = persistence.pendingConsumerStatusStore.put;
  let pending = 0;
  persistence.pendingConsumerStatusStore.put = async (...args) => {
    await put(...args);
    if (++pending === 101) t.mock.timers.tick(180001);
  };
  await assert.rejects(consumer.runAccount(ACCOUNT_ID), { code: 'REPORTING_COMMIT_UNCONFIRMED' });
  assert.equal(pending, 101);
  assert.equal(calls, 1);
  assert.equal(events.includes('result'), false);
  assert.equal(events.includes('complete'), false);
  await consumer.stop();
});

test('shutdown persists the interrupted revision after accepted commit work settles', async () => {
  const started = deferred();
  const finish = deferred();
  const work = revisionWork(1);
  const response = exactRevisionResponse(work[0].revision);
  const { consumer, account, persistence, events } = coordinatedRuntime({
    getMediaBuyDelivery: async (_params, { commit }) =>
      commit.run('shutdown-commit', () => {
        started.resolve();
        return {
          result: finish.promise.then(() => response),
          settle: async () => {
            await finish.promise;
            return committed;
          },
        };
      }),
  });
  account.reconciliation.expectedPeriods = work.map(item => item.expected);
  const rejected = assert.rejects(consumer.runAccount(ACCOUNT_ID));
  await started.promise;
  const stop = consumer.stop();
  finish.resolve();
  await rejected;
  await stop;
  assert.equal(
    (await persistence.revisionReadStateStore.get(account)).retryRevisionId,
    work[0].revision.reporting_revision_id
  );
  assert.equal(events.includes('result'), false);
});

for (const outcome of ['working', 'missing', 'partial']) {
  test(`a ${outcome} status acknowledgement retains durable blocking and cannot acknowledge notification`, async t => {
    const work = revisionWork(outcome === 'partial' ? 2 : 1);
    const responses = new Map(
      work.map(({ revision }) => [revision.reporting_revision_id, exactRevisionResponse(revision)])
    );
    const { consumer, account, persistence, events, store } = coordinatedRuntime({
      getReportingStatus: async ({ view }) =>
        view === 'summary' ? { status: 'completed', account_id: ACCOUNT_ID } : revisionLedgerPage(work),
      getMediaBuyDelivery: async ({ reporting_revision_id }) => responses.get(reporting_revision_id),
      syncReportingStatus: async ({ statuses }) => ({
        status: outcome === 'working' ? 'working' : 'completed',
        results:
          outcome === 'partial'
            ? statuses.map((status, index) =>
                index === 0
                  ? { result: 'recorded', consumer_status: { ...status, recorded_at: new Date().toISOString() } }
                  : { result: 'rejected', errors: [{ code: 'UNKNOWN_OUTCOME' }] }
              )
            : [],
      }),
    });
    account.reconciliation.expectedPeriods = work.map(item => item.expected);
    const marked = t.mock.method(persistence.notifications, 'markProcessed');
    const cleared = t.mock.method(persistence.pendingConsumerStatusStore, 'clear');
    await assert.rejects(
      consumer.handleAuthenticatedNotification(
        {
          notification_type: 'reporting.status_changed',
          account_id: ACCOUNT_ID,
          idempotency_key: 'notification-ambiguous-status',
        },
        { consumerScope: account.consumerScope }
      ),
      { code: 'REPORTING_COMMIT_UNCONFIRMED' }
    );
    assert.equal(marked.mock.callCount(), 0);
    assert.equal(cleared.mock.callCount(), outcome === 'partial' ? 1 : 0);
    assert.equal(events.includes('complete'), false);
    assert.equal(
      [...store.records.values()].filter(record => record.kind === 'invocation' && !record.closed).length,
      1
    );
    assert.equal((await consumer.runAccount(ACCOUNT_ID)).state, 'busy');
    await assert.rejects(store.begin(origin()), /durable conflict/);
    await consumer.stop();
  });
}

test('an optional summary timeout still joins the raw read and permits settled status finalization', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.parse('2026-09-05T00:00:00Z') });
  const reading = deferred();
  const finish = deferred();
  const work = revisionWork(1);
  let statuses = 0;
  const { consumer, account, events } = coordinatedRuntime({
    getReportingStatus: async ({ view }) => {
      if (view !== 'summary') return revisionLedgerPage(work);
      reading.resolve();
      return finish.promise;
    },
    getMediaBuyDelivery: async () => exactRevisionResponse(work[0].revision),
    syncReportingStatus: async ({ statuses: posted }) => {
      statuses++;
      return {
        status: 'completed',
        results: posted.map(status => ({
          result: 'recorded',
          consumer_status: { ...status, recorded_at: new Date().toISOString() },
        })),
      };
    },
  });
  account.reconciliation.expectedPeriods = work.map(item => item.expected);
  const running = consumer.runAccount(ACCOUNT_ID);
  await reading.promise;
  t.mock.timers.tick(165000);
  await new Promise(setImmediate);
  assert.equal(statuses, 0);
  assert.equal(events.includes('complete'), false);
  t.mock.timers.tick(1000);
  finish.reject(new Error('optional read timed out'));
  const result = await running;
  assert.equal(result.state, 'reconciled');
  assert.equal(result.reconciliation.consumerStatusPending, undefined);
  assert.equal(statuses, 1);
  assert.equal(events.includes('complete'), true);
  await consumer.stop();
});

test('a rejecting durable completion is attempted once and preserves its original error', async t => {
  const failure = new Error('durable completion failed');
  let attempts = 0;
  const { consumer, account, store, persistence } = coordinatedRuntime({}, { onError: async () => {} });
  store.complete = async () => {
    attempts++;
    throw failure;
  };
  const marked = t.mock.method(persistence.notifications, 'markProcessed');
  await assert.rejects(
    consumer.handleAuthenticatedNotification(
      {
        notification_type: 'reporting.status_changed',
        account_id: ACCOUNT_ID,
        idempotency_key: 'notification-completion-failure',
      },
      { consumerScope: account.consumerScope }
    ),
    error => error === failure
  );
  assert.equal(attempts, 1);
  assert.equal(marked.mock.callCount(), 0);
  await consumer.stop();
});

for (const kind of ['revision', 'adjustment']) {
  test(`an ambiguous ${kind} receipt acknowledgement leaves its invocation open`, async () => {
    const work = revisionWork(1);
    const item = work[0];
    const digest = {
      algorithm: 'sha256',
      value: 'a'.repeat(64),
      canonicalization_id: 'rows-v1',
      canonicalization_uri: 'https://contracts.example/rows-v1',
      canonicalization_sha256: 'b'.repeat(64),
    };
    Object.assign(item.obligation, {
      reconciliation_mode: 'consumer_receipt',
      reconciliation_status: 'pending',
      destination_ref: 'destination-a',
      required_finality: 'official',
      materialization_count: 1,
      successful_materialization_count: 1,
      receipt_count: 0,
      accepted_receipt_count: 0,
    });
    Object.assign(item.revision, {
      finality: 'official',
      finality_basis: 'contractual_cutoff',
      finality_policy_id: 'close-v1',
      finalized_at: item.revision.created_at,
      canonical_content_digest: digest,
    });
    Object.assign(item.expected, {
      reconciliationMode: 'consumer_receipt',
      destinationRef: 'destination-a',
      deliveryMethod: 'dataset_share',
      requiredFinality: 'official',
      verificationProfile: 'canonical_digest',
      officialFinality: { policyId: 'close-v1', basis: 'contractual_cutoff' },
      canonicalization: {
        id: digest.canonicalization_id,
        uri: digest.canonicalization_uri,
        sha256: digest.canonicalization_sha256,
        primaryKeys: ['media_buy_id'],
      },
    });
    const materialization = {
      reporting_materialization_id: 'materialization-a',
      reporting_revision_id: item.revision.reporting_revision_id,
      reporting_obligation_id: item.obligation.reporting_obligation_id,
      delivery_config_id: item.obligation.delivery_config_id,
      delivery_config_version: 1,
      destination_ref: 'destination-a',
      feed_purpose: 'analytics',
      method: 'dataset_share',
      transport: 'delta_sharing',
      attempt: 1,
      status: 'available',
      ready_at: '2026-09-02T00:00:05Z',
      created_at: '2026-09-02T00:00:01Z',
      resource: {
        resource_ref: 'resource-a',
        kind: 'dataset',
        location: 'share.reporting',
        native_version_ref: 'version-1',
        immutability: 'native_version',
        expires_at: '2027-01-01T00:00:00Z',
      },
      verification: {
        verified_at: '2026-09-02T00:00:05Z',
        verification_path: 'representative_consumer',
        verification_profile: 'canonical_digest',
        row_count: 0,
        control_totals: [],
        canonical_content_digest: digest,
      },
    };
    const observation = { rowCount: 0, controlTotals: [], canonicalContentDigest: digest };
    const ledger = revisionLedgerPage(work);
    ledger.scope.finality = ['official'];
    ledger.materializations = [materialization];
    ledger.pagination.total_count++;
    if (kind === 'adjustment') {
      ledger.receipts = [
        buildReportingReceipt(
          { obligation: item.obligation, revision: item.revision, materialization },
          observation,
          'receipt-original',
          '2026-09-02T00:01:00Z'
        ),
      ];
      const adjustment = {
        reporting_adjustment_id: 'adjustment-a',
        adjusts_reporting_revision_id: item.revision.reporting_revision_id,
        reason_code: 'late_attribution',
        accounting_period: { start: item.revision.period.start, end: item.revision.period.end },
        control_total_deltas: [{ name: 'impressions', value: '12', value_type: 'integer', unit: 'impressions' }],
        correction_observed_at: '2026-09-02T01:00:00Z',
        created_at: '2026-09-02T01:00:01Z',
      };
      ledger.adjustments = [{ ...adjustment, canonical_adjustment_sha256: canonicalJsonSha256(adjustment) }];
      ledger.pagination.total_count += 2;
      Object.assign(item.obligation, {
        receipt_count: 1,
        accepted_receipt_count: 1,
        adjustment_count: 1,
        adjustment_receipt_count: 0,
        accepted_adjustment_receipt_count: 0,
        pending_adjustment_count: 1,
      });
    }
    let writes = 0;
    const { consumer, account, events, store } = coordinatedRuntime({
      getReportingStatus: async () => ledger,
      syncReportingReceipts: async request => {
        writes++;
        assert.equal(Boolean(request.adjustment_receipts), kind === 'adjustment');
        return { status: 'completed', results: [] };
      },
    });
    Object.assign(account.reconciliation, {
      expectedPeriods: [item.expected],
      inspect: async () => observation,
      evaluateAdjustment: async () => 'accept',
    });
    await assert.rejects(consumer.runAccount(ACCOUNT_ID), { code: 'RECEIPT_WRITE_FAILED' });
    assert.equal(writes, 1);
    assert.equal(events.includes('complete'), false);
    assert.equal(
      [...store.records.values()].filter(record => record.kind === 'invocation' && !record.closed).length,
      1
    );
    await consumer.stop();
  });
}
