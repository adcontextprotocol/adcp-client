const assert = require('node:assert/strict');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');
const { describe, test } = require('node:test');

const ACCOUNT_ID = 'buyer-account-1';
const AUTHENTICATION = { consumerScope: 'seller.example|buyer-principal-1' };

function deferred() {
  let resolve;
  const promise = new Promise(settle => {
    resolve = settle;
  });
  return { promise, resolve };
}

function page({ checkpoint, total = 0, cursor, hasMore = false, snapshot = checkpoint }) {
  return {
    status: 'completed',
    view: 'periods',
    ledger_snapshot_id: `snapshot-${snapshot}`,
    ledger_as_of: '2026-09-25T00:00:00.000Z',
    changes_checkpoint: checkpoint,
    account_id: ACCOUNT_ID,
    scope: {
      period_start: '2026-01-01T00:00:00.000Z',
      period_end: '2027-01-01T00:00:00.000Z',
      all_accessible_media_buys: true,
      media_buy_ids: [],
      delivery_config_generations: [],
      feed_purposes: [],
      finality: [],
      scope_closed: true,
      coverage_complete: true,
    },
    periods: [],
    revisions: [],
    materializations: [],
    receipts: [],
    consumer_statuses: [],
    pagination: { total_count: total, has_more: hasMore, ...(cursor ? { cursor } : {}) },
  };
}

function memoryPersistence() {
  const cursors = new Map();
  const leases = new Map();
  const notifications = new Map();
  const revisionReads = new Map();
  const id = key => `${key.consumerScope}|${key.accountId}`;
  return {
    checkpointStore: { async get() {}, async put() {} },
    pendingConsumerStatusStore: { async get() {}, async put() {}, async clear() {} },
    changesCheckpointStore: {
      async get(key) {
        return cursors.get(id(key));
      },
      async compareAndSet(key, expected, checkpoint) {
        const existing = cursors.get(id(key));
        if ((existing?.checkpoint ?? null) !== expected) return 'conflict';
        if (expected === checkpoint) return 'unchanged';
        cursors.set(id(key), { checkpoint, generation: (existing?.generation ?? 0) + 1 });
        return 'applied';
      },
    },
    revisionReadStateStore: {
      async get(key) {
        return structuredClone(revisionReads.get(id(key)));
      },
      async put(key, state) {
        revisionReads.set(id(key), structuredClone(state));
      },
    },
    workLeases: {
      async claim({ key, ownerToken }) {
        const keyId = id(key);
        if (leases.has(keyId)) return null;
        const lease = { scopeKey: keyId, ownerToken, generation: 1, expiresAt: '2099-01-01T00:00:00.000Z' };
        leases.set(keyId, lease);
        return lease;
      },
      async renew(lease) {
        return leases.get(lease.scopeKey) === lease ? lease : null;
      },
      async release(lease) {
        if (leases.get(lease.scopeKey) !== lease) return false;
        leases.delete(lease.scopeKey);
        return true;
      },
    },
    notifications: {
      async isProcessed(input) {
        const key = `${id(input)}|${input.idempotencyKey}`;
        const existing = notifications.get(key);
        if (existing && existing !== input.payloadSha256) throw new Error('notification identity conflict');
        return existing !== undefined;
      },
      async markProcessed(input) {
        const key = `${id(input)}|${input.idempotencyKey}`;
        const existing = notifications.get(key);
        if (existing && existing !== input.payloadSha256) throw new Error('notification identity conflict');
        notifications.set(key, input.payloadSha256);
      },
      async pruneProcessed() {
        return 0;
      },
    },
    cursors,
    revisionReads,
  };
}

function fencedMemoryPersistence(ReportingConsumerPersistenceConflictError) {
  const persistence = memoryPersistence();
  const originalPut = persistence.revisionReadStateStore.put;
  let currentLease;
  let generation = 0;
  persistence.workLeases = {
    async claim({ key, ownerToken }) {
      if (currentLease) return null;
      currentLease = {
        scopeKey: `${key.consumerScope}|${key.accountId}`,
        ownerToken,
        generation: ++generation,
        expiresAt: '2099-01-01T00:00:00.000Z',
      };
      return currentLease;
    },
    async renew(lease) {
      return lease === currentLease ? lease : null;
    },
    async release(lease) {
      if (lease !== currentLease) return false;
      currentLease = undefined;
      return true;
    },
  };
  persistence.revisionReadStateStore.put = async (key, state, lease) => {
    if (lease !== currentLease) {
      throw new ReportingConsumerPersistenceConflictError('The revision read state lease is no longer current');
    }
    await originalPut(key, state);
  };
  return {
    persistence,
    replaceLease() {
      assert.ok(currentLease, 'a lease must be active before it can be replaced');
      currentLease = {
        ...currentLease,
        ownerToken: 'replacement-worker',
        generation: ++generation,
      };
    },
    clearLease() {
      currentLease = undefined;
    },
  };
}

function account(client) {
  return {
    consumerScope: 'seller.example|buyer-principal-1',
    accountId: ACCOUNT_ID,
    reconciliation: {
      client,
      request: { account: { account_id: ACCOUNT_ID } },
      expectedPeriods: [],
      inspect: async () => ({ rowCount: 0, controlTotals: [] }),
    },
  };
}

test('run and page log context scopes host reads, persistence, and callbacks', async () => {
  const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/consumer/index.js');
  const storage = new AsyncLocalStorage();
  const seen = [];
  const observe = (operation, cursor) => {
    seen.push({ operation, cursor, context: storage.getStore() });
  };
  const persistence = memoryPersistence();
  const save = persistence.revisionReadStateStore.put;
  persistence.revisionReadStateStore.put = async (key, state, lease) => {
    observe('save', state.ledgerWalk?.cursor);
    return save(key, state, lease);
  };
  const advance = persistence.changesCheckpointStore.compareAndSet;
  persistence.changesCheckpointStore.compareAndSet = async (...args) => {
    observe('checkpoint', args[2]);
    return advance(...args);
  };
  const client = {
    async getReportingStatus(request) {
      observe('read', request.pagination?.cursor);
      return request.pagination?.cursor
        ? page({ checkpoint: 'checkpoint-final' })
        : page({ checkpoint: 'checkpoint-final', cursor: 'next-page', hasMore: true });
    },
    async syncReportingReceipts() {
      return { status: 'completed', results: [] };
    },
  };
  const consumer = createReliableReportingConsumerV1({
    accounts: [account(client)],
    persistence,
    ownerToken: 'consumer-log-context-test',
    runOnStart: false,
    withLogContext: (context, work) => storage.run({ ...storage.getStore(), ...context }, work),
    onResult: async result => observe('result', result.state),
  });
  try {
    assert.equal((await consumer.runAccount(ACCOUNT_ID)).state, 'reconciled');
    const firstRun = [...seen];
    const runId = seen[0].context.runId;
    const nextCursorIds = firstRun
      .filter(({ cursor }) => cursor === 'next-page')
      .map(({ context }) => context.cursorId);
    const nextCursorId = nextCursorIds[0];
    const checkpointId = firstRun.find(({ operation }) => operation === 'checkpoint').context.cursorId;
    assert.match(runId, /^[0-9a-f-]{36}$/);
    assert.equal(new Set(nextCursorIds).size, 1);
    assert.match(nextCursorId, /^[0-9a-f]{16}$/);
    assert.match(checkpointId, /^[0-9a-f]{16}$/);
    assert.notEqual(nextCursorId, createHash('sha256').update('next-page').digest('hex').slice(0, 16));
    assert.deepEqual(
      firstRun.map(({ operation, cursor, context }) => ({
        operation,
        cursor,
        runId: context.runId,
        phase: context.phase,
        cursorId: context.cursorId,
      })),
      [
        { operation: 'read', cursor: undefined, runId, phase: 'page', cursorId: undefined },
        { operation: 'save', cursor: 'next-page', runId, phase: 'page', cursorId: nextCursorId },
        { operation: 'read', cursor: 'next-page', runId, phase: 'page', cursorId: nextCursorId },
        { operation: 'save', cursor: 'next-page', runId, phase: 'page', cursorId: nextCursorId },
        { operation: 'checkpoint', cursor: 'checkpoint-final', runId, phase: 'page', cursorId: checkpointId },
        { operation: 'save', cursor: undefined, runId, phase: 'run', cursorId: undefined },
        { operation: 'result', cursor: 'reconciled', runId, phase: 'run', cursorId: undefined },
      ]
    );
    assert.equal((await consumer.runAccount(ACCOUNT_ID)).state, 'reconciled');
    const secondRun = seen.slice(firstRun.length);
    const secondCursorIds = secondRun
      .filter(({ cursor }) => cursor === 'next-page')
      .map(({ context }) => context.cursorId);
    assert.notEqual(secondRun[0].context.runId, runId);
    assert.equal(new Set(secondCursorIds).size, 1);
    assert.notEqual(secondCursorIds[0], nextCursorId);
    assert.ok(
      seen.every(({ context }) => {
        const fields = Object.keys(context);
        return (
          fields.every(field =>
            ['accountId', 'consumerScope', 'reason', 'accountGenerationToken', 'runId', 'phase', 'cursorId'].includes(
              field
            )
          ) &&
          !JSON.stringify(context).includes('next-page') &&
          !JSON.stringify(context).includes('checkpoint-final')
        );
      })
    );
  } finally {
    await consumer.stop();
  }
});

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

function emptyCommitHost(count, maxLoadMs = 180_000) {
  const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
  const work = revisionWork(count, 3_600_000);
  for (const { obligation } of work) {
    obligation.schedule = { period_duration: 'PT1H', alignment: 'utc', period_timezone: 'UTC', delivery_sla: 'PT1H' };
  }
  const ledger = revisionLedgerPage(work);
  const ids = work.map(item => item.revision.reporting_revision_id);
  const responses = new Map(
    work.map(({ revision }) => [revision.reporting_revision_id, exactRevisionResponse(revision)])
  );
  const writes = [];
  const batches = [];
  const posted = [];
  const serial = [];
  const committed = new Set();
  const heads = new Map();
  const write = id => {
    if (committed.has(id)) return 'already_committed';
    const revision = ledger.revisions.find(item => item.reporting_revision_id === id);
    if (revision.supersedes_reporting_revision_id && !committed.has(revision.supersedes_reporting_revision_id)) {
      write(revision.supersedes_reporting_revision_id);
    }
    heads.set(revision.period.start, responses.get(id).reporting_rows);
    committed.add(id);
    writes.push(id);
    return 'committed';
  };
  const client = {
    getReportingStatus: async () => ledger,
    syncReportingReceipts: async () => ({ status: 'completed', results: [] }),
    async getMediaBuyDelivery({ reporting_revision_id: id }, { deferEmptyCommit }) {
      if (!deferEmptyCommit) {
        serial.push(id);
        write(id);
      }
      return responses.get(id);
    },
    async commitEmptyRevisions(entries) {
      const batch = entries.map(({ revision }) => revision.reporting_revision_id);
      batches.push(batch);
      return new Map(batch.map(id => [id, write(id)]));
    },
    async syncReportingStatus({ statuses }) {
      posted.push(...statuses);
      ledger.consumer_statuses.push(...statuses);
      return {
        status: 'completed',
        results: statuses.map(status => ({ result: 'recorded', reporting_status_id: status.reporting_status_id })),
      };
    },
  };
  const configured = account(client);
  configured.reconciliation.expectedPeriods = work.map(item => item.expected);
  configured.reconciliation.ledgerLimits = { maxLoadMs };
  const persistence = memoryPersistence();
  const errors = [];
  const consumer = createReliableReportingConsumerV1({
    accounts: [configured],
    persistence,
    onError: (error, accountId) => errors.push({ error, accountId }),
    ownerToken: 'empty-commit-consumer',
    runOnStart: false,
  });
  return {
    consumer,
    client,
    ids,
    ledger,
    heads,
    responses,
    batches,
    serial,
    writes,
    write,
    posted,
    persistence,
    errors,
  };
}

function fromBothEnds(items) {
  return Array.from({ length: items.length }, (_, turn) =>
    turn % 2 === 0 ? items[turn / 2] : items[items.length - (turn + 1) / 2]
  );
}

describe('empty revision commitments', () => {
  test('aborts an in-flight revision read at the commit reserve', async t => {
    const { consumer, client, posted, batches } = emptyCommitHost(1, 600);
    t.after(() => consumer.stop());
    let aborted = false;
    client.getMediaBuyDelivery = async (_request, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(signal.reason);
          },
          { once: true }
        );
      });
    const result = await consumer.runAccount(ACCOUNT_ID);
    assert.equal(aborted, true);
    assert.equal(result.reconciliation.consumerStatuses[0].suppressed, 'local_budget_exhausted');
    assert.deepEqual(batches, []);
    assert.deepEqual(posted, []);
  });

  test('commits 16 independent validated revisions together before posting any acknowledgement', async t => {
    const { consumer, client, ids, batches, serial, posted } = emptyCommitHost(16);
    t.after(() => consumer.stop());
    const commit = client.commitEmptyRevisions;
    const release = deferred();
    const entered = deferred();
    client.commitEmptyRevisions = async entries => {
      entered.resolve();
      await release.promise;
      return commit(entries);
    };
    const run = consumer.runAccount(ACCOUNT_ID);
    await Promise.race([entered.promise, run]);
    assert.equal(posted.length, 0);
    release.resolve();
    await run;
    assert.deepEqual(batches, [fromBothEnds(ids)]);
    assert.deepEqual(serial, []);
    assert.deepEqual(
      posted.map(status => status.reporting_revision_id),
      ids
    );
  });

  test('acknowledges no revision when the batch write fails', async t => {
    const { consumer, client, posted, errors } = emptyCommitHost(3);
    t.after(() => consumer.stop());
    client.commitEmptyRevisions = async () => {
      throw new Error('metadata write failed');
    };
    const { reconciliation } = await consumer.runAccount(ACCOUNT_ID);
    assert.deepEqual(posted, []);
    assert.ok(reconciliation.consumerStatuses.every(plan => plan.requiresConsumption && plan.suppressed));
    assert.ok(reconciliation.consumerStatuses.every(plan => plan.emptyRevisionCommit === 'failed'));
    assert.equal(errors.length, 1);
    assert.equal(errors[0].accountId, ACCOUNT_ID);
    assert.equal(errors[0].error.code, 'EMPTY_REVISION_COMMIT_FAILED');
    assert.doesNotMatch(errors[0].error.message, /metadata write failed/);
  });

  test('shutdown cancels the batch and keeps the first unconfirmed revision for retry', async () => {
    const { consumer, client, ids, persistence, posted } = emptyCommitHost(3);
    const entered = deferred();
    client.commitEmptyRevisions = async (entries, { signal }) => {
      entered.resolve();
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    const run = consumer.runAccount(ACCOUNT_ID);
    await Promise.race([entered.promise, run]);
    await consumer.stop();
    assert.equal((await run).state, 'stopping');
    assert.equal(posted.length, 0);
    assert.equal(persistence.cursors.size, 0);
    assert.equal([...persistence.revisionReads.values()][0].retryRevisionId, ids[0]);
  });

  test('replays a partial commit without duplicating writes or acknowledgements', async t => {
    const { consumer, client, ids, writes, write, posted } = emptyCommitHost(3);
    t.after(() => consumer.stop());
    const commit = client.commitEmptyRevisions;
    client.commitEmptyRevisions = async () =>
      new Map([
        [ids[0], write(ids[0])],
        [ids[1], 'deferred'],
      ]);
    const notify = () =>
      consumer.handleAuthenticatedNotification(
        {
          notification_type: 'reporting.ledger_changed',
          idempotency_key: 'partial-empty-commit',
          account_id: ACCOUNT_ID,
        },
        AUTHENTICATION
      );
    const partial = await notify();
    assert.deepEqual(
      posted.map(status => status.reporting_revision_id),
      [ids[0]]
    );
    assert.equal(partial.changesCheckpoint, undefined);
    assert.deepEqual(
      partial.reconciliation.consumerStatuses.map(plan => plan.emptyRevisionCommit),
      ['committed', 'deferred', 'failed']
    );
    client.commitEmptyRevisions = commit;
    assert.equal((await notify()).state, 'reconciled');
    assert.deepEqual(writes, ids);
    assert.equal((await notify()).state, 'duplicate');
    assert.deepEqual(
      posted.map(status => status.reporting_revision_id),
      ids
    );
  });

  test('keeps nonempty reads and successors serial, including an uncommitted predecessor', async t => {
    const { consumer, ids, ledger, responses, serial, batches, writes, posted } = emptyCommitHost(3);
    t.after(() => consumer.stop());
    const [nonempty, successor] = ledger.revisions;
    nonempty.row_count = 1;
    responses.set(ids[0], exactRevisionResponse(nonempty, [{ impressions: 1 }]));
    const predecessor = { ...successor, reporting_revision_id: 'earlier', row_count: 1 };
    responses.set('earlier', exactRevisionResponse(predecessor, [{ impressions: 2 }]));
    successor.supersedes_reporting_revision_id = predecessor.reporting_revision_id;
    ledger.revisions.unshift(predecessor);
    ledger.periods[1].revision_count++;
    ledger.pagination.total_count++;
    await consumer.runAccount(ACCOUNT_ID);
    assert.deepEqual(serial, ids.slice(0, 2));
    assert.deepEqual(writes, [ids[0], ids[2], 'earlier', ids[1]]);
    assert.deepEqual(batches, [[ids[2]]]);
    assert.deepEqual(
      posted.map(status => status.reporting_revision_id),
      ids
    );
  });

  test('an empty successor hides the rows from a previously committed revision', async t => {
    const { consumer, ids, ledger, responses, heads, writes, posted } = emptyCommitHost(1);
    t.after(() => consumer.stop());
    const [first] = ledger.revisions;
    first.row_count = 1;
    responses.set(ids[0], exactRevisionResponse(first, [{ impressions: 1 }]));
    await consumer.runAccount(ACCOUNT_ID);
    assert.deepEqual(heads.get(first.period.start), [{ impressions: 1 }]);
    const next = {
      ...first,
      reporting_revision_id: 'replacement',
      supersedes_reporting_revision_id: ids[0],
      row_count: 0,
    };
    responses.set('replacement', exactRevisionResponse(next));
    ledger.revisions.push(next);
    ledger.periods[0].revision_count++;
    ledger.pagination.total_count++;
    await consumer.runAccount(ACCOUNT_ID);
    assert.deepEqual(writes, [ids[0], 'replacement']);
    assert.deepEqual(heads.get(first.period.start), []);
    assert.deepEqual(
      posted.map(status => status.reporting_revision_id),
      writes
    );
  });

  test('excludes a digest mismatch and bounds each batch to 16 validated revisions', async t => {
    const { consumer, ids, ledger, batches, posted } = emptyCommitHost(18);
    t.after(() => consumer.stop());
    ledger.revisions[0].revision_content_sha256 = 'f'.repeat(64);
    await consumer.runAccount(ACCOUNT_ID);
    assert.deepEqual(batches, [fromBothEnds(ids).slice(1, 17), fromBothEnds(ids).slice(17)]);
    assert.equal(posted[0].failure_code, 'integrity_mismatch');
    assert.equal(posted.filter(status => status.consumer_status === 'received').length, 17);
  });

  test('stops reads at the commit reserve and flushes validated entries within the revision budget', async t => {
    const { consumer, client, ids, posted, batches, persistence } = emptyCommitHost(16);
    t.after(() => consumer.stop());
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    const read = client.getMediaBuyDelivery;
    const reads = [];
    client.getMediaBuyDelivery = async (...args) => {
      reads.push(args[0].reporting_revision_id);
      clock += 11_000;
      return read(...args);
    };
    const commit = client.commitEmptyRevisions;
    client.commitEmptyRevisions = async entries => {
      clock += 14_000;
      return commit(entries);
    };
    const result = await consumer.runAccount(ACCOUNT_ID);
    assert.deepEqual(reads, fromBothEnds(ids).slice(0, 15));
    assert.deepEqual(batches, [fromBothEnds(ids).slice(0, 15)]);
    assert.deepEqual(
      posted.map(status => status.reporting_revision_id),
      ids.filter(id => id !== ids[8])
    );
    assert.equal(result.reconciliation.consumerStatuses[8].suppressed, 'local_budget_exhausted');
    assert.equal(result.changesCheckpoint, 'runtime-revision-checkpoint');
    assert.equal([...persistence.cursors.values()][0].checkpoint, 'runtime-revision-checkpoint');
  });

  test('flushes before a long unread tail spends the commit reserve', async t => {
    const { consumer, client, ids, posted, batches, persistence } = emptyCommitHost(257);
    t.after(() => consumer.stop());
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    const setImmediateBeforeLag = global.setImmediate;
    let tailYields = 0;
    let cutoffReachedAt;
    t.mock.method(global, 'setImmediate', callback => {
      if (cutoffReachedAt !== undefined) {
        clock += 16_000;
        tailYields += 1;
      }
      return setImmediateBeforeLag(callback);
    });
    const read = client.getMediaBuyDelivery;
    const reads = [];
    client.getMediaBuyDelivery = async (...args) => {
      reads.push(args[0].reporting_revision_id);
      clock += 165_000;
      cutoffReachedAt = clock;
      return read(...args);
    };
    const commit = client.commitEmptyRevisions;
    let commitStartedAt;
    client.commitEmptyRevisions = async entries => {
      commitStartedAt = clock;
      return commit(entries);
    };
    const result = await consumer.runAccount(ACCOUNT_ID);
    assert.deepEqual(reads, [ids[0]]);
    assert.deepEqual(batches, [[ids[0]]]);
    assert.equal(commitStartedAt, cutoffReachedAt);
    assert.ok(tailYields > 0);
    assert.deepEqual(
      posted.map(status => status.reporting_revision_id),
      [ids[0]]
    );
    assert.equal(result.changesCheckpoint, 'runtime-revision-checkpoint');
    assert.equal([...persistence.cursors.values()][0].checkpoint, 'runtime-revision-checkpoint');
  });

  test('defers a slow commit and retains the changes checkpoint', async t => {
    const { consumer, client, posted, persistence } = emptyCommitHost(3);
    t.after(() => consumer.stop());
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    const read = client.getMediaBuyDelivery;
    client.getMediaBuyDelivery = async (...args) => {
      clock += 55_000;
      return read(...args);
    };
    const commit = client.commitEmptyRevisions;
    client.commitEmptyRevisions = async entries => {
      clock += 16_000;
      return commit(entries);
    };
    const result = await consumer.runAccount(ACCOUNT_ID);
    assert.equal(result.changesCheckpoint, undefined);
    assert.equal(persistence.cursors.size, 0);
    assert.deepEqual(posted, []);
    assert.deepEqual(
      result.reconciliation.consumerStatuses.map(plan => plan.emptyRevisionCommit),
      ['deferred', 'deferred', 'deferred']
    );
  });

  test('withholds proof when an actual commit exceeds the original deadline', async t => {
    const { consumer, client, posted, persistence } = emptyCommitHost(1, 600);
    t.after(() => consumer.stop());
    let aborted = false;
    client.commitEmptyRevisions = async (_entries, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(signal.reason);
          },
          { once: true }
        );
      });
    const result = await consumer.runAccount(ACCOUNT_ID);
    assert.equal(aborted, true);
    assert.equal(result.reconciliation.consumerStatuses[0].emptyRevisionCommit, 'deferred');
    assert.deepEqual(posted, []);
    assert.equal(result.changesCheckpoint, undefined);
    assert.equal(persistence.cursors.size, 0);
  });

  test('advances the changes checkpoint when the final empty batch lands within the reserve', async t => {
    const { consumer, client, ids, posted, persistence } = emptyCommitHost(3);
    t.after(() => consumer.stop());
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    const read = client.getMediaBuyDelivery;
    client.getMediaBuyDelivery = async (...args) => {
      clock += 55_000;
      return read(...args);
    };
    const commit = client.commitEmptyRevisions;
    client.commitEmptyRevisions = async entries => {
      clock += 14_000;
      return commit(entries);
    };
    const result = await consumer.runAccount(ACCOUNT_ID);
    assert.equal(result.changesCheckpoint, 'runtime-revision-checkpoint');
    assert.deepEqual(
      posted.map(status => status.reporting_revision_id),
      ids
    );
    assert.equal([...persistence.cursors.values()][0].checkpoint, 'runtime-revision-checkpoint');
  });

  test('without the hook reads keep the full budget and empty commits stay serial', async t => {
    const { consumer, client, posted, ids, serial } = emptyCommitHost(3);
    t.after(() => consumer.stop());
    delete client.commitEmptyRevisions;
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    const read = client.getMediaBuyDelivery;
    client.getMediaBuyDelivery = async (...args) => {
      clock += serial.length === 0 ? 170_000 : 1_000;
      return read(...args);
    };
    await consumer.runAccount(ACCOUNT_ID);
    assert.deepEqual(serial, fromBothEnds(ids));
    assert.deepEqual(
      posted.map(status => status.reporting_revision_id),
      ids
    );
  });
});

describe('Reliable Reporting buyer runtime', () => {
  test('resumes after a successfully attested revision across a process restart', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const work = revisionWork();
    const persistence = memoryPersistence();
    const reads = [];
    let visibleWork = work.slice(0, 1);
    const client = {
      async getReportingStatus() {
        return revisionLedgerPage(visibleWork);
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
      async syncReportingStatus(params) {
        return {
          status: 'completed',
          results: params.statuses.map(status => ({
            result: 'recorded',
            reporting_status_id: status.reporting_status_id,
          })),
        };
      },
      async getMediaBuyDelivery({ reporting_revision_id }) {
        reads.push(reporting_revision_id);
        const revision = work.find(item => item.revision.reporting_revision_id === reporting_revision_id).revision;
        return exactRevisionResponse(revision);
      },
    };
    const configuredAccount = {
      ...account(client),
      reconciliation: {
        ...account(client).reconciliation,
        expectedPeriods: work.map(item => item.expected),
      },
    };
    const first = createReliableReportingConsumerV1({
      accounts: [configuredAccount],
      persistence,
      ownerToken: 'buyer-worker-cursor-one',
      runOnStart: false,
    });
    await first.runAccount(ACCOUNT_ID);
    await first.stop();

    visibleWork = work;
    const restarted = createReliableReportingConsumerV1({
      accounts: [configuredAccount],
      persistence,
      ownerToken: 'buyer-worker-cursor-two',
      runOnStart: false,
    });
    await restarted.runAccount(ACCOUNT_ID);
    await restarted.stop();

    assert.deepEqual(reads.slice(0, 3), ['runtime-revision-0000', 'runtime-revision-0002', 'runtime-revision-0001']);
  });

  test('retries a shutdown-cancelled exact revision first after restart', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const work = revisionWork();
    const persistence = memoryPersistence();
    let visibleWork = work.slice(0, 1);
    let cancelledReadStarted;
    const cancelledRead = new Promise(resolve => {
      cancelledReadStarted = resolve;
    });
    let cancelNextRead = false;
    const reads = [];
    const postedRevisionIds = [];
    const client = {
      async getReportingStatus() {
        return revisionLedgerPage(visibleWork);
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
      async syncReportingStatus(params) {
        postedRevisionIds.push(...params.statuses.map(status => status.reporting_revision_id));
        return {
          status: 'completed',
          results: params.statuses.map(status => ({
            result: 'recorded',
            reporting_status_id: status.reporting_status_id,
          })),
        };
      },
      async getMediaBuyDelivery({ reporting_revision_id }, { signal } = {}) {
        reads.push(reporting_revision_id);
        if (cancelNextRead) {
          cancelNextRead = false;
          cancelledReadStarted();
          return new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        const revision = work.find(item => item.revision.reporting_revision_id === reporting_revision_id).revision;
        return exactRevisionResponse(revision);
      },
    };
    const configuredAccount = {
      ...account(client),
      reconciliation: {
        ...account(client).reconciliation,
        expectedPeriods: work.map(item => item.expected),
      },
    };
    const bootstrap = createReliableReportingConsumerV1({
      accounts: [configuredAccount],
      persistence,
      ownerToken: 'buyer-worker-priority-bootstrap',
      runOnStart: false,
    });
    await bootstrap.runAccount(ACCOUNT_ID);
    await bootstrap.stop();

    visibleWork = work;
    cancelNextRead = true;
    const interrupted = createReliableReportingConsumerV1({
      accounts: [configuredAccount],
      persistence,
      ownerToken: 'buyer-worker-priority-interrupted',
      runOnStart: false,
    });
    const interruptedRun = interrupted.runAccount(ACCOUNT_ID);
    await cancelledRead;
    await interrupted.stop();
    await interruptedRun;

    const replacement = structuredClone(work[0]);
    replacement.obligation.reporting_obligation_id = 'runtime-obligation-replacement';
    replacement.revision.reporting_revision_id = 'runtime-revision-replacement';
    replacement.obligation.period.start = '2026-08-30T00:00:00.000Z';
    replacement.obligation.period.end = '2026-08-31T00:00:00.000Z';
    replacement.revision.period = structuredClone(replacement.obligation.period);
    replacement.expected.periodStart = replacement.obligation.period.start;
    replacement.expected.periodEnd = replacement.obligation.period.end;
    visibleWork = [replacement, ...work.slice(1)];
    configuredAccount.reconciliation.expectedPeriods = visibleWork.map(item => item.expected);
    const beforeRestart = reads.length;
    const restarted = createReliableReportingConsumerV1({
      accounts: [configuredAccount],
      persistence,
      ownerToken: 'buyer-worker-priority-restarted',
      runOnStart: false,
    });
    await restarted.runAccount(ACCOUNT_ID);
    await restarted.stop();

    assert.deepEqual(reads.slice(beforeRestart), ['runtime-revision-0002']);
    assert.ok(postedRevisionIds.includes('runtime-revision-0002'));
  });

  test('validates a paged ledger with an application pacing callback on the expected period', async t => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const work = revisionWork(1, 300_000);
    const ledger = revisionLedgerPage(work);
    const persistence = memoryPersistence();
    const calls = [];
    const seller = account({
      async getReportingStatus({ pagination }) {
        calls.push(pagination.cursor);
        return {
          ...ledger,
          periods: pagination.cursor ? [] : ledger.periods,
          revisions: pagination.cursor ? ledger.revisions : [],
          pagination: pagination.cursor
            ? { total_count: 2, has_more: false }
            : { total_count: 2, has_more: true, cursor: 'last' },
        };
      },
      async getMediaBuyDelivery() {
        return exactRevisionResponse(work[0].revision);
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
      async syncReportingStatus({ statuses }) {
        return {
          status: 'completed',
          results: statuses.map(status => ({ result: 'recorded', reporting_status_id: status.reporting_status_id })),
        };
      },
    });
    const measuredPacing = t.mock.fn(async () => 'measured');
    seller.reconciliation.expectedPeriods = [
      { ...work[0].expected, currentFigures: { grain: 'package_interval', measuredPacing } },
    ];
    const consumer = createReliableReportingConsumerV1({
      accounts: [seller],
      persistence,
      ownerToken: 'pacing-reader',
      runOnStart: false,
    });
    t.after(() => consumer.stop());
    const result = await consumer.runAccount(ACCOUNT_ID);
    assert.equal(result.state, 'reconciled');
    assert.deepEqual(calls, [undefined, 'last']);
    assert.equal(result.changesCheckpoint, ledger.changes_checkpoint);
    assert.equal(measuredPacing.mock.callCount(), 0);
  });

  for (const recovery of [
    'same window',
    'local callback',
    'changed coverage requirement',
    'changed request',
    'changed coverage',
    'advanced checkpoint',
    'seller rejection',
    'checkpoint conflict',
    'lease takeover',
  ]) {
    test(`retains the validated walk during revision work: ${recovery}`, async t => {
      const {
        createReliableReportingConsumerV1,
        ReportingConsumerPersistenceConflictError,
      } = require('../../dist/lib/reporting/index.js');
      const { persistence, replaceLease } = fencedMemoryPersistence(ReportingConsumerPersistenceConflictError);
      const key = `${AUTHENTICATION.consumerScope}|${ACCOUNT_ID}`;
      const prior = { checkpoint: 'prior', generation: 4 };
      persistence.cursors.set(key, prior);
      const work = revisionWork(1);
      const ledger = revisionLedgerPage(work);
      if (recovery === 'checkpoint conflict') {
        ledger.consumer_statuses.push({
          reporting_status_id: 'runtime-unrelated-status',
          account_id: ACCOUNT_ID,
          delivery_config_id: 'other-delivery-config',
          delivery_config_version: 1,
          report_definition_id: 'other-report-definition',
          period: work[0].obligation.period,
          consumer_status: 'unreadable',
          reporting_revision_id: 'other-revision',
          status_as_of: '2026-09-05T00:00:00.000Z',
          recorded_at: '2026-09-05T00:00:00.000Z',
        });
      }
      const interrupted = deferred();
      const calls = [];
      const reads = [];
      const seller = account({
        async getReportingStatus({ view, pagination, period }) {
          assert.equal(view, 'periods');
          const cursor = pagination.cursor;
          calls.push(cursor);
          if (cursor === 'last' && recovery === 'seller rejection' && calls.length === 4) {
            return {
              status: 'failed',
              view,
              failure_kind: 'operational',
              errors: [{ code: 'CURSOR_SNAPSHOT_MISMATCH', message: 'Snapshot expired.' }],
            };
          }
          return {
            ...ledger,
            scope: { ...ledger.scope, period_end: period.end },
            periods: cursor ? [] : ledger.periods,
            revisions: cursor === 'last' ? ledger.revisions : [],
            pagination:
              cursor === 'last'
                ? { total_count: 2 + ledger.consumer_statuses.length, has_more: false }
                : {
                    total_count: 2 + ledger.consumer_statuses.length,
                    has_more: true,
                    cursor: cursor ? 'last' : 'middle',
                  },
          };
        },
        async getMediaBuyDelivery({ reporting_revision_id }, { signal }) {
          reads.push(reporting_revision_id);
          if (reads.length > 1) return exactRevisionResponse(work[0].revision);
          interrupted.resolve();
          return new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          );
        },
        async syncReportingReceipts() {
          return { status: 'completed', results: [] };
        },
        async syncReportingStatus({ statuses }) {
          return {
            status: 'completed',
            results: statuses.map(status => ({ result: 'recorded', reporting_status_id: status.reporting_status_id })),
          };
        },
      });
      seller.reconciliation.request.period = { start: ledger.scope.period_start, end: ledger.scope.period_end };
      seller.reconciliation.expectedPeriods = [work[0].expected];
      const start = ownerToken =>
        createReliableReportingConsumerV1({ accounts: [seller], persistence, ownerToken, runOnStart: false });
      const first = start('first-owner');
      const run = first.runAccount(ACCOUNT_ID);
      await interrupted.promise;
      const duringRead = persistence.revisionReads.get(key);
      await first.stop();
      assert.equal((await run).state, 'stopping');
      assert.deepEqual(persistence.cursors.get(key), prior);
      assert.equal(persistence.revisionReads.get(key).retryRevisionId, work[0].revision.reporting_revision_id);
      assert.equal(duringRead?.ledgerWalk?.cursor, 'last');
      assert.deepEqual(duringRead.ledgerWalk.revisions, []);
      if (recovery === 'checkpoint conflict') {
        persistence.pendingConsumerStatusStore.findPending = async keys => ({
          entries: [
            {
              key: keys[0],
              pending: {
                statement: { reporting_status_id: 'runtime-unrecorded-status' },
                claimFingerprint: 'a'.repeat(64),
              },
            },
          ],
          cursor: 'b'.repeat(64),
        });
      }
      if (recovery === 'local callback') {
        seller.reconciliation.expectedPeriods = [
          { ...work[0].expected, currentFigures: { measuredPacing: async () => 'measured' } },
        ];
      }
      if (recovery === 'changed coverage requirement') {
        seller.reconciliation.expectedPeriods = [{ ...work[0].expected, coverageRequirement: 'allow_partial' }];
      }
      if (recovery === 'changed request') seller.reconciliation.request.period.end = '2026-09-03T00:00:00.000Z';
      if (recovery === 'changed coverage')
        seller.reconciliation.expectedPeriods = revisionWork(2).map(item => item.expected);
      if (recovery === 'advanced checkpoint') persistence.cursors.set(key, { checkpoint: 'other', generation: 5 });
      const advance = persistence.changesCheckpointStore.compareAndSet;
      const successor = { revisionReadAfter: 'successor-revision' };
      let beforeAdvance;
      persistence.changesCheckpointStore.compareAndSet = async (...args) => {
        beforeAdvance = persistence.revisionReads.get(key);
        if (recovery === 'checkpoint conflict') return 'conflict';
        const result = await advance(...args);
        if (recovery === 'lease takeover') {
          replaceLease();
          persistence.revisionReads.set(key, successor);
        }
        return result;
      };
      const next = start('second-owner');
      t.after(() => next.stop());
      if (recovery === 'checkpoint conflict') {
        const processed = t.mock.method(persistence.notifications, 'markProcessed');
        await assert.rejects(
          next.handleAuthenticatedNotification(
            {
              notification_type: 'reporting.ledger_changed',
              account_id: ACCOUNT_ID,
              idempotency_key: 'interrupted-ledger-retry',
            },
            AUTHENTICATION
          ),
          { code: 'CHANGES_CHECKPOINT_CONFLICT' }
        );
        assert.equal(processed.mock.callCount(), 0);
        assert.equal(persistence.revisionReads.get(key).ledgerWalk.cursor, 'last');
        assert.equal(persistence.revisionReads.get(key).retryRevisionId, reads[0]);
        assert.equal(persistence.revisionReads.get(key).pendingStatusCursor, 'b'.repeat(64));
        return;
      }
      const result = await next.runAccount(ACCOUNT_ID, 'reporting.ledger_changed');
      const fresh = [undefined, 'middle', 'last'];
      const expected =
        recovery === 'seller rejection'
          ? ['last', ...fresh]
          : ['changed request', 'changed coverage', 'changed coverage requirement', 'advanced checkpoint'].includes(
                recovery
              )
            ? fresh
            : ['last'];
      assert.deepEqual(calls.slice(3), expected);
      assert.deepEqual(reads, [work[0].revision.reporting_revision_id, work[0].revision.reporting_revision_id]);
      assert.equal(beforeAdvance?.ledgerWalk?.cursor, 'last');
      assert.equal(persistence.cursors.get(key).checkpoint, ledger.changes_checkpoint);
      if (recovery === 'lease takeover') {
        assert.equal(result.state, 'lease_lost');
        assert.deepEqual(persistence.revisionReads.get(key), successor);
      } else {
        assert.equal(result.state, 'reconciled');
        assert.deepEqual(persistence.revisionReads.get(key), {});
      }
    });
  }

  test('runs an account with an interrupted revision before the startup walk', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const calls = [];
    const allAccountsRead = deferred();
    const configuredAccounts = ['account-without-retry', 'account-with-retry'].map(accountId => ({
      consumerScope: AUTHENTICATION.consumerScope,
      accountId,
      reconciliation: {
        request: { account: { account_id: accountId } },
        expectedPeriods: [],
        inspect: async () => ({ rowCount: 0, controlTotals: [] }),
        client: {
          async getReportingStatus() {
            calls.push(accountId);
            if (calls.length === 2) allAccountsRead.resolve();
            return { ...page({ checkpoint: `checkpoint-${accountId}` }), account_id: accountId };
          },
          async syncReportingReceipts() {
            return { status: 'completed', results: [] };
          },
        },
      },
    }));
    await persistence.revisionReadStateStore.put(
      { consumerScope: AUTHENTICATION.consumerScope, accountId: 'account-with-retry' },
      { retryRevisionId: 'interrupted-revision' }
    );
    const consumer = createReliableReportingConsumerV1({
      accounts: configuredAccounts,
      persistence,
      ownerToken: 'buyer-worker-startup-priority',
      maxConcurrentAccounts: 1,
    });
    consumer.start();
    await allAccountsRead.promise;
    await consumer.stop();

    assert.deepEqual(calls, ['account-with-retry', 'account-without-retry']);
  });

  test('resumes a bounded run after the last exact revision it attempted', async () => {
    const {
      ReportingRevisionReadDeferredError,
      createReliableReportingConsumerV1,
    } = require('../../dist/lib/reporting/index.js');
    const work = revisionWork();
    const reads = [];
    let run = 1;
    const client = {
      async getReportingStatus() {
        return revisionLedgerPage(work);
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
      async syncReportingStatus(params) {
        return {
          status: 'completed',
          results: params.statuses.map(status => ({
            result: 'recorded',
            reporting_status_id: status.reporting_status_id,
          })),
        };
      },
      async getMediaBuyDelivery({ reporting_revision_id }) {
        reads.push({ run, reportingRevisionId: reporting_revision_id });
        if (run === 1 && reads.filter(read => read.run === 1).length > 1) {
          return new Promise(() => {});
        }
        throw new ReportingRevisionReadDeferredError();
      },
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [
        {
          ...account(client),
          reconciliation: {
            ...account(client).reconciliation,
            expectedPeriods: work.map(item => item.expected),
            ledgerLimits: { maxLoadMs: 20 },
          },
        },
      ],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-revision-rotation',
      runOnStart: false,
    });

    await consumer.runAccount(ACCOUNT_ID);
    assert.deepEqual(
      reads.filter(read => read.run === 1).map(read => read.reportingRevisionId),
      ['runtime-revision-0000', 'runtime-revision-0002']
    );
    run = 2;
    await consumer.runAccount(ACCOUNT_ID);
    assert.equal(
      reads.find(read => read.run === 2).reportingRevisionId,
      'runtime-revision-0001',
      'the oldest side starts after the revision it last attempted'
    );
    await consumer.stop();
  });

  test('resumes at the interrupted page without replaying validated pages after the ledger deadline', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const work = revisionWork(1);
    const persistence = memoryPersistence();
    const cursors = [];
    const changeProbes = [];
    const exactReads = [];
    let run = 1;
    const client = {
      async getReportingStatus(params, { signal }) {
        const cursor = params.pagination?.cursor;
        if (params.view === 'periods') cursors.push({ run, cursor });
        if (params.changes_after) changeProbes.push(params.changes_after);
        if (run === 1 && cursor === 'walk-2') {
          return await new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        if (cursor === undefined) {
          return {
            ...revisionLedgerPage(work),
            periods: work.map(item => item.obligation),
            revisions: [],
            pagination: { total_count: 2, has_more: true, cursor: 'walk-1' },
          };
        }
        if (cursor === 'walk-1') {
          return {
            ...revisionLedgerPage(work),
            periods: [],
            revisions: work.map(item => item.revision),
            pagination: { total_count: 2, has_more: true, cursor: 'walk-2' },
          };
        }
        return {
          ...revisionLedgerPage(work),
          periods: [],
          revisions: [],
          pagination: { total_count: 2, has_more: false },
        };
      },
      async getMediaBuyDelivery({ reporting_revision_id }) {
        exactReads.push(reporting_revision_id);
        return exactRevisionResponse(work[0].revision);
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
      async syncReportingStatus(params) {
        return {
          status: 'completed',
          results: params.statuses.map(status => ({
            result: 'recorded',
            reporting_status_id: status.reporting_status_id,
          })),
        };
      },
    };
    const consumerOptions = {
      accounts: [
        {
          ...account(client),
          reconciliation: {
            ...account(client).reconciliation,
            expectedPeriods: work.map(item => item.expected),
            ledgerLimits: { maxLoadMs: 20 },
          },
        },
      ],
      persistence,
      ownerToken: 'buyer-worker-ledger-walk-resume',
      runOnStart: false,
    };
    const first = createReliableReportingConsumerV1(consumerOptions);

    await assert.rejects(first.runAccount(ACCOUNT_ID), error => error.code === 'LEDGER_LIMIT_EXCEEDED');
    await first.stop();
    const { ledgerWalk } = [...persistence.revisionReads.values()][0];
    assert.equal(ledgerWalk.pageCount, 2);
    assert.equal(ledgerWalk.cursor, 'walk-2');
    assert.deepEqual(ledgerWalk.seenCursors, ['walk-1', 'walk-2']);
    assert.equal(persistence.cursors.size, 0, 'a partial ledger cannot advance the change feed');
    assert.deepEqual(exactReads, []);
    persistence.cursors.set(`${AUTHENTICATION.consumerScope}|${ACCOUNT_ID}`, {
      checkpoint: 'checkpoint-before-saved-walk',
      generation: 1,
    });
    run = 2;
    const restarted = createReliableReportingConsumerV1({
      ...consumerOptions,
      ownerToken: 'buyer-worker-ledger-walk-resumed',
    });
    const completed = await restarted.runAccount(ACCOUNT_ID, 'poll');

    assert.equal(completed.state, 'reconciled');
    assert.deepEqual(cursors, [
      { run: 1, cursor: undefined },
      { run: 1, cursor: 'walk-1' },
      { run: 1, cursor: 'walk-2' },
      { run: 2, cursor: 'walk-2' },
    ]);
    assert.deepEqual(exactReads, [work[0].revision.reporting_revision_id]);
    assert.deepEqual(changeProbes, [], 'a saved walk resumes without an incremental probe');
    assert.equal([...persistence.revisionReads.values()][0].ledgerWalk, undefined);
    await restarted.stop();
  });

  async function runOversizedWalk(changedValidation, untaggablePrefix, throwingReporter) {
    const {
      createPostgresReportingConsumerRuntimeV1,
      createReliableReportingConsumerV1,
    } = require('../../dist/lib/reporting/index.js');
    const maxStateBytes = createPostgresReportingConsumerRuntimeV1({
      db: {
        async query() {
          throw new Error('unexpected PostgreSQL query');
        },
      },
      namespace: 'oversized-checkpoint-test',
    }).revisionReadStateStore.maxStateBytes;
    assert.equal(maxStateBytes, 32 * 1024 * 1024);
    const work = revisionWork(1);
    work[0].revision.ext = { checkpoint_padding: 'x'.repeat(maxStateBytes) };
    const persistence = memoryPersistence();
    persistence.revisionReadStateStore.maxStateBytes = maxStateBytes;
    const originalPut = persistence.revisionReadStateStore.put;
    const reads = [];
    const savedPages = [];
    const acknowledged = [];
    const statusWrites = [];
    const processed = [];
    const diagnostics = [];
    const originalMarkProcessed = persistence.notifications.markProcessed;
    persistence.notifications.markProcessed = async input => {
      processed.push(input);
      await originalMarkProcessed(input);
    };
    const key = `${AUTHENTICATION.consumerScope}|${ACCOUNT_ID}`;
    let run = 1;
    persistence.revisionReadStateStore.put = async (key, state, lease) => {
      const bytes = Buffer.byteLength(JSON.stringify(state), 'utf8');
      if (bytes > persistence.revisionReadStateStore.maxStateBytes) {
        throw new RangeError('revision read state exceeds its storage limit');
      }
      if (state.ledgerWalk) savedPages.push(state.ledgerWalk.pageCount);
      await originalPut(key, state, lease);
    };
    const client = {
      async getReportingStatus({ pagination, view }) {
        const cursor = pagination?.cursor;
        if (view === 'periods') reads.push({ run, cursor });
        if (cursor === 'walk-1' && run === 1) throw new Error('seller read interrupted');
        return {
          ...revisionLedgerPage(work),
          periods: cursor === undefined ? [work[0].obligation] : [],
          revisions: cursor === 'walk-1' ? [work[0].revision] : [],
          consumer_statuses: [...acknowledged],
          pagination: {
            total_count: 2,
            has_more: cursor !== 'walk-2',
            ...(cursor === undefined ? { cursor: 'walk-1' } : cursor === 'walk-1' ? { cursor: 'walk-2' } : {}),
          },
        };
      },
      async getMediaBuyDelivery() {
        return exactRevisionResponse(work[0].revision);
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
      async syncReportingStatus({ statuses }) {
        statusWrites.push(...statuses);
        acknowledged.push(...statuses);
        return {
          status: 'completed',
          results: statuses.map(status => ({ result: 'recorded', reporting_status_id: status.reporting_status_id })),
        };
      },
    };
    const options = {
      accounts: [
        {
          ...account(client),
          reconciliation: { ...account(client).reconciliation, expectedPeriods: [work[0].expected] },
        },
      ],
      persistence,
      runOnStart: false,
      onError: error => {
        diagnostics.push(error);
        if (throwingReporter) throw new Error('diagnostic observer failed');
      },
    };
    const notification = {
      notification_type: 'reporting.ledger_changed',
      account_id: ACCOUNT_ID,
      idempotency_key: 'oversized-ledger-walk',
    };
    const first = createReliableReportingConsumerV1({ ...options, ownerToken: 'oversized-first' });
    try {
      await assert.rejects(
        first.handleAuthenticatedNotification(notification, AUTHENTICATION),
        /seller read interrupted/
      );
    } finally {
      await first.stop();
    }
    assert.deepEqual(savedPages, [1]);
    assert.ok(Buffer.byteLength(JSON.stringify(work[0].revision), 'utf8') > maxStateBytes);
    assert.equal([...persistence.revisionReads.values()][0].ledgerWalk.cursor, 'walk-1');
    assert.equal(persistence.cursors.size, 0);
    if (untaggablePrefix) {
      persistence.revisionReadStateStore.maxStateBytes = Buffer.byteLength(
        JSON.stringify(persistence.revisionReads.get(key)),
        'utf8'
      );
    }
    const originalAdvance = persistence.changesCheckpointStore.compareAndSet;
    let beforeAdvance;
    let conflict = true;
    persistence.changesCheckpointStore.compareAndSet = async (...args) => {
      beforeAdvance = structuredClone(persistence.revisionReads.get(key));
      if (conflict) {
        conflict = false;
        return 'conflict';
      }
      return originalAdvance(...args);
    };
    run = 2;
    const second = createReliableReportingConsumerV1({ ...options, ownerToken: 'oversized-second' });
    try {
      await assert.rejects(second.handleAuthenticatedNotification(notification, AUTHENTICATION), {
        code: 'CHANGES_CHECKPOINT_CONFLICT',
      });
      assert.deepEqual(
        reads.filter(read => read.run === 2).map(read => read.cursor),
        ['walk-1', 'walk-2']
      );
      assert.deepEqual(savedPages, untaggablePrefix ? [1] : [1, 1]);
      if (untaggablePrefix) {
        assert.equal(beforeAdvance.ledgerWalk, undefined);
        assert.equal(persistence.revisionReads.get(key).ledgerWalk, undefined);
      } else {
        assert.equal(beforeAdvance.ledgerWalk.cursor, 'walk-1');
        assert.ok(beforeAdvance.ledgerWalk.validatedAgainst);
        assert.deepEqual(persistence.revisionReads.get(key).ledgerWalk, beforeAdvance.ledgerWalk);
      }
      assert.equal(processed.length, 0);
      assert.equal(diagnostics.filter(error => error.code === 'LEDGER_WALK_CHECKPOINT_SKIPPED').length, 1);
    } finally {
      await second.stop();
    }
    if (changedValidation) {
      options.accounts[0].reconciliation.expectedPeriods = [
        { ...work[0].expected, coverageRequirement: 'allow_partial' },
      ];
    }
    if (untaggablePrefix) {
      options.accounts[0].reconciliation.request = {
        account: { account_id: ACCOUNT_ID },
        period: { start: work[0].obligation.period.start, end: work[0].obligation.period.end },
      };
    }
    run = 3;
    const third = createReliableReportingConsumerV1({ ...options, ownerToken: 'oversized-third' });
    try {
      const completed = await third.handleAuthenticatedNotification(notification, AUTHENTICATION);
      assert.equal(completed.state, 'reconciled');
      assert.equal(completed.reconciliation.consumerStatuses[0].consumerStatus, 'received');
      assert.equal(completed.reconciliation.failedConsumerStatuses.length, 0);
      assert.equal(statusWrites.length, 1);
      assert.equal(Boolean(beforeAdvance.ledgerWalk?.validatedAgainst), !untaggablePrefix);
      assert.deepEqual(
        reads.filter(read => read.run === 3).map(read => read.cursor),
        changedValidation || untaggablePrefix ? [undefined, 'walk-1', 'walk-2'] : ['walk-1', 'walk-2']
      );
      assert.equal(persistence.cursors.get(key).checkpoint, 'runtime-revision-checkpoint');
      assert.equal(persistence.revisionReads.get(key).ledgerWalk, undefined);
      assert.equal(processed.length, 1);
      assert.equal(diagnostics.filter(error => error.code === 'LEDGER_WALK_CHECKPOINT_SKIPPED').length, 2);
      assert.equal((await third.handleAuthenticatedNotification(notification, AUTHENTICATION)).state, 'duplicate');
      assert.equal(processed.length, 1);
    } finally {
      await third.stop();
    }
  }

  for (const [name, changedValidation, untaggablePrefix, throwingReporter] of [
    ['stable validation', false, false, false],
    ['changed validation', true, false, false],
    ['untaggable prefix and changed request', false, true, false],
    ['throwing diagnostic observer', false, false, true],
  ]) {
    test(`settles a ledger walk above 32 MiB after a conflict with ${name}`, () =>
      runOversizedWalk(changedValidation, untaggablePrefix, throwingReporter));
  }

  test('reports an oversized checkpoint once across fresh leases for one notification', async t => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const maxStateBytes = 32 * 1024 * 1024;
    const work = revisionWork(1);
    work[0].revision.ext = { checkpoint_padding: 'x'.repeat(maxStateBytes) };
    const persistence = memoryPersistence();
    persistence.revisionReadStateStore.maxStateBytes = maxStateBytes;
    const originalPut = persistence.revisionReadStateStore.put;
    persistence.revisionReadStateStore.put = async (key, state, lease) => {
      if (Buffer.byteLength(JSON.stringify(state), 'utf8') > maxStateBytes) {
        throw new RangeError('revision read state exceeds its storage limit');
      }
      await originalPut(key, state, lease);
    };
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    let claims = 0;
    const originalClaim = persistence.workLeases.claim;
    persistence.workLeases.claim = async input => {
      claims++;
      return originalClaim(input);
    };
    const diagnostics = [];
    const processed = [];
    const reads = [];
    const acknowledged = [];
    const originalMarkProcessed = persistence.notifications.markProcessed;
    persistence.notifications.markProcessed = async input => {
      processed.push(input);
      await originalMarkProcessed(input);
    };
    let pageTwoReads = 0;
    const client = {
      async getReportingStatus({ pagination, view }) {
        const cursor = pagination?.cursor;
        if (view === 'periods') reads.push(cursor);
        if (cursor === 'walk-1' && ++pageTwoReads === 1) now += 1_000;
        return {
          ...revisionLedgerPage(work),
          periods: cursor === undefined ? [work[0].obligation] : [],
          revisions: cursor === 'walk-1' ? [work[0].revision] : [],
          consumer_statuses: [...acknowledged],
          pagination: {
            total_count: 2,
            has_more: cursor !== 'walk-2',
            ...(cursor === undefined ? { cursor: 'walk-1' } : cursor === 'walk-1' ? { cursor: 'walk-2' } : {}),
          },
        };
      },
      async getMediaBuyDelivery() {
        return exactRevisionResponse(work[0].revision);
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
      async syncReportingStatus({ statuses }) {
        acknowledged.push(...statuses);
        return {
          status: 'completed',
          results: statuses.map(status => ({ result: 'recorded', reporting_status_id: status.reporting_status_id })),
        };
      },
    };
    const seller = account(client);
    seller.continueLedgerWithinLease = false;
    seller.reconciliation.expectedPeriods = [work[0].expected];
    seller.reconciliation.ledgerLimits = { maxLoadMs: 1_000 };
    const consumer = createReliableReportingConsumerV1({
      accounts: [seller],
      persistence,
      ownerToken: 'oversized-two-leases',
      runOnStart: false,
      onError: error => diagnostics.push(error),
    });
    const notification = {
      notification_type: 'reporting.ledger_changed',
      account_id: ACCOUNT_ID,
      idempotency_key: 'oversized-two-lease-notification',
    };
    try {
      const result = await consumer.handleAuthenticatedNotification(notification, AUTHENTICATION);
      assert.equal(result.state, 'reconciled');
      assert.equal(result.reconciliation.consumerStatuses[0].consumerStatus, 'received');
      assert.deepEqual(reads, [undefined, 'walk-1', 'walk-1', 'walk-2']);
      assert.equal(claims, 2);
      assert.equal(diagnostics.filter(error => error.code === 'LEDGER_WALK_CHECKPOINT_SKIPPED').length, 1);
      assert.equal(processed.length, 1);
      assert.equal((await consumer.handleAuthenticatedNotification(notification, AUTHENTICATION)).state, 'duplicate');
      assert.equal(processed.length, 1);
    } finally {
      await consumer.stop();
    }
  });

  for (const failure of ['advance', 'clear']) {
    test(`does not acknowledge a validated walk without a fitting prefix when checkpoint ${failure} fails`, async () => {
      const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
      const persistence = memoryPersistence();
      persistence.revisionReadStateStore.maxStateBytes = 1;
      const key = `${AUTHENTICATION.consumerScope}|${ACCOUNT_ID}`;
      const processed = [];
      const originalMarkProcessed = persistence.notifications.markProcessed;
      persistence.notifications.markProcessed = async input => {
        processed.push(input);
        await originalMarkProcessed(input);
      };
      const failureError = new Error(`${failure} failed`);
      if (failure === 'advance') {
        persistence.changesCheckpointStore.compareAndSet = async () => 'conflict';
      } else {
        persistence.cursors.set(key, { checkpoint: 'previous', generation: 1 });
        persistence.changesCheckpointStore.clear = async () => {
          throw failureError;
        };
      }
      const client = {
        async getReportingStatus({ pagination }) {
          return page({
            checkpoint: failure === 'advance' ? 'current' : undefined,
            cursor: pagination?.cursor ? undefined : 'next',
            hasMore: !pagination?.cursor,
          });
        },
        async syncReportingReceipts() {
          return { status: 'completed', results: [] };
        },
      };
      const consumer = createReliableReportingConsumerV1({
        accounts: [account(client)],
        persistence,
        ownerToken: `no-prefix-${failure}`,
        runOnStart: false,
      });
      try {
        const work = consumer.handleAuthenticatedNotification(
          {
            notification_type: 'reporting.ledger_changed',
            account_id: ACCOUNT_ID,
            idempotency_key: `no-prefix-checkpoint-${failure}`,
          },
          AUTHENTICATION
        );
        if (failure === 'advance') await assert.rejects(work, { code: 'CHANGES_CHECKPOINT_CONFLICT' });
        else await assert.rejects(work, error => error === failureError);
        assert.equal(processed.length, 0);
        assert.equal(persistence.revisionReads.get(key)?.ledgerWalk, undefined);
      } finally {
        await consumer.stop();
      }
    });
  }

  test('reports an ordinary final revision-state failure after a successful checkpoint advance', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const finalFailure = new Error('final revision state write failed');
    const reported = [];
    const processed = [];
    let advanced = false;
    const originalAdvance = persistence.changesCheckpointStore.compareAndSet;
    persistence.changesCheckpointStore.compareAndSet = async (...args) => {
      const result = await originalAdvance(...args);
      advanced = result === 'applied';
      return result;
    };
    const originalPut = persistence.revisionReadStateStore.put;
    persistence.revisionReadStateStore.put = async (key, state) => {
      if (advanced && !state.ledgerWalk) throw finalFailure;
      await originalPut(key, state);
    };
    const originalMarkProcessed = persistence.notifications.markProcessed;
    persistence.notifications.markProcessed = async input => {
      processed.push(input);
      await originalMarkProcessed(input);
    };
    const client = {
      async getReportingStatus({ pagination, view }) {
        if (view !== 'periods') return page({ checkpoint: 'current' });
        return page({
          checkpoint: 'current',
          cursor: pagination?.cursor ? undefined : 'next',
          hasMore: !pagination?.cursor,
        });
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [account(client)],
      persistence,
      ownerToken: 'ordinary-final-state-failure',
      runOnStart: false,
      onError: error => reported.push(error),
    });
    try {
      const result = await consumer.handleAuthenticatedNotification(
        {
          notification_type: 'reporting.ledger_changed',
          account_id: ACCOUNT_ID,
          idempotency_key: 'ordinary-final-state-failure',
        },
        AUTHENTICATION
      );
      assert.equal(result.state, 'reconciled');
      assert.deepEqual(reported, [finalFailure]);
      assert.equal(processed.length, 1);
      assert.equal(persistence.cursors.get(`${AUTHENTICATION.consumerScope}|${ACCOUNT_ID}`).checkpoint, 'current');
    } finally {
      await consumer.stop();
    }
  });

  for (const expired of [false, true]) {
    const outcome = expired ? 'discards an expired snapshot' : 'resumes at page 64';
    test(`a 30s status timeout saves page 63 and ${outcome} after restart`, async t => {
      const {
        createReliableReportingConsumerV1,
        ReportingConsumerPersistenceConflictError,
      } = require('../../dist/lib/reporting/index.js');
      const { persistence } = fencedMemoryPersistence(ReportingConsumerPersistenceConflictError);
      const key = `${AUTHENTICATION.consumerScope}|${ACCOUNT_ID}`;
      const ledger = revisionLedgerPage(revisionWork(64, 300_000));
      const processed = t.mock.method(persistence.notifications, 'markProcessed');
      const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      const requested = deferred();
      const calls = [];
      const walkWrites = [];
      const put = persistence.revisionReadStateStore.put;
      persistence.revisionReadStateStore.put = async (key, state, lease) => {
        const before = await persistence.revisionReadStateStore.get(key);
        await put(key, state, lease);
        if (before?.ledgerWalk || state.ledgerWalk) walkWrites.push([lease.generation, state.ledgerWalk?.pageCount]);
      };
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse(ledger.ledger_as_of) });
      const expiresAt = Date.now() + 15 * 60_000;
      const seller = account({
        async getReportingStatus({ view, pagination }) {
          if (view !== 'periods') return page({ checkpoint: 'summary' });
          const cursor = pagination.cursor;
          calls.push(cursor);
          if (calls.length === 64) {
            requested.resolve();
            return new Promise((_, reject) => setTimeout(() => reject(timeout), 30_000));
          }
          if (Date.now() >= expiresAt) {
            if (!cursor) return page({ checkpoint: 'fresh' });
            return {
              status: 'failed',
              view: 'periods',
              failure_kind: 'operational',
              errors: [{ code: 'CURSOR_SNAPSHOT_MISMATCH', message: 'Snapshot expired.' }],
            };
          }
          const index = Number(cursor ?? 0);
          return {
            ...ledger,
            periods: [ledger.periods[index]],
            revisions: [ledger.revisions[index]],
            pagination: {
              total_count: 128,
              has_more: index < 63,
              ...(index < 63 ? { cursor: String(index + 1) } : {}),
            },
          };
        },
      });
      seller.reconciliation.ledgerLimits = { maxLoadMs: 180_000 };
      const start = ownerToken => createReliableReportingConsumerV1({ accounts: [seller], persistence, ownerToken });
      const first = start('first-owner');
      t.after(() => first.stop());
      const poll = first.runAccount(ACCOUNT_ID, 'poll');
      await requested.promise;
      const joined = first.runAccount(ACCOUNT_ID, 'reporting.ledger_changed');
      const rejected = Promise.all([poll, joined].map(run => assert.rejects(run, error => error === timeout)));
      t.mock.timers.tick(30_000);
      await rejected;
      await first.stop();
      assert.equal(calls.length, 64);
      assert.deepEqual(walkWrites, [
        [1, 1],
        [1, 63],
      ]);
      const { ledgerWalk } = persistence.revisionReads.get(key);
      assert.equal(ledgerWalk.cursor, '63');
      assert.deepEqual(ledgerWalk.seenCursors, calls.slice(1));
      assert.deepEqual(ledgerWalk.obligations, ledger.periods.slice(0, 63));
      assert.deepEqual(ledgerWalk.revisions, ledger.revisions.slice(0, 63));
      assert.equal(persistence.cursors.size, 0);
      assert.equal(processed.mock.callCount(), 0);

      t.mock.timers.tick(expiresAt - Date.now() - (expired ? 0 : 1));
      const restarted = start('next-owner');
      t.after(() => restarted.stop());
      const notification = {
        notification_type: 'reporting.ledger_changed',
        account_id: ACCOUNT_ID,
        idempotency_key: 'ledger-notification-0064',
      };
      const result = await restarted.handleAuthenticatedNotification(notification, AUTHENTICATION);
      assert.equal(result.state, 'reconciled');
      assert.deepEqual(calls.slice(64), expired ? ['63', undefined] : ['63']);
      assert.deepEqual(result.reconciliation.ledger.obligations, expired ? [] : ledger.periods);
      assert.deepEqual(result.reconciliation.ledger.revisions, expired ? [] : ledger.revisions);
      assert.equal(persistence.cursors.get(key).checkpoint, expired ? 'fresh' : ledger.changes_checkpoint);
      assert.equal(persistence.revisionReads.get(key).ledgerWalk, undefined);
      assert.deepEqual(
        walkWrites.slice(2),
        expired
          ? [[2, undefined]]
          : [
              [2, 63],
              [2, undefined],
            ]
      );
      assert.equal((await restarted.handleAuthenticatedNotification(notification, AUTHENTICATION)).state, 'duplicate');
      assert.equal(processed.mock.callCount(), 1);
    });
  }

  for (const [reason, error, savedPages] of [
    ['request timeout', Object.assign(new Error(), { code: 'REQUEST_TIMEOUT' }), 2],
    ['MCP timeout', Object.assign(new Error(), { code: -32001 }), 2],
    ['task timeout', Object.assign(new Error(), { code: 'TASK_TIMEOUT' }), 2],
    ['cancellation', new DOMException('Cancelled', 'AbortError'), 1],
    ['nonretryable timeout', Object.assign(new Error(), { name: 'TimeoutError', retryable: false }), 1],
    ['unclassified failure', new Error('Request timed out'), 1],
    ['lost lease', new DOMException('Timed out', 'TimeoutError'), 1],
  ]) {
    test(`status read failure preserves only eligible progress on ${reason}`, async t => {
      const {
        createReliableReportingConsumerV1,
        ReportingConsumerPersistenceConflictError,
      } = require('../../dist/lib/reporting/index.js');
      const { persistence, replaceLease } = fencedMemoryPersistence(ReportingConsumerPersistenceConflictError);
      const key = `${AUTHENTICATION.consumerScope}|${ACCOUNT_ID}`;
      const rotation = { revisionReadAfter: 'previous', retryRevisionId: 'retry' };
      persistence.revisionReads.set(key, rotation);
      const seller = account({
        async getReportingStatus({ pagination }) {
          if (pagination.cursor === '2') {
            if (reason === 'lost lease') replaceLease();
            throw error;
          }
          return page({ checkpoint: 'partial', cursor: pagination.cursor ? '2' : '1', hasMore: true });
        },
      });
      const consumer = createReliableReportingConsumerV1({
        accounts: [seller],
        persistence,
        ownerToken: 'status-owner',
      });
      t.after(() => consumer.stop());
      const run = consumer.runAccount(ACCOUNT_ID, 'reporting.ledger_changed');
      if (reason === 'lost lease') assert.equal((await run).state, 'lease_lost');
      else await assert.rejects(run, failure => failure === error);
      const { ledgerWalk, ...retained } = persistence.revisionReads.get(key);
      assert.deepEqual(retained, rotation);
      assert.equal(ledgerWalk.pageCount, savedPages);
      assert.equal(persistence.cursors.size, 0);
    });
  }

  test('finishes a large saved ledger snapshot when a replacement advances the period window', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const work = revisionWork(1);
    const persistence = memoryPersistence();
    const calls = [];
    const exactReads = [];
    const pageCount = 66;
    const initialPeriod = {
      start: '2026-09-01T00:00:00.000Z',
      end: '2026-09-02T00:00:00.000Z',
    };
    const advancedPeriod = {
      ...initialPeriod,
      end: '2026-09-02T00:05:00.000Z',
    };
    let run = 1;
    const client = {
      async getReportingStatus(params, { signal }) {
        const currentPage = params.pagination?.cursor ? Number(params.pagination.cursor.slice('page-'.length)) : 1;
        calls.push({
          run,
          currentPage,
          period: params.period,
          view: params.view,
          changesAfter: params.changes_after,
        });
        if (run === 1 && currentPage === 2) {
          return await new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        const hasMore = currentPage < pageCount;
        const ledgerPage = currentPage === 1 ? revisionLedgerPage(work) : page({ checkpoint: 'window-checkpoint' });
        return {
          ...ledgerPage,
          ledger_snapshot_id: 'snapshot-window-walk',
          ledger_as_of: '2026-09-02T00:10:00.000Z',
          changes_checkpoint: 'window-checkpoint',
          scope: {
            period_start: params.period.start,
            period_end: params.period.end,
            all_accessible_media_buys: true,
            delivery_config_generations: [
              {
                delivery_config_id: 'runtime-delivery-config',
                delivery_config_version: 1,
                feed_purpose: 'analytics',
              },
            ],
            feed_purposes: ['analytics'],
            finality: ['snapshot'],
            scope_closed: true,
            coverage_complete: true,
          },
          pagination: {
            total_count: 6_543,
            has_more: hasMore,
            ...(hasMore ? { cursor: `page-${currentPage + 1}` } : {}),
          },
        };
      },
      async getMediaBuyDelivery({ reporting_revision_id }) {
        exactReads.push(reporting_revision_id);
        return exactRevisionResponse(work[0].revision);
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
      async syncReportingStatus(params) {
        return {
          status: 'completed',
          results: params.statuses.map(status => ({
            result: 'recorded',
            reporting_status_id: status.reporting_status_id,
          })),
        };
      },
    };
    const configuredAccount = (generation, period) => ({
      ...account(client),
      accountGenerationToken: generation,
      reconciliation: {
        ...account(client).reconciliation,
        request: { account: { account_id: ACCOUNT_ID }, period },
        expectedPeriods: work.map(item => item.expected),
        ledgerLimits: { maxLoadMs: generation === 'generation-1' ? 20 : 2_000 },
      },
    });
    const consumer = createReliableReportingConsumerV1({
      accounts: [configuredAccount('generation-1', initialPeriod)],
      persistence,
      ownerToken: 'buyer-worker-window-advance',
      runOnStart: false,
    });

    try {
      await assert.rejects(consumer.runAccount(ACCOUNT_ID), error => error.code === 'LEDGER_LIMIT_EXCEEDED');
      consumer.replaceAccounts([configuredAccount('generation-2', advancedPeriod)]);
      run = 2;
      const completed = await consumer.runAccount(ACCOUNT_ID);

      assert.equal(completed.state, 'reconciled');
      assert.deepEqual(
        calls.find(call => call.run === 2),
        {
          run: 2,
          currentPage: 2,
          period: initialPeriod,
          view: 'periods',
          changesAfter: undefined,
        }
      );
      assert.deepEqual(
        calls.filter(call => call.run === 2 && call.view === 'periods').map(call => call.currentPage),
        Array.from({ length: pageCount - 1 }, (_, index) => index + 2)
      );
      assert.deepEqual(exactReads, [work[0].revision.reporting_revision_id]);
      assert.equal([...persistence.revisionReads.values()][0].ledgerWalk, undefined);

      run = 3;
      await consumer.runAccount(ACCOUNT_ID);
      assert.deepEqual(
        calls.find(call => call.run === 3 && call.view === 'periods'),
        {
          run: 3,
          currentPage: 1,
          period: advancedPeriod,
          view: 'periods',
          changesAfter: undefined,
        }
      );
    } finally {
      await consumer.stop();
    }
  });

  test('restarts a resumed ledger walk when the seller rejects its snapshot cursor', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const calls = [];
    let run = 1;
    const client = {
      async getReportingStatus(params, { signal }) {
        const cursor = params.pagination?.cursor;
        calls.push({ run, cursor });
        if (run === 1 && cursor === 'snapshot-cursor') {
          return await new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        if (run === 1) {
          return {
            ...page({ checkpoint: 'checkpoint-a', total: 0, cursor: 'snapshot-cursor', hasMore: true }),
            ledger_snapshot_id: 'snapshot-a',
          };
        }
        if (cursor === 'snapshot-cursor') {
          return {
            status: 'failed',
            view: 'periods',
            failure_kind: 'operational',
            errors: [{ code: 'CURSOR_SNAPSHOT_MISMATCH', message: 'Snapshot changed.' }],
          };
        }
        return { ...page({ checkpoint: 'checkpoint-b' }), ledger_snapshot_id: 'snapshot-b' };
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [
        {
          ...account(client),
          reconciliation: { ...account(client).reconciliation, ledgerLimits: { maxLoadMs: 20 } },
        },
      ],
      persistence,
      ownerToken: 'buyer-worker-ledger-walk-snapshot-change',
      runOnStart: false,
    });

    await assert.rejects(consumer.runAccount(ACCOUNT_ID), error => error.code === 'LEDGER_LIMIT_EXCEEDED');
    run = 2;
    const completed = await consumer.runAccount(ACCOUNT_ID);

    assert.equal(completed.reconciliation.ledger.ledgerSnapshotId, 'snapshot-b');
    assert.deepEqual(calls.slice(-2), [
      { run: 2, cursor: 'snapshot-cursor' },
      { run: 2, cursor: undefined },
    ]);
    await consumer.stop();
  });

  function versionedSeller() {
    const calls = [];
    const state = { calls, upgraded: false, hang: false, walks: 0 };
    state.client = {
      async getReportingStatus(params, { signal } = {}) {
        const cursor = params.pagination?.cursor;
        calls.push(cursor);
        if (!cursor) {
          state.walks++;
          return {
            ...page({ checkpoint: 'checkpoint-a', total: 0, cursor: `cursor-${state.walks}`, hasMore: true }),
            ledger_snapshot_id: `snapshot-${state.walks}`,
          };
        }
        if (state.hang) {
          return await new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        if (!state.upgraded) {
          return {
            status: 'failed',
            view: 'periods',
            failure_kind: 'lookup_unavailable',
            errors: [{ code: 'NOT_FOUND', message: 'Reporting status resource is unavailable.' }],
          };
        }
        return { ...page({ checkpoint: 'checkpoint-a' }), ledger_snapshot_id: `snapshot-${state.walks}` };
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
    };
    return state;
  }

  test('drops a saved cursor that an instance cannot find and recovers once every instance can', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const seller = versionedSeller();
    const consumer = createReliableReportingConsumerV1({
      accounts: [
        {
          ...account(seller.client),
          reconciliation: { ...account(seller.client).reconciliation, ledgerLimits: { maxLoadMs: 100 } },
        },
      ],
      persistence,
      ownerToken: 'buyer-worker-ledger-walk-mixed-versions',
      runOnStart: false,
    });

    seller.hang = true;
    await assert.rejects(consumer.runAccount(ACCOUNT_ID), error => error.code === 'LEDGER_LIMIT_EXCEEDED');
    assert.deepEqual(seller.calls.splice(0), [undefined, 'cursor-1']);

    seller.hang = false;
    await assert.rejects(consumer.runAccount(ACCOUNT_ID), error => error.code === 'SNAPSHOT_CHANGED');
    assert.deepEqual(seller.calls.splice(0), ['cursor-1', undefined, 'cursor-2', undefined, 'cursor-3']);

    seller.upgraded = true;
    const completed = await consumer.runAccount(ACCOUNT_ID);
    assert.equal(completed.reconciliation.ledger.ledgerSnapshotId, 'snapshot-4');
    assert.deepEqual(seller.calls.splice(0), [undefined, 'cursor-4']);
    await consumer.stop();
  });

  test('does not restart a ledger walk whose first page is not found', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const calls = [];
    const client = {
      async getReportingStatus(params) {
        calls.push(params.pagination?.cursor);
        return {
          status: 'failed',
          view: 'periods',
          failure_kind: 'lookup_unavailable',
          errors: [{ code: 'NOT_FOUND', message: 'Reporting status resource is unavailable.' }],
        };
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [account(client)],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-ledger-walk-unknown-account',
      runOnStart: false,
    });

    await assert.rejects(consumer.runAccount(ACCOUNT_ID), error => error.code === 'STATUS_READ_FAILED');
    assert.deepEqual(calls, [undefined]);
    await consumer.stop();
  });

  test('finishes a scheduled ledger walk after three seller conflicts across deadlines and a roster refresh', async t => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const work = revisionWork(1, 300_000);
    const [{ obligation, revision, expected }] = work;
    obligation.delivery_config_version = expected.deliveryConfigVersion = 8;
    obligation.feed_purpose = expected.feedPurpose = 'pacing';
    obligation.schedule = { ...obligation.schedule, period_duration: 'PT5M', alignment: 'utc' };
    delete obligation.schedule.period_anchor;
    const response = exactRevisionResponse(revision);
    const posted = [];
    const nextAccount = deferred();
    const calls = [];
    const reads = [];
    const errors = [];
    let snapshot = 0;
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const client = {
      async getReportingStatus({ account, pagination }) {
        if (account.account_id !== ACCOUNT_ID) {
          nextAccount.resolve();
          return { ...page({ checkpoint: 'other' }), account_id: account.account_id };
        }
        const cursor = pagination.cursor;
        calls.push(cursor);
        const ledger = revisionLedgerPage(work);
        ledger.scope.feed_purposes = ['pacing'];
        ledger.scope.delivery_config_generations = [
          { delivery_config_id: obligation.delivery_config_id, delivery_config_version: 8, feed_purpose: 'pacing' },
        ];
        if (!cursor) {
          snapshot++;
          // The third cursor is rejected on resume. The fourth must be used
          // before waiting for the rest of the roster and the next poll.
          if (snapshot >= 3) now += 180_000;
          return {
            ...ledger,
            ledger_snapshot_id: `ledger-${snapshot}`,
            changes_checkpoint: `change-${snapshot}`,
            revisions: [],
            pagination: { total_count: 2, has_more: true, cursor: `page-${snapshot}` },
          };
        }
        if (snapshot <= 3) {
          return {
            status: 'failed',
            view: 'periods',
            failure_kind: 'operational',
            errors: [{ code: 'CURSOR_SNAPSHOT_MISMATCH', message: 'Snapshot changed.' }],
          };
        }
        return { ...ledger, ledger_snapshot_id: 'ledger-4', changes_checkpoint: 'change-4', periods: [] };
      },
      async getMediaBuyDelivery({ reporting_revision_id }) {
        reads.push(reporting_revision_id);
        return response;
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
      async syncReportingStatus({ statuses }) {
        posted.push(...statuses);
        return {
          status: 'completed',
          results: statuses.map(status => ({ result: 'recorded', reporting_status_id: status.reporting_status_id })),
        };
      },
    };
    const seller = account(client);
    const key = `${seller.consumerScope}|${ACCOUNT_ID}`;
    const revisionReadAfter = work[0].revision.reporting_revision_id;
    persistence.revisionReads.set(key, { revisionReadAfter });
    const saved = [];
    seller.reconciliation.expectedPeriods = work.map(item => item.expected);
    seller.reconciliation.ledgerLimits = { maxLoadMs: 180_000 };
    const other = account(client);
    other.accountId = 'other-account';
    other.reconciliation.request = { account: { account_id: other.accountId } };
    const consumer = createReliableReportingConsumerV1({
      accounts: [seller, other],
      maxConcurrentAccounts: 1,
      persistence,
      ownerToken: 'buyer-worker-continue-ledger',
      onError(error) {
        errors.push(error.code);
        const state = persistence.revisionReads.get(key);
        saved.push([state?.revisionReadAfter, state?.ledgerWalk?.cursor, persistence.cursors.has(key)]);
        consumer.replaceAccounts([{ ...seller, accountGenerationToken: 'refreshed' }, other]);
      },
    });
    consumer.start();
    await nextAccount.promise;
    await consumer.stop();

    assert.deepEqual(errors, ['LEDGER_LIMIT_EXCEEDED', 'LEDGER_LIMIT_EXCEEDED']);
    assert.deepEqual(saved, [
      [revisionReadAfter, 'page-3', false],
      [revisionReadAfter, 'page-4', false],
    ]);
    assert.deepEqual(calls, [undefined, 'page-1', undefined, 'page-2', undefined, 'page-3', undefined, 'page-4']);
    assert.deepEqual(reads, [revisionReadAfter]);
    assert.deepEqual(
      posted.map(status => status.consumer_status),
      ['received']
    );
    assert.deepEqual(persistence.cursors.get(key), {
      checkpoint: 'change-4',
      generation: 1,
    });
  });

  for (const { description, maxPages, expectedCursors } of [
    { description: 'after two continuations', maxPages: 10, expectedCursors: [undefined, 'page-1', 'page-2'] },
    { description: 'at a hard page limit', maxPages: 1, expectedCursors: [undefined] },
  ]) {
    test(`yields a scheduled ledger to the next account ${description}`, async t => {
      const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
      const persistence = memoryPersistence();
      const nextAccount = deferred();
      const cursors = [];
      const errors = [];
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      const seller = account({
        async getReportingStatus({ pagination }) {
          cursors.push(pagination.cursor);
          now += 180_000;
          return page({ checkpoint: 'slow', cursor: `page-${cursors.length}`, hasMore: true });
        },
      });
      seller.reconciliation.ledgerLimits = { maxLoadMs: 180_000, maxPages };
      const other = account({
        async getReportingStatus() {
          nextAccount.resolve();
          return { ...page({ checkpoint: 'other' }), account_id: 'other-account' };
        },
      });
      other.accountId = 'other-account';
      other.reconciliation.request = { account: { account_id: other.accountId } };
      const consumer = createReliableReportingConsumerV1({
        accounts: [seller, other],
        maxConcurrentAccounts: 1,
        persistence,
        ownerToken: 'buyer-worker-bound-continuations',
        onError(error) {
          errors.push(error.code);
        },
      });
      consumer.start();
      await nextAccount.promise;
      await consumer.stop();

      assert.deepEqual(cursors, expectedCursors);
      assert.deepEqual(
        errors,
        expectedCursors.map(() => 'LEDGER_LIMIT_EXCEEDED')
      );
      const key = `${seller.consumerScope}|${ACCOUNT_ID}`;
      assert.equal(persistence.revisionReads.get(key).ledgerWalk.cursor, `page-${expectedCursors.length}`);
      assert.equal(persistence.cursors.has(key), false);
    });
  }

  test('bounds durable writes while walking a large reporting ledger', async () => {
    const { loadReportingLedger } = require('../../dist/lib/reporting/index.js');
    const savedPageCounts = [];
    const pageCount = 130;
    const client = {
      async getReportingStatus(params) {
        const currentPage = params.pagination?.cursor ? Number(params.pagination.cursor.slice('page-'.length)) : 1;
        const hasMore = currentPage < pageCount;
        return page({
          checkpoint: 'bounded-write-checkpoint',
          total: 0,
          cursor: hasMore ? `page-${currentPage + 1}` : undefined,
          hasMore,
          snapshot: 'bounded-write-snapshot',
        });
      },
    };

    await loadReportingLedger(
      client,
      account(client).reconciliation.request,
      2,
      { maxPages: 200 },
      {
        async save(checkpoint) {
          savedPageCounts.push(checkpoint?.pageCount);
        },
      }
    );

    assert.deepEqual(savedPageCounts, [1, 64, 128, undefined]);
  });

  test('preserves deferred revision rotation when the account generation is replaced', async () => {
    const {
      ReportingRevisionReadDeferredError,
      createReliableReportingConsumerV1,
    } = require('../../dist/lib/reporting/index.js');
    const work = revisionWork().slice(0, 2);
    const persistence = memoryPersistence();
    const firstReadStarted = deferred();
    const releaseFirstRead = deferred();
    const reads = [];
    let run = 1;
    const client = {
      async getReportingStatus() {
        return revisionLedgerPage(work);
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
      async syncReportingStatus(params) {
        return {
          status: 'completed',
          results: params.statuses.map(status => ({
            result: 'recorded',
            reporting_status_id: status.reporting_status_id,
          })),
        };
      },
      async getMediaBuyDelivery({ reporting_revision_id }) {
        reads.push({ run, reportingRevisionId: reporting_revision_id });
        if (run === 1) {
          firstReadStarted.resolve();
          await releaseFirstRead.promise;
        }
        if (reporting_revision_id === work[0].revision.reporting_revision_id) {
          throw new ReportingRevisionReadDeferredError();
        }
        return exactRevisionResponse(work[1].revision);
      },
    };
    const original = {
      ...account(client),
      accountGenerationToken: 'generation-1',
      reconciliation: {
        ...account(client).reconciliation,
        expectedPeriods: work.map(item => item.expected),
      },
    };
    await persistence.revisionReadStateStore.put(
      { consumerScope: AUTHENTICATION.consumerScope, accountId: ACCOUNT_ID },
      { retryRevisionId: work[0].revision.reporting_revision_id }
    );
    const consumer = createReliableReportingConsumerV1({
      accounts: [original],
      persistence,
      ownerToken: 'buyer-worker-generation-replacement-rotation',
      runOnStart: false,
    });

    try {
      const firstRun = consumer.runAccount(ACCOUNT_ID);
      await firstReadStarted.promise;
      consumer.replaceAccounts([{ ...original, accountGenerationToken: 'generation-2' }]);
      assert.equal(consumer.runAccount(ACCOUNT_ID), firstRun, 'replacement work joins the active account run');
      releaseFirstRead.resolve();
      await firstRun;

      assert.deepEqual([...persistence.revisionReads.values()], [{}]);
      assert.deepEqual(
        [...persistence.cursors.values()],
        [{ checkpoint: 'runtime-revision-checkpoint', generation: 1 }]
      );

      run = 2;
      await consumer.runAccount(ACCOUNT_ID);
      assert.deepEqual(
        reads.map(read => read.reportingRevisionId),
        [
          work[0].revision.reporting_revision_id,
          work[0].revision.reporting_revision_id,
          work[1].revision.reporting_revision_id,
        ],
        'the retry takes no turn, so the next generation starts from the saved position and still moves on'
      );
    } finally {
      releaseFirstRead.resolve();
      await consumer.stop();
    }
  });

  function feed(version, count, duration, periodMs, purpose = 'analytics', start) {
    return revisionWork(count, periodMs, start).map(({ obligation, revision, expected }, index) => {
      obligation.delivery_config_version = expected.deliveryConfigVersion = version;
      obligation.feed_purpose = expected.feedPurpose = purpose;
      obligation.schedule.period_duration = duration;
      obligation.schedule.alignment = 'utc';
      delete obligation.schedule.period_anchor;
      const definition = 'runtime-delivery-v' + version;
      obligation.report_definition_id = revision.report_definition_id = expected.reportDefinitionId = definition;
      obligation.reporting_obligation_id += '-' + version;
      revision.reporting_revision_id = 'revision-' + version + '-' + index;
      return { obligation, revision, expected };
    });
  }

  function savedPosition({ revisionReadAfter, revisionReadNewest, revisionReadRotation }) {
    return { revisionReadAfter, revisionReadNewest, revisionReadRotation };
  }

  function readPosition({ revision }) {
    return { periodEnd: revision.period.end, reportingRevisionId: revision.reporting_revision_id };
  }

  function scheduledReads(t, feeds, now, refused = new Set(), refusal = () => new Error('Report cannot be read')) {
    const { reconcileReporting } = require('../../dist/lib/reporting/reconciliation.js');
    const work = feeds.flat();
    const ledger = revisionLedgerPage(work);
    ledger.ledger_as_of = now.toISOString();
    ledger.scope.feed_purposes.push('pacing');
    ledger.scope.delivery_config_generations = feeds.map(([{ obligation }]) => ({
      delivery_config_id: obligation.delivery_config_id,
      delivery_config_version: obligation.delivery_config_version,
      feed_purpose: obligation.feed_purpose,
    }));
    const responses = new Map(
      work.map(({ revision }) => [revision.reporting_revision_id, exactRevisionResponse(revision)])
    );
    const reads = [];
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    const client = {
      getReportingStatus: async () => ledger,
      getMediaBuyDelivery: async ({ reporting_revision_id }) => {
        reads.push(reporting_revision_id);
        clock += 100;
        if (refused.has(reporting_revision_id)) throw refusal(reporting_revision_id);
        return responses.get(reporting_revision_id);
      },
      syncReportingReceipts: async () => ({ status: 'completed', results: [] }),
      syncReportingStatus: async ({ statuses }) => {
        ledger.consumer_statuses.push(...statuses);
        return {
          status: 'completed',
          results: statuses.map(status => ({
            result: 'recorded',
            consumer_status: { ...status, recorded_at: now.toISOString() },
          })),
        };
      },
    };
    const reconcile = (items, revisionReadAfter, maxLoadMs, options = {}) =>
      reconcileReporting({
        ...account(client).reconciliation,
        expectedPeriods: items.map(item => item.expected),
        now,
        ledgerLimits: { maxLoadMs },
        revisionReadAfter,
        ...options,
      });

    return { reads, reconcile, ledger, responses, client };
  }

  test('shares a bounded pass between overdue pacing reports and an older hourly backlog', async t => {
    const hourly = feed(5, 6, 'PT1H', 3_600_000);
    const pacing = feed(8, 3, 'PT5M', 300_000, 'pacing', Date.parse('2026-09-01T12:00:00Z'));
    const { reads, reconcile, ledger } = scheduledReads(t, [hourly, pacing], new Date('2026-09-02T12:00:00Z'));
    const work = [...hourly, ...pacing];
    const first = await reconcile(work, undefined, 600);
    assert.deepEqual(reads, [
      'revision-5-0',
      'revision-8-2',
      'revision-8-0',
      'revision-8-1',
      'revision-5-1',
      'revision-5-5',
    ]);
    assert.equal(first.consumerStatuses.filter(plan => plan.suppressed === 'local_budget_exhausted').length, 3);
    assert.equal(first.postedConsumerStatuses.length, 6);
    await reconcile(work, undefined, 600, savedPosition(first));
    assert.equal(ledger.consumer_statuses.length, work.length);
    assert.deepEqual(
      new Set(ledger.consumer_statuses.map(s => s.reporting_revision_id)),
      new Set(work.map(item => item.revision.reporting_revision_id))
    );
  });

  test('resumes overdue pacing reads when only a single read fits and keeps integrity rechecks', async t => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const pacing = feed(8, 3, 'PT5M', 300_000, 'pacing');
    const now = new Date('2026-09-02T12:00:00Z');
    const { reads, client, ledger } = scheduledReads(t, [pacing], now);
    const consumer = createReliableReportingConsumerV1({
      accounts: [
        {
          ...account(client),
          reconciliation: {
            ...account(client).reconciliation,
            expectedPeriods: pacing.map(item => item.expected),
            now,
            ledgerLimits: { maxLoadMs: 100 },
          },
        },
      ],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-pacing',
      runOnStart: false,
    });
    t.after(() => consumer.stop());
    const first = await consumer.runAccount(ACCOUNT_ID, 'poll');
    assert.deepEqual(
      first.reconciliation.consumerStatuses.slice(1).map(plan => plan.suppressed),
      ['local_budget_exhausted', 'local_budget_exhausted']
    );
    for (let pass = 0; pass < 3; pass++) await consumer.runAccount(ACCOUNT_ID, 'poll');
    assert.deepEqual(reads, ['revision-8-0', 'revision-8-2', 'revision-8-1', 'revision-8-2']);
    assert.deepEqual(
      ledger.consumer_statuses.map(s => [s.reporting_revision_id, s.consumer_status]),
      [
        ['revision-8-0', 'received'],
        ['revision-8-2', 'received'],
        ['revision-8-1', 'received'],
      ]
    );
  });

  const REVISION_READ_KEY = { consumerScope: AUTHENTICATION.consumerScope, accountId: ACCOUNT_ID };

  function persistenceSavingNewestPosition(savesNewestPosition) {
    const persistence = memoryPersistence();
    const store = persistence.revisionReadStateStore;
    const put = store.put;
    store.put = (key, { revisionReadNewest, revisionReadRotation, ...state }) =>
      put(key, savesNewestPosition() ? { ...state, revisionReadNewest, revisionReadRotation } : state);
    return persistence;
  }

  async function passesOverArrivingReports(
    t,
    {
      backlog,
      arrivalsPerPass,
      readsPerPass,
      passes,
      backingOff = [],
      unreadable = [],
      received = [],
      restartEveryPass = false,
      persistence = memoryPersistence(),
      beforePass = () => {},
    }
  ) {
    const {
      ReportingRevisionReadDeferredError,
      createReliableReportingConsumerV1,
    } = require('../../dist/lib/reporting/index.js');
    const work = feed(8, backlog + arrivalsPerPass * passes, 'PT5M', 300_000, 'pacing');
    const now = new Date('2026-09-02T12:00:00Z');
    const deferred = new Set(backingOff.map(index => work[index].revision.reporting_revision_id));
    const { reads, client, ledger, reconcile } = scheduledReads(
      t,
      [work],
      now,
      new Set([...deferred, ...unreadable.map(index => work[index].revision.reporting_revision_id)]),
      id => (deferred.has(id) ? new ReportingRevisionReadDeferredError() : new Error('Report cannot be read'))
    );
    const seller = account(client);
    seller.reconciliation.now = now;
    seller.reconciliation.ledgerLimits = { maxLoadMs: readsPerPass * 100 };
    const arrive = count => {
      const arrived = work.slice(0, count);
      ledger.periods = arrived.map(item => item.obligation);
      ledger.revisions = arrived.map(item => item.revision);
      ledger.pagination.total_count = count * 2;
      seller.reconciliation.expectedPeriods = arrived.map(item => item.expected);
    };
    const start = () => {
      const consumer = createReliableReportingConsumerV1({
        accounts: [seller],
        persistence,
        ownerToken: 'buyer-worker-arrivals',
        runOnStart: false,
      });
      t.after(() => consumer.stop());
      return consumer;
    };
    const seeded = [...unreadable, ...received].map(index => work[index]);
    if (seeded.length) {
      arrive(backlog);
      await reconcile(seeded, undefined, seeded.length * 100 + 100);
    }
    let consumer = start();
    const ids = work.map(item => item.revision.reporting_revision_id);
    const readsByPass = [];
    for (let pass = 0; pass < passes; pass++) {
      arrive(backlog + arrivalsPerPass * (pass + 1));
      beforePass(pass);
      reads.length = 0;
      if (restartEveryPass && pass > 0) {
        await consumer.stop();
        consumer = start();
      }
      await consumer.runAccount(ACCOUNT_ID, 'manual');
      readsByPass.push(reads.map(id => ids.indexOf(id)));
    }
    return readsByPass;
  }

  test('reads fresh reports in the next pass while the older backlog keeps shrinking', async t => {
    const backlog = 30;
    const arrivalsPerPass = 2;
    const readsByPass = await passesOverArrivingReports(t, {
      backlog,
      arrivalsPerPass,
      readsPerPass: 6,
      passes: 12,
    });
    const passesWaited = [];
    for (let index = backlog; index < backlog + arrivalsPerPass * 12; index++) {
      const arrivedIn = Math.floor((index - backlog) / arrivalsPerPass);
      const readIn = readsByPass.findIndex(reads => reads.includes(index));
      passesWaited.push(readIn < 0 ? 'unread' : readIn - arrivedIn + 1);
    }
    assert.deepEqual(passesWaited, Array(passesWaited.length).fill(1));

    const read = new Set();
    let outstanding = backlog;
    for (const reads of readsByPass) {
      for (const index of reads) read.add(index);
      const left = Array.from({ length: backlog }, (_, index) => index).filter(index => !read.has(index)).length;
      assert.ok(left < outstanding || outstanding === 0, `backlog stayed at ${outstanding}`);
      outstanding = left;
    }
    assert.equal(outstanding, 0);
  });

  test('advances the oldest and the newest reports when each pass has time for one read', async t => {
    const backlog = 6;
    const readsByPass = await passesOverArrivingReports(t, {
      backlog,
      arrivalsPerPass: 1,
      readsPerPass: 1,
      passes: 10,
    });
    assert.deepEqual(readsByPass.flat(), [0, 7, 1, 9, 2, 11, 3, 13, 13, 15]);
  });

  test('keeps reading new arrivals and the backlog while reports at both ends are backing off', async t => {
    const backlog = 6;
    const readsByPass = await passesOverArrivingReports(t, {
      backlog,
      arrivalsPerPass: 1,
      readsPerPass: 2,
      passes: 12,
      backingOff: [0, backlog],
    });
    assert.deepEqual(readsByPass[0], [0, backlog]);
    for (let pass = 1; pass < readsByPass.length; pass++) {
      assert.ok(readsByPass[pass].includes(backlog + pass), `arrival of pass ${pass + 1} was not read in it`);
    }
    const reads = readsByPass.flat();
    for (let index = 1; index < backlog; index++) assert.ok(reads.includes(index), `report ${index} was not read`);
    assert.ok(reads.filter(index => index === 0).length > 1, 'the oldest side retries the report backing off');
    assert.ok(readsByPass.every(passReads => new Set(passReads).size === passReads.length));
  });

  test('moves below a newest report that is backing off when nothing newer has arrived', async t => {
    const readsByPass = await passesOverArrivingReports(t, {
      backlog: 5,
      arrivalsPerPass: 0,
      readsPerPass: 1,
      passes: 5,
      backingOff: [4],
    });
    assert.deepEqual(readsByPass.flat(), [0, 4, 1, 3, 2]);
  });

  test('reads nothing and saves no position when no report is listed', async t => {
    const { reads, reconcile, ledger } = scheduledReads(
      t,
      [feed(8, 1, 'PT5M', 300_000, 'pacing')],
      new Date('2026-09-02T12:00:00Z')
    );
    ledger.periods = [];
    ledger.revisions = [];
    ledger.pagination.total_count = 0;
    const result = await reconcile([], undefined, 1000);
    assert.deepEqual(reads, []);
    assert.deepEqual(savedPosition(result), {
      revisionReadAfter: undefined,
      revisionReadNewest: undefined,
      revisionReadRotation: undefined,
    });
  });

  for (const count of [1, 4, 5]) {
    test(`reads each of ${count} outstanding reports once, from both ends`, async t => {
      const work = feed(8, count, 'PT5M', 300_000, 'pacing');
      const { reads, reconcile, ledger } = scheduledReads(t, [work], new Date('2026-09-02T12:00:00Z'));
      const ids = work.map(item => item.revision.reporting_revision_id);
      await reconcile(work, undefined, 1000);
      assert.deepEqual(reads, fromBothEnds(ids));

      reads.length = 0;
      ledger.consumer_statuses.splice(0);
      let position = {};
      for (let pass = 0; pass < count; pass++) {
        position = savedPosition(await reconcile(work, undefined, 100, position));
      }
      assert.deepEqual(reads, fromBothEnds(ids));
    });
  }

  test('resumes the oldest side from state that holds only the oldest position', async t => {
    const persistence = memoryPersistence();
    await persistence.revisionReadStateStore.put(REVISION_READ_KEY, { revisionReadAfter: 'revision-8-1' });
    const readsByPass = await passesOverArrivingReports(t, {
      backlog: 6,
      arrivalsPerPass: 0,
      readsPerPass: 2,
      passes: 1,
      persistence,
    });
    assert.deepEqual(readsByPass, [[2, 5]]);
    assert.deepEqual(await persistence.revisionReadStateStore.get(REVISION_READ_KEY), {
      revisionReadAfter: 'revision-8-2',
      revisionReadNewest: 'revision-8-5',
      revisionReadRotation: { phase: 2 },
    });
  });

  test('advances the oldest side when the store never saves the newest position', async t => {
    const readsByPass = await passesOverArrivingReports(t, {
      backlog: 6,
      arrivalsPerPass: 1,
      readsPerPass: 1,
      passes: 6,
      persistence: persistenceSavingNewestPosition(() => false),
    });
    assert.deepEqual(readsByPass.flat(), [0, 1, 2, 3, 4, 5]);
  });

  test('advances both sides while every other pass drops the newest position', async t => {
    let saves = true;
    const readsByPass = await passesOverArrivingReports(t, {
      backlog: 8,
      arrivalsPerPass: 1,
      readsPerPass: 1,
      passes: 8,
      persistence: persistenceSavingNewestPosition(() => saves),
      beforePass: pass => {
        saves = pass % 2 === 1;
      },
    });
    assert.deepEqual(readsByPass.flat(), [0, 1, 10, 2, 12, 3, 14, 4]);
  });

  test('replays a pass that crashed part way, with the same turns', async t => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const work = feed(8, 9, 'PT5M', 300_000, 'pacing');
    const now = new Date('2026-09-02T12:00:00Z');
    const { reads, client, ledger } = scheduledReads(t, [work], now);
    const seller = account(client);
    seller.reconciliation.now = now;
    seller.reconciliation.expectedPeriods = work.map(item => item.expected);
    seller.reconciliation.ledgerLimits = { maxLoadMs: 300 };
    const deliver = client.getMediaBuyDelivery;
    let persistence = memoryPersistence();
    let survived;
    client.getMediaBuyDelivery = async params => {
      if (reads.length === 4) {
        survived = {
          state: await persistence.revisionReadStateStore.get(REVISION_READ_KEY),
          statuses: ledger.consumer_statuses.length,
        };
      }
      return deliver(params);
    };
    const start = () => {
      const consumer = createReliableReportingConsumerV1({
        accounts: [seller],
        persistence,
        ownerToken: 'buyer-worker-crash',
        runOnStart: false,
      });
      t.after(() => consumer.stop());
      return consumer;
    };

    const crashing = start();
    await crashing.runAccount(ACCOUNT_ID, 'manual');
    const savedBefore = await persistence.revisionReadStateStore.get(REVISION_READ_KEY);
    await crashing.runAccount(ACCOUNT_ID, 'manual');
    const lost = reads.slice(3);
    assert.deepEqual(survived, { state: savedBefore, statuses: 3 });

    ledger.consumer_statuses.splice(survived.statuses);
    persistence = memoryPersistence();
    await persistence.revisionReadStateStore.put(REVISION_READ_KEY, survived.state);
    const restarted = start();
    reads.length = 0;
    await restarted.runAccount(ACCOUNT_ID, 'manual');
    assert.deepEqual(reads, lost);
    await restarted.runAccount(ACCOUNT_ID, 'manual');
    await restarted.runAccount(ACCOUNT_ID, 'manual');
    assert.equal(ledger.consumer_statuses.length, work.length);
    assert.equal(new Set(ledger.consumer_statuses.map(status => status.reporting_revision_id)).size, work.length);
  });

  for (const [readsPerPass, passes, turnEvery, restartEveryPass] of [
    [1, 48, 12, false],
    [1, 48, 12, true],
    [6, 6, 2, false],
  ]) {
    const restarts = restartEveryPass ? ', restarting before each pass' : '';
    test(`gives each kind of read a turn every ${turnEvery} passes at ${readsPerPass} reads a pass${restarts}`, async t => {
      const backlog = 40;
      const unreadable = [0, 1, 2];
      const received = [3, 4, 5];
      const readsByPass = await passesOverArrivingReports(t, {
        backlog,
        arrivalsPerPass: 1,
        readsPerPass,
        passes,
        unreadable,
        received,
        restartEveryPass,
      });
      const consumed = new Set(received);
      const kindsByPass = readsByPass.map(reads =>
        reads.map(index => {
          if (unreadable.includes(index)) return 'unreadable';
          if (consumed.has(index)) return 'integrity';
          consumed.add(index);
          return index < backlog ? 'backlog' : 'arrival';
        })
      );
      for (let from = 0; from + turnEvery <= passes; from++) {
        assert.deepEqual(
          [...new Set(kindsByPass.slice(from, from + turnEvery).flat())].sort(),
          ['arrival', 'backlog', 'integrity', 'unreadable'],
          `passes ${from + 1} to ${from + turnEvery}`
        );
      }
      const retried = readsByPass.flat().filter(index => unreadable.includes(index));
      assert.deepEqual(new Set(retried.slice(0, 3)), new Set(unreadable));
      assert.ok(readsByPass.every(passReads => new Set(passReads).size === passReads.length));
    });
  }

  for (const [readsPerPass, passes] of [
    [1, 36],
    [6, 2],
  ]) {
    test(`reads overdue reports within ${passes} passes at ${readsPerPass} reads a pass while a daily report and a newer one are backing off`, async t => {
      const {
        ReportingRevisionReadDeferredError,
        createReliableReportingConsumerV1,
      } = require('../../dist/lib/reporting/index.js');
      const hourly = feed(5, 3, 'PT1H', 3_600_000);
      const daily = feed(1, 1, 'P1D');
      const pacing = feed(8, 1, 'PT5M', 300_000, 'pacing', Date.parse('2026-09-02T00:00:00Z'));
      const work = [...hourly, ...daily, ...pacing];
      const now = new Date('2026-09-02T12:00:00Z');
      const stuck = [daily[0], pacing[0]].map(item => item.revision.reporting_revision_id);
      const { reads, client } = scheduledReads(
        t,
        [hourly, daily, pacing],
        now,
        new Set(stuck),
        () => new ReportingRevisionReadDeferredError()
      );
      const seller = account(client);
      seller.reconciliation.now = now;
      seller.reconciliation.expectedPeriods = work.map(item => item.expected);
      seller.reconciliation.ledgerLimits = { maxLoadMs: readsPerPass * 100 };
      const consumer = createReliableReportingConsumerV1({
        accounts: [seller],
        persistence: memoryPersistence(),
        ownerToken: 'buyer-worker-stuck-daily',
        runOnStart: false,
      });
      t.after(() => consumer.stop());
      for (let pass = 0; pass < passes; pass++) await consumer.runAccount(ACCOUNT_ID, 'manual');
      const healthy = hourly.map(item => item.revision.reporting_revision_id);
      assert.deepEqual([...new Set(reads.filter(id => healthy.includes(id)))].sort(), healthy);
    });
  }

  for (const restartEveryPass of [false, true]) {
    const restarts = restartEveryPass ? ', restarting before each pass' : '';
    test(`reads a replaced pacing report within 12 passes while two newer never-posted ones keep deferring${restarts}`, async t => {
      const {
        ReportingRevisionReadDeferredError,
        createReliableReportingConsumerV1,
      } = require('../../dist/lib/reporting/index.js');
      const pacing = feed(8, 3, 'PT5M', 300_000, 'pacing');
      const [replaced, ...neverPosted] = pacing;
      const now = new Date('2026-09-02T12:00:00Z');
      const { reads, reconcile, responses, client } = scheduledReads(
        t,
        [pacing],
        now,
        new Set(neverPosted.map(item => item.revision.reporting_revision_id)),
        () => new ReportingRevisionReadDeferredError()
      );
      await reconcile([replaced], undefined, 100);
      replaced.revision.reporting_revision_id = 'replacement-8-0';
      responses.set('replacement-8-0', exactRevisionResponse(replaced.revision));
      reads.length = 0;

      const seller = account(client);
      seller.reconciliation.now = now;
      seller.reconciliation.expectedPeriods = pacing.map(item => item.expected);
      seller.reconciliation.ledgerLimits = { maxLoadMs: 100 };
      const persistence = memoryPersistence();
      const startConsumer = () =>
        createReliableReportingConsumerV1({
          accounts: [seller],
          persistence,
          ownerToken: 'buyer-worker-replaced-pacing',
          runOnStart: false,
        });
      let consumer = startConsumer();
      t.after(() => consumer.stop());
      for (let pass = 0; pass < 12; pass++) {
        if (restartEveryPass && pass) {
          await consumer.stop();
          consumer = startConsumer();
        }
        await consumer.runAccount(ACCOUNT_ID, 'manual');
      }
      assert.equal(reads.length, 12);
      assert.ok(reads.includes('replacement-8-0'), `read ${reads.join(', ')}`);
    });
  }

  test('keeps the next turn when an empty revision commit uses the rest of the read budget', async t => {
    const { consumer, client, ids, ledger, responses, persistence } = emptyCommitHost(6);
    t.after(() => consumer.stop());
    const newest = ledger.revisions[5];
    newest.row_count = 1;
    responses.set(ids[5], exactRevisionResponse(newest, [{ impressions: 1 }]));
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    const reads = [];
    const read = client.getMediaBuyDelivery;
    client.getMediaBuyDelivery = async (...args) => {
      reads.push(args[0].reporting_revision_id);
      clock += 100;
      return read(...args);
    };
    const commit = client.commitEmptyRevisions;
    let commitCost = 170_000;
    client.commitEmptyRevisions = async entries => {
      clock += commitCost;
      commitCost = 0;
      return commit(entries);
    };

    await consumer.runAccount(ACCOUNT_ID);
    assert.deepEqual(reads, [ids[0]]);
    assert.deepEqual(await persistence.revisionReadStateStore.get(REVISION_READ_KEY), {
      revisionReadAfter: ids[0],
      revisionReadRotation: { phase: 1 },
    });
    reads.length = 0;
    await consumer.runAccount(ACCOUNT_ID);
    assert.equal(reads[0], ids[5]);
  });

  test('leaves the turn and both ends alone while it retries an interrupted read', async t => {
    const work = feed(8, 6, 'PT5M', 300_000, 'pacing');
    const { reads, reconcile } = scheduledReads(t, [work], new Date('2026-09-02T12:00:00Z'));
    const saved = {
      revisionReadNewest: 'revision-8-5',
      revisionReadRotation: { phase: 7, unreadableAfter: readPosition(work[4]) },
    };
    const result = await reconcile(work, 'revision-8-1', 1000, {
      ...saved,
      revisionReadPriority: 'revision-8-3',
      revisionReadPriorityOnly: true,
    });
    assert.deepEqual(reads, ['revision-8-3']);
    assert.deepEqual(savedPosition(result), { ...saved, revisionReadAfter: 'revision-8-1' });
  });

  test('retries older unreadable reports after the saved one has been consumed, before newer failures', async t => {
    const work = feed(8, 5, 'PT5M', 300_000, 'pacing');
    const failing = new Set(['revision-8-0', 'revision-8-1', 'revision-8-3']);
    const { reads, reconcile } = scheduledReads(t, [work], new Date('2026-09-02T12:00:00Z'), failing);
    await reconcile(work, undefined, 1000);
    reads.length = 0;
    const retried = await reconcile(work, undefined, 100, {
      revisionReadRotation: { phase: 4, unreadableAfter: readPosition(work[2]) },
    });
    assert.deepEqual(reads, ['revision-8-1']);
    assert.deepEqual(retried.revisionReadRotation, { phase: 5, unreadableAfter: readPosition(work[1]) });
  });

  test('skips a report that left the ledger and continues the integrity rotation after it', async t => {
    const work = feed(8, 6, 'PT5M', 300_000, 'pacing');
    const { reads, reconcile, ledger } = scheduledReads(t, [work], new Date('2026-09-02T12:00:00Z'));
    await reconcile(work, undefined, 1000);
    const gone = work[3];
    ledger.periods = ledger.periods.filter(item => item !== gone.obligation);
    ledger.revisions = ledger.revisions.filter(item => item !== gone.revision);
    ledger.consumer_statuses = ledger.consumer_statuses.filter(
      status => status.reporting_revision_id !== gone.revision.reporting_revision_id
    );
    ledger.pagination.total_count = ledger.periods.length + ledger.revisions.length + ledger.consumer_statuses.length;
    reads.length = 0;
    const result = await reconcile(
      work.filter(item => item !== gone),
      undefined,
      100,
      { revisionReadRotation: { phase: 10, integrityAfter: readPosition(gone) } }
    );
    assert.deepEqual(reads, ['revision-8-2']);
    assert.deepEqual(result.revisionReadRotation, { phase: 11, integrityAfter: readPosition(work[2]) });
  });

  test('drains the overdue backlog after a recheck moves the saved position past it', async t => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const work = feed(8, 72, 'PT1M', 60_000);
    const backlog = work.slice(0, 6);
    const alreadyRead = work.slice(6, 12);
    const notYetDue = work.slice(60);
    const now = new Date('2026-09-01T03:00:30Z');
    const { reads, client, reconcile } = scheduledReads(t, [work], now);
    await reconcile(alreadyRead, undefined, 1000);
    const persistence = memoryPersistence();
    await persistence.revisionReadStateStore.put(REVISION_READ_KEY, {
      revisionReadAfter: alreadyRead[0].revision.reporting_revision_id,
    });
    const seller = account(client);
    seller.reconciliation.now = now;
    seller.reconciliation.expectedPeriods = [...backlog, ...alreadyRead, ...notYetDue].map(item => item.expected);
    seller.reconciliation.ledgerLimits = { maxLoadMs: 400 };
    const consumer = createReliableReportingConsumerV1({
      accounts: [seller],
      persistence,
      ownerToken: 'buyer-worker-overdue-first',
      runOnStart: false,
    });
    t.after(() => consumer.stop());

    reads.length = 0;
    for (let pass = 0; pass < 4; pass++) await consumer.runAccount(ACCOUNT_ID, 'manual');
    const backlogIds = backlog.map(item => item.revision.reporting_revision_id);
    assert.deepEqual(
      reads.filter(id => backlogIds.includes(id)),
      backlogIds
    );
  });

  test('a cursor in hourly rechecks reads both daily revisions, pacing and the newest hour before any recheck', async t => {
    const hourly = feed(5, 8, 'PT1H', 3_600_000);
    const creative = feed(1, 1, 'P1D');
    const packages = feed(7, 1, 'P1D');
    const pacing = feed(8, 1, 'PT5M', 300_000, 'pacing');
    const work = [...hourly, ...pacing, ...creative, ...packages];
    const { reads, reconcile, ledger } = scheduledReads(
      t,
      [hourly, creative, packages, pacing],
      new Date('2026-09-02T01:30:00Z')
    );
    await reconcile(hourly.slice(0, 6), undefined, 1000);
    assert.equal(ledger.consumer_statuses.length, 6);
    reads.length = 0;
    const first = await reconcile(work, 'revision-5-1', 400);
    assert.deepEqual(reads, ['revision-1-0', 'revision-7-0', 'revision-8-0', 'revision-5-7']);
    assert.equal(first.postedConsumerStatuses.length, 4);
    await reconcile(work, undefined, 400, savedPosition(first));
    assert.deepEqual(reads.slice(4), ['revision-5-6', 'revision-7-0', 'revision-1-0', 'revision-5-7']);
  });

  test('reads an overdue never-posted pacing interval before rotated replacements exhaust the budget', async t => {
    const pacing = feed(8, 8, 'PT5M', 300_000, 'pacing');
    const { reads, reconcile, ledger, responses } = scheduledReads(t, [pacing], new Date('2026-09-05T00:00:00Z'));
    const neverPosted = pacing[2];
    const recheck = pacing[6];
    await reconcile(
      pacing.filter(item => item !== neverPosted),
      undefined,
      800
    );
    assert.equal(ledger.consumer_statuses.length, 7);

    reads.length = 0;
    for (const [index, item] of pacing.entries()) {
      if (item === neverPosted || item === recheck) continue;
      item.revision.reporting_revision_id = `replacement-8-${index}`;
      responses.set(item.revision.reporting_revision_id, exactRevisionResponse(item.revision));
    }

    const cursor = pacing[3].revision.reporting_revision_id;
    const result = await reconcile(pacing, cursor, 400);

    assert.deepEqual(reads, [
      neverPosted.revision.reporting_revision_id,
      'replacement-8-7',
      'replacement-8-4',
      'replacement-8-5',
    ]);
    assert.equal(result.postedConsumerStatuses.length, 4);
    assert.ok(
      ledger.consumer_statuses.some(
        status => status.reporting_revision_id === neverPosted.revision.reporting_revision_id
      )
    );
  });

  test('an advancing V8 cursor gives both new daily revisions priority over four unreadable days', async t => {
    const start = Date.parse('2026-11-19T00:00:00Z');
    const days = feed(1, 26, 'P1D', 86_400_000, 'analytics', start);
    const refused = days.slice(0, 4);
    const creative = days[25];
    const packages = feed(7, 1, 'P1D', 86_400_000, 'analytics', Date.parse(creative.expected.periodStart));
    const pacing = feed(8, 3, 'PT5M', 300_000, 'pacing', Date.parse('2026-12-15T00:00:00Z'));
    const { reads, reconcile, ledger, responses } = scheduledReads(
      t,
      [[...refused, creative], packages, pacing],
      new Date('2026-12-16T00:00:00Z'),
      new Set(refused.map(item => item.revision.reporting_revision_id))
    );
    await reconcile(refused, undefined, 400);
    assert.deepEqual(
      ledger.consumer_statuses.map(status => status.consumer_status),
      Array(4).fill('unreadable')
    );

    // Each pass has time for the newest pacing slot and two daily reads.
    const work = [...refused, creative, ...packages, ...pacing];
    for (const cursor of ['revision-8-0', 'revision-8-1']) {
      reads.length = 0;
      const result = await reconcile(work, cursor, 300);
      assert.deepEqual(reads, ['revision-1-25', 'revision-8-2', 'revision-7-0']);
      assert.equal(result.postedConsumerStatuses.length, 3);
      assert.deepEqual(
        ledger.consumer_statuses.slice(4).map(status => status.consumer_status),
        Array(3).fill('received')
      );
      // Replay the same refusal evidence with the cursor one pacing slot later.
      ledger.consumer_statuses.splice(4);
    }
    reads.length = 0;
    await reconcile(work, 'revision-8-1', 400);
    assert.deepEqual(reads, ['revision-1-25', 'revision-8-2', 'revision-7-0', 'revision-8-1']);

    // A different revision for a refused period is a first read again.
    const replacement = refused[1].revision;
    replacement.reporting_revision_id = 'replacement';
    responses.set('replacement', exactRevisionResponse(replacement));
    reads.length = 0;
    await reconcile(work, 'revision-8-1', 200);
    assert.deepEqual(reads, ['replacement', 'revision-8-0']);
    assert.equal(ledger.consumer_statuses.at(-1).consumer_status, 'received');
  });

  function dailyReadsWithPending(t) {
    const creative = feed(1, 3, 'P1D');
    const packages = feed(7, 3, 'P1D');
    const pacing = feed(8, 2, 'PT5M', 300_000, 'pacing', Date.parse('2026-09-04T00:00:00Z'));
    const scheduled = scheduledReads(t, [creative, packages, pacing], new Date('2026-09-05T00:00:00Z'));
    const pending = new Map();
    const lookups = [];
    const options = {
      pendingConsumerStatusScope: AUTHENTICATION.consumerScope,
      pendingConsumerStatusStore: {
        async get(key) {
          lookups.push({ key, reads: scheduled.reads.length });
          return pending.get(JSON.stringify(key));
        },
        async put(key, value) {
          pending.set(JSON.stringify(key), value);
        },
        async clear(key) {
          pending.delete(JSON.stringify(key));
        },
      },
    };
    const days = creative.map((item, index) => [item, packages[index]]);
    return { ...scheduled, days, work: [...days.flat(), ...pacing], options, lookups, pending };
  }

  test('fresh daily reads precede pending retries after sync times out and pending days still rotate', async t => {
    const { client, reconcile, work, days, options, reads, lookups, pending } = dailyReadsWithPending(t);
    t.mock.method(
      client,
      'syncReportingStatus',
      async () => {
        throw new Error('sync timed out');
      },
      { times: 2 }
    );
    await reconcile(days[0], undefined, 200, options);
    assert.equal(pending.size, 2);

    reads.length = lookups.length = 0;
    const lost = await reconcile(work, 'revision-8-0', 300, options);
    assert.deepEqual(reads, ['revision-1-2', 'revision-8-1', 'revision-7-2']);
    assert.equal(lost.failedConsumerStatuses.length, 3);
    assert.deepEqual(
      lookups.map(call => call.reads),
      [0, 0, 0, 0, 3, 3, 3]
    );
    assert.equal(new Set(lookups.slice(0, 4).map(call => JSON.stringify(call.key))).size, 4);
    assert.ok(
      lookups.every(({ key }) => key.consumerScope === AUTHENTICATION.consumerScope && key.accountId === ACCOUNT_ID)
    );

    // The latest pair now has pending evidence too. Give the unread middle day its turn.
    reads.length = 0;
    await reconcile(work, 'revision-7-0', 300, options);
    assert.deepEqual(reads, ['revision-1-1', 'revision-8-1', 'revision-7-1']);
    reads.length = 0;
    await reconcile(work, 'revision-8-0', 300, options);
    assert.deepEqual(reads, ['revision-1-0', 'revision-8-0', 'revision-7-0']);
    reads.length = 0;
    await reconcile(work, 'revision-7-0', 300, options);
    assert.deepEqual(reads, ['revision-1-2', 'revision-7-2', 'revision-8-1']);
    assert.equal(pending.size, 0);
  });

  test('a replacement is fresh even when its period has a pending statement', async t => {
    const { client, reconcile, work, days, options, reads, responses } = dailyReadsWithPending(t);
    t.mock.method(
      client,
      'syncReportingStatus',
      async () => {
        throw new Error('sync timed out');
      },
      { times: 1 }
    );
    await reconcile(days[2], undefined, 200, options);
    const replacement = days[2][0].revision;
    replacement.reporting_revision_id = 'replacement';
    responses.set('replacement', exactRevisionResponse(replacement));
    reads.length = 0;
    await reconcile(work, 'revision-8-0', 300, options);
    assert.deepEqual(reads, ['replacement', 'revision-8-1', 'revision-1-0']);
  });

  test('unavailable scheduling hints still require exact daily reads and seller confirmation', async t => {
    const { reconcile, work, options, reads, ledger } = dailyReadsWithPending(t);
    t.mock.method(
      options.pendingConsumerStatusStore,
      'get',
      async () => {
        throw new Error('lookup unavailable');
      },
      { times: 4 }
    );
    const result = await reconcile(work, 'revision-8-0', 300, options);
    assert.deepEqual(reads, ['revision-1-2', 'revision-8-1', 'revision-7-2']);
    assert.equal(result.postedConsumerStatuses.length, 3);
    assert.equal(ledger.consumer_statuses.length, 3);
    assert.ok(ledger.consumer_statuses.every(status => status.observed_revision_content_sha256));
  });

  test('a scheduling lookup that never answers leaves time to read', async t => {
    const { reconcile, work, options, reads } = dailyReadsWithPending(t);
    Date.now.mock.restore();
    t.mock.method(options.pendingConsumerStatusStore, 'get', () => new Promise(() => {}), { times: 4 });
    await reconcile(work, undefined, 2400, options);
    assert.equal(reads.length, work.length);
  });

  test('retry-only passes skip daily scheduling lookups', async t => {
    const { reconcile, work, options, reads, lookups } = dailyReadsWithPending(t);
    await reconcile(work, 'revision-8-0', 300, {
      ...options,
      revisionReadPriority: 'revision-1-0',
      revisionReadPriorityOnly: true,
    });
    assert.deepEqual(reads, ['revision-1-0']);
    assert.deepEqual(
      lookups.map(call => call.reads),
      [1]
    );
  });

  test('drains sustained arrivals while slow rechecks and missing seller acknowledgements compete for reads', async t => {
    const { reconcileReporting } = require('../../dist/lib/reporting/reconciliation.js');
    const work = revisionWork(50, 3_600_000);
    for (const { obligation } of work) {
      obligation.schedule = { period_duration: 'PT1H', alignment: 'utc', period_timezone: 'UTC', delivery_sla: 'PT1H' };
    }
    const ids = work.map(item => item.revision.reporting_revision_id);
    const responses = new Map(
      work.map(({ revision }) => [revision.reporting_revision_id, exactRevisionResponse(revision)])
    );
    const rechecks = ids.slice(0, 32);
    const missing = ids.slice(32, 34);
    const acknowledged = new Map();
    const reads = [];
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    const reconcile = (count, position, maxLoadMs) => {
      const items = work.slice(0, count);
      const client = {
        getReportingStatus: async () => ({
          ...revisionLedgerPage(items),
          consumer_statuses: [...acknowledged.values()],
        }),
        getMediaBuyDelivery: async ({ reporting_revision_id }) => {
          reads.push(reporting_revision_id);
          clock += 100;
          return responses.get(reporting_revision_id);
        },
        syncReportingReceipts: async () => ({ status: 'completed', results: [] }),
        syncReportingStatus: async ({ statuses }) => ({
          status: 'completed',
          results: statuses.map(status => {
            // Two locally consumed revisions never acquire a seller acknowledgement.
            if (missing.includes(status.reporting_revision_id)) return { result: 'rejected' };
            acknowledged.set(status.reporting_revision_id, status);
            return { result: 'recorded', reporting_status_id: status.reporting_status_id };
          }),
        }),
      };
      return reconcileReporting({
        ...account(client).reconciliation,
        expectedPeriods: items.map(item => item.expected),
        now: new Date('2026-09-05T00:00:00Z'),
        ledgerLimits: { maxLoadMs },
        ...position,
      });
    };

    await reconcile(34, {}, 4000);
    assert.equal(acknowledged.size, 32);
    reads.length = 0;
    // Four unread hours at the start, three arrivals per pass and time for nine reads.
    const backlog = [];
    let position = { revisionReadAfter: ids[0] };
    for (const count of [41, 44, 47, 50]) {
      position = savedPosition(await reconcile(count, position, 900));
      backlog.push(ids.slice(34, count).filter(id => !acknowledged.has(id)).length);
    }
    assert.deepEqual(backlog, [1, 0, 0, 0]);
    assert.deepEqual(
      reads.filter(id => rechecks.includes(id)),
      rechecks.slice(20).reverse()
    );
  });

  test('advances the change checkpoint while bounded passes drain deferred revisions', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const work = revisionWork(6);
    const persistence = memoryPersistence();
    const reads = [];
    const consumerStatuses = new Map();
    let run = 0;
    let readsThisRun = 0;
    const client = {
      async getReportingStatus(params) {
        if (params.changes_after) return page({ checkpoint: 'runtime-revision-checkpoint' });
        return {
          ...revisionLedgerPage(work),
          consumer_statuses: [...consumerStatuses.values()],
        };
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
      async syncReportingStatus(params) {
        for (const status of params.statuses) {
          consumerStatuses.set(status.reporting_status_id, status);
        }
        return {
          status: 'completed',
          results: params.statuses.map(status => ({
            result: 'recorded',
            reporting_status_id: status.reporting_status_id,
          })),
        };
      },
      async getMediaBuyDelivery({ reporting_revision_id }) {
        reads.push({ run, reportingRevisionId: reporting_revision_id });
        readsThisRun += 1;
        if (run < 3 && readsThisRun === 2) return new Promise(() => {});
        const revision = work.find(item => item.revision.reporting_revision_id === reporting_revision_id).revision;
        return exactRevisionResponse(revision);
      },
    };
    const configuredAccount = {
      ...account(client),
      reconciliation: {
        ...account(client).reconciliation,
        expectedPeriods: work.map(item => item.expected),
        ledgerLimits: { maxLoadMs: 20 },
      },
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [configuredAccount],
      persistence,
      ownerToken: 'buyer-worker-deferred-backlog-drain',
      runOnStart: false,
    });

    try {
      for (run = 1; run <= 2; run += 1) {
        readsThisRun = 0;
        const result = await consumer.runAccount(ACCOUNT_ID, run === 1 ? 'manual' : 'poll');
        assert.equal(result.changesCheckpoint, 'runtime-revision-checkpoint');
        assert.deepEqual(
          [...persistence.revisionReads.values()],
          [
            {
              revisionReadAfter: work[run - 1].revision.reporting_revision_id,
              revisionReadNewest: work[work.length - run].revision.reporting_revision_id,
              revisionReadRotation: { phase: run * 2 },
            },
          ]
        );
      }

      run = 3;
      readsThisRun = 0;
      const completed = await consumer.runAccount(ACCOUNT_ID, 'poll');

      assert.deepEqual(
        reads.map(read => [read.run, read.reportingRevisionId]),
        [
          [1, 'runtime-revision-0000'],
          [1, 'runtime-revision-0005'],
          [2, 'runtime-revision-0001'],
          [2, 'runtime-revision-0004'],
          [3, 'runtime-revision-0002'],
          [3, 'runtime-revision-0005'],
          [3, 'runtime-revision-0003'],
          [3, 'runtime-revision-0004'],
          [3, 'runtime-revision-0001'],
          [3, 'runtime-revision-0000'],
        ]
      );
      assert.equal(completed.changesCheckpoint, 'runtime-revision-checkpoint');
      assert.deepEqual(
        [...persistence.cursors.values()],
        [{ checkpoint: 'runtime-revision-checkpoint', generation: 1 }]
      );
    } finally {
      await consumer.stop();
    }
  });

  test('does not restore a removed account revision cursor from in-flight work', async () => {
    const {
      ReportingRevisionReadDeferredError,
      createReliableReportingConsumerV1,
    } = require('../../dist/lib/reporting/index.js');
    const work = revisionWork();
    const reads = [];
    let run = 1;
    let markFirstReadStarted;
    let releaseFirstRead;
    const firstReadStarted = new Promise(resolve => {
      markFirstReadStarted = resolve;
    });
    const firstReadGate = new Promise(resolve => {
      releaseFirstRead = resolve;
    });
    const client = {
      async getReportingStatus() {
        return revisionLedgerPage(work);
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
      async syncReportingStatus(params) {
        return {
          status: 'completed',
          results: params.statuses.map(status => ({
            result: 'recorded',
            reporting_status_id: status.reporting_status_id,
          })),
        };
      },
      async getMediaBuyDelivery({ reporting_revision_id }) {
        reads.push({ run, reportingRevisionId: reporting_revision_id });
        const runReads = reads.filter(read => read.run === run);
        if (run === 1 && runReads.length === 1) {
          markFirstReadStarted();
          await firstReadGate;
          throw new ReportingRevisionReadDeferredError();
        }
        if (run === 1) return new Promise(() => {});
        throw new ReportingRevisionReadDeferredError();
      },
    };
    const configuredAccount = {
      ...account(client),
      reconciliation: {
        ...account(client).reconciliation,
        expectedPeriods: work.map(item => item.expected),
        ledgerLimits: { maxLoadMs: 100 },
      },
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [configuredAccount],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-removed-revision-cursor',
      runOnStart: false,
    });

    try {
      const running = consumer.runAccount(ACCOUNT_ID);
      await firstReadStarted;
      consumer.replaceAccounts([]);
      releaseFirstRead();
      await running;

      consumer.replaceAccounts([configuredAccount]);
      run = 2;
      await consumer.runAccount(ACCOUNT_ID);
      assert.equal(
        reads.find(read => read.run === 2).reportingRevisionId,
        'runtime-revision-0000',
        're-adding the account starts from its first revision without stale cursor state'
      );
    } finally {
      releaseFirstRead();
      await consumer.stop();
    }
  });

  test('drains every change page and returns only a fully consumed checkpoint', async () => {
    const { drainReportingChangesV1 } = require('../../dist/lib/reporting/index.js');
    const calls = [];
    const client = {
      async getReportingStatus(params) {
        calls.push(params);
        return params.pagination?.cursor
          ? page({ checkpoint: 'checkpoint-2', total: 2, snapshot: 'delta' })
          : page({ checkpoint: 'checkpoint-2', total: 2, cursor: 'next-page', hasMore: true, snapshot: 'delta' });
      },
    };
    const result = await drainReportingChangesV1({
      client,
      request: { account: { account_id: ACCOUNT_ID } },
      changesAfter: 'checkpoint-1',
    });
    assert.deepEqual(result, {
      changed: true,
      recordCount: 2,
      ledgerSnapshotId: 'snapshot-delta',
      ledgerAsOf: '2026-09-25T00:00:00.000Z',
      changesCheckpoint: 'checkpoint-2',
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].changes_after, 'checkpoint-1');
    assert.equal(calls[1].changes_after, 'checkpoint-1');
    // The largest page AdCP allows, so the walk is not halved by a seller's default of 50.
    assert.deepEqual(
      calls.map(call => call.pagination),
      [{ max_results: 100 }, { max_results: 100, cursor: 'next-page' }]
    );
  });

  test('enforces the change-walk deadline when a client ignores cancellation', async () => {
    const { drainReportingChangesV1 } = require('../../dist/lib/reporting/index.js');
    await assert.rejects(
      () =>
        drainReportingChangesV1({
          client: {
            async getReportingStatus() {
              await new Promise(resolve => setTimeout(resolve, 50));
              return page({ checkpoint: 'checkpoint-too-late' });
            },
          },
          request: { account: { account_id: ACCOUNT_ID } },
          changesAfter: 'checkpoint-before-timeout',
          limits: { maxLoadMs: 5 },
        }),
      error => error?.code === 'CHANGE_LIMIT_EXCEEDED'
    );
  });

  test('drains conformant change pages that omit optional total_count', async () => {
    const { drainReportingChangesV1 } = require('../../dist/lib/reporting/index.js');
    const response = page({ checkpoint: 'checkpoint-without-total' });
    delete response.pagination.total_count;
    response.periods = [{ reporting_obligation_id: 'changed-obligation' }];
    const result = await drainReportingChangesV1({
      client: {
        async getReportingStatus() {
          return response;
        },
      },
      request: { account: { account_id: ACCOUNT_ID } },
      changesAfter: 'checkpoint-before-change',
    });
    assert.equal(result.changed, true);
    assert.equal(result.recordCount, 1);
    assert.equal(result.changesCheckpoint, 'checkpoint-without-total');
  });

  test('does not skip adjustment-receipt-only changes when total_count is absent or stale', async () => {
    const { drainReportingChangesV1 } = require('../../dist/lib/reporting/index.js');
    for (const declaredTotal of [undefined, 0]) {
      const response = page({ checkpoint: `checkpoint-adjustment-${declaredTotal ?? 'absent'}` });
      if (declaredTotal === undefined) delete response.pagination.total_count;
      else response.pagination.total_count = declaredTotal;
      response.adjustment_receipts = [{ reporting_adjustment_receipt_id: 'adjustment-receipt-1' }];
      const result = await drainReportingChangesV1({
        client: {
          async getReportingStatus() {
            return response;
          },
        },
        request: { account: { account_id: ACCOUNT_ID } },
        changesAfter: 'checkpoint-before-adjustment',
      });
      assert.equal(result.changed, true);
      assert.equal(result.recordCount, 1);
    }
  });

  test('a notification resumes a large ledger before returning to the queue, without another delta probe', async t => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const key = `${AUTHENTICATION.consumerScope}|${ACCOUNT_ID}`;
    persistence.cursors.set(key, { checkpoint: 'before', generation: 1 });
    const ledger = revisionLedgerPage(revisionWork(96, 300_000));
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const seen = [];
    let probes = 0;
    let claims = 0;
    const claim = persistence.workLeases.claim;
    persistence.workLeases.claim = input => {
      claims++;
      return claim(input);
    };
    const seller = account({
      async getReportingStatus({ changes_after, pagination }) {
        assert.equal(persistence.cursors.get(key).checkpoint, 'before');
        if (changes_after) {
          probes++;
          return page({ checkpoint: 'delta', total: probes === 1 ? 1 : 0 });
        }
        const index = Number(pagination.cursor ?? 0);
        seen.push(index);
        now += 2_100;
        return {
          ...ledger,
          changes_checkpoint: 'after',
          periods: [ledger.periods[index]],
          revisions: [ledger.revisions[index]],
          pagination: {
            total_count: 192,
            has_more: index < 95,
            ...(index < 95 ? { cursor: String(index + 1) } : {}),
          },
        };
      },
    });
    seller.continueLedgerWithinLease = false;
    seller.reconciliation.ledgerLimits = { maxLoadMs: 180_000 };
    const consumer = createReliableReportingConsumerV1({
      accounts: [seller],
      persistence,
      ownerToken: 'notification-long-walk',
    });
    try {
      const result = await consumer.runAccount(ACCOUNT_ID, 'reporting.ledger_changed', seller.consumerScope);
      assert.equal(result.state, 'reconciled');
      assert.equal(result.reason, 'reporting.ledger_changed');
      assert.equal(probes, 1);
      assert.equal(claims, 2);
      assert.deepEqual(
        seen,
        Array.from({ length: 96 }, (_, i) => i)
      );
      assert.deepEqual(persistence.cursors.get(key), { checkpoint: 'after', generation: 2 });
      assert.deepEqual(result.reconciliation.ledger.obligations, ledger.periods);
      assert.deepEqual(result.reconciliation.ledger.revisions, ledger.revisions);
      assert.equal(persistence.revisionReads.get(key).ledgerWalk, undefined);
    } finally {
      await consumer.stop();
    }
  });

  test('saved seller walks share queued slots with fresh work without starving either', async t => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const occupied = deferred();
    const release = deferred();
    const reads = [];
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const sellers = ['busy', 'first', 'second', 'paused-a', 'paused-b', 'opt-out', 'replaced'].map(accountId => {
      const seller = account({
        async getReportingStatus({ pagination }) {
          if (accountId === 'busy') {
            occupied.resolve();
            await release.promise;
          }
          const interrupted = !['busy', 'first', 'second'].includes(accountId);
          if (interrupted && !pagination.cursor) {
            now += 180_000;
            return { ...page({ checkpoint: accountId, hasMore: true, cursor: '24' }), account_id: accountId };
          }
          reads.push([accountId, pagination.cursor]);
          return { ...page({ checkpoint: accountId }), account_id: accountId };
        },
      });
      seller.accountId = accountId;
      seller.accountGenerationToken = accountId;
      seller.reconciliation.request = { account: { account_id: accountId } };
      seller.reconciliation.ledgerLimits = { maxLoadMs: 180_000 };
      seller.continueLedgerWithinLease = accountId !== 'opt-out';
      return seller;
    });
    const consumer = createReliableReportingConsumerV1({
      accounts: sellers,
      persistence,
      ownerToken: 'bounded-resume',
      maxConcurrentAccounts: 1,
    });
    try {
      for (const id of ['paused-a', 'paused-b', 'opt-out', 'replaced']) {
        await assert.rejects(consumer.runAccount(id), { code: 'LEDGER_LIMIT_EXCEEDED' });
      }
      consumer.replaceAccounts(
        sellers.map(seller =>
          seller.accountId === 'replaced' ? { ...seller, accountGenerationToken: 'other' } : seller
        )
      );
      const busy = consumer.runAccount('busy');
      await occupied.promise;
      const waiting = ['first', 'second', 'opt-out', 'replaced', 'paused-a', 'paused-b'].map(id =>
        consumer.runAccount(id)
      );
      assert.deepEqual(reads, []);
      release.resolve();
      const results = await Promise.all([busy, ...waiting]);
      assert.ok(results.every(result => result.state === 'reconciled'));
      assert.deepEqual(reads, [
        ['busy', undefined],
        ['paused-a', '24'],
        ['first', undefined],
        ['paused-b', '24'],
        ['second', undefined],
        ['opt-out', '24'],
        ['replaced', '24'],
      ]);
    } finally {
      release.resolve();
      await consumer.stop();
    }
  });

  for (const [reason, pages] of [
    ['reporting.ledger_changed', 3],
    ['reporting.ledger_changed', 4],
    ['manual', 3],
  ]) {
    test(`a leased ${reason} walk gets at most three turns before queued peers (${pages} pages)`, async t => {
      const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
      const persistence = memoryPersistence();
      const started = deferred();
      const finish = deferred();
      const events = [];
      const claim = persistence.workLeases.claim;
      const release = persistence.workLeases.release;
      persistence.workLeases.claim = input => {
        events.push(`claim:${input.key.accountId}`);
        return claim(input);
      };
      persistence.workLeases.release = lease => {
        events.push('release');
        return release(lease);
      };
      let now = Date.now();
      const expires = now + 900_000;
      t.mock.method(Date, 'now', () => now);
      const seller = account({
        async getReportingStatus({ pagination }) {
          const index = Number(pagination.cursor ?? 0);
          if (index === (reason === 'manual' ? 1 : 0)) {
            started.resolve();
            await finish.promise;
          }
          assert.ok(now < expires, 'queued peers outlived the seller cursor');
          events.push(index);
          if (index + 1 === pages) return page({ checkpoint: 'done' });
          now += 180_000;
          return page({ checkpoint: 'done', hasMore: true, cursor: String(index + 1) });
        },
      });
      seller.continueLedgerWithinLease = true;
      seller.reconciliation.ledgerLimits = { maxLoadMs: 180_000 };
      const peers = ['peer-one', 'peer-two'].map(accountId => {
        const peer = account({
          async getReportingStatus() {
            return { ...page({ checkpoint: 'peer' }), account_id: accountId };
          },
        });
        peer.accountId = accountId;
        peer.reconciliation.request = { account: { account_id: accountId } };
        return peer;
      });
      const consumer = createReliableReportingConsumerV1({
        accounts: [seller, ...peers],
        persistence,
        ownerToken: 'notification-source-permit',
        maxConcurrentAccounts: 1,
        onResult(result) {
          if (result.accountId !== ACCOUNT_ID) now += 465_000;
        },
      });
      try {
        if (reason === 'manual') {
          await assert.rejects(consumer.runAccount(ACCOUNT_ID), { code: 'LEDGER_LIMIT_EXCEEDED' });
          events.length = 0;
        }
        const walk = consumer.runAccount(ACCOUNT_ID, reason);
        await started.promise;
        const waiting = peers.map(peer => consumer.runAccount(peer.accountId));
        finish.resolve();
        const key = `${seller.consumerScope}|${ACCOUNT_ID}`;
        if (pages === 4) {
          await assert.rejects(walk, { code: 'LEDGER_LIMIT_EXCEEDED' });
          assert.equal(persistence.revisionReads.get(key).ledgerWalk.cursor, '3');
          assert.equal(persistence.cursors.has(key), false);
        } else {
          assert.equal((await walk).state, 'reconciled');
          assert.equal(persistence.cursors.get(key).checkpoint, 'done');
        }
        await Promise.all(waiting);
        assert.deepEqual(events, [
          `claim:${ACCOUNT_ID}`,
          ...(reason === 'manual' ? [1, 2] : [0, 1, 2]),
          'release',
          'claim:peer-one',
          'release',
          'claim:peer-two',
          'release',
        ]);
      } finally {
        finish.resolve();
        await consumer.stop();
      }
    });
  }

  for (const stop of ['roster replacement', 'lease expiry', 'no progress', 'request timeout']) {
    test(`a leased continuation stops on ${stop}`, async t => {
      const {
        createReliableReportingConsumerV1,
        ReportingReconciliationError,
      } = require('../../dist/lib/reporting/index.js');
      const persistence = memoryPersistence();
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      const claim = persistence.workLeases.claim;
      if (stop === 'lease expiry') {
        persistence.workLeases.claim = async input => {
          const lease = await claim(input);
          lease.expiresAt = new Date(now + 120_000).toISOString();
          return lease;
        };
      }
      const cursors = [];
      const seller = account({
        async getReportingStatus({ pagination }) {
          cursors.push(pagination.cursor);
          if (pagination.cursor) {
            if (stop === 'request timeout') {
              now += 30_000;
              throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
            }
            throw new ReportingReconciliationError(
              'LEDGER_LIMIT_EXCEEDED',
              'get_reporting_status exceeded the reporting ledger load deadline'
            );
          }
          if (stop === 'roster replacement') {
            consumer.replaceAccounts([{ ...seller, accountGenerationToken: 'other' }]);
          }
          now += 180_000;
          return page({ checkpoint: 'partial', hasMore: true, cursor: 'next' });
        },
      });
      seller.continueLedgerWithinLease = true;
      seller.accountGenerationToken = 'original';
      seller.reconciliation.ledgerLimits = { maxLoadMs: 180_000 };
      const consumer = createReliableReportingConsumerV1({
        accounts: [seller],
        persistence,
        ownerToken: 'notification-stop',
      });
      try {
        const walk = consumer.runAccount(ACCOUNT_ID, 'reporting.ledger_changed');
        if (stop === 'lease expiry') assert.equal((await walk).state, 'lease_lost');
        else if (stop === 'request timeout') await assert.rejects(walk, { name: 'TimeoutError' });
        else await assert.rejects(walk, { code: 'LEDGER_LIMIT_EXCEEDED' });
        assert.deepEqual(
          cursors,
          stop === 'lease expiry' || stop === 'roster replacement' ? [undefined] : [undefined, 'next']
        );
        assert.equal(persistence.cursors.size, 0);
      } finally {
        await consumer.stop();
      }
    });
  }

  for (const pages of [2, 3, 4]) {
    test(`startup joining a ${pages}-page notification observes only its bounded outcome`, async t => {
      const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
      const persistence = memoryPersistence();
      const started = deferred();
      const finish = deferred();
      const cursors = [];
      const errors = [];
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      const seller = account({
        async getReportingStatus({ changes_after, pagination }) {
          if (changes_after) return page({ checkpoint: 'delta', total: 1 });
          cursors.push(pagination.cursor);
          started.resolve();
          await finish.promise;
          const hasMore = cursors.length < pages;
          if (hasMore) now += 180_000;
          return page({ checkpoint: 'after', hasMore, cursor: hasMore ? String(cursors.length) : undefined });
        },
      });
      seller.continueLedgerWithinLease = false;
      seller.reconciliation.ledgerLimits = { maxLoadMs: 180_000 };
      const key = `${seller.consumerScope}|${ACCOUNT_ID}`;
      persistence.cursors.set(key, { checkpoint: 'before', generation: 1 });
      const claim = persistence.workLeases.claim;
      let attempts = 0;
      persistence.workLeases.claim = async input => {
        attempts++;
        await new Promise(resolve => setImmediate(resolve));
        return pages === 2 && errors.length ? null : claim(input);
      };
      const consumer = createReliableReportingConsumerV1({
        accounts: [seller],
        persistence,
        ownerToken: 'notification-with-startup',
        onError(error) {
          errors.push([error.code, cursors.length]);
        },
      });
      try {
        const notification = consumer.runAccount(ACCOUNT_ID, 'reporting.ledger_changed');
        await started.promise;
        consumer.start();
        await new Promise(resolve => setImmediate(resolve));
        finish.resolve();
        if (pages <= 3) {
          const result = await notification;
          assert.equal(result.state, 'reconciled');
          assert.equal(result.reason, 'reporting.ledger_changed');
          assert.deepEqual(cursors, [undefined, '1', '2'].slice(0, pages));
          assert.deepEqual(errors, []);
          assert.equal(persistence.cursors.get(key).checkpoint, 'after');
        } else {
          await assert.rejects(notification, { code: 'LEDGER_LIMIT_EXCEEDED' });
          await new Promise(resolve => setImmediate(resolve));
          assert.deepEqual(cursors, [undefined, '1', '2']);
          assert.deepEqual(errors, [['LEDGER_LIMIT_EXCEEDED', 3]]);
          assert.equal(persistence.revisionReads.get(key).ledgerWalk.cursor, '3');
          assert.equal(persistence.cursors.get(key).checkpoint, 'before');
        }
        assert.equal(attempts, Math.min(pages, 3));
      } finally {
        finish.resolve();
        await consumer.stop();
      }
    });
  }

  test('an authenticated joiner retains its original generation until the error callback finishes', async t => {
    const {
      createReliableReportingConsumerV1,
      ReportingReconciliationError,
    } = require('../../dist/lib/reporting/index.js');
    const started = deferred();
    const finish = deferred();
    const releaseError = deferred();
    const persistence = memoryPersistence();
    const errors = [];
    const drained = [];
    const failure = new ReportingReconciliationError(
      'LEDGER_LIMIT_EXCEEDED',
      'get_reporting_status exceeded the reporting ledger load deadline'
    );
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const first = account({
      async getReportingStatus() {
        started.resolve();
        await finish.promise;
        consumer.replaceAccounts([second]);
        now += 180_000;
        return page({ checkpoint: 'partial', hasMore: true, cursor: 'next' });
      },
    });
    first.accountGenerationToken = 'first';
    first.continueLedgerWithinLease = false;
    first.reconciliation.ledgerLimits = { maxLoadMs: 180_000 };
    const second = account({
      async getReportingStatus({ pagination }) {
        assert.equal(pagination.cursor, 'next');
        consumer.replaceAccounts([{ ...second, accountGenerationToken: 'third' }]);
        throw failure;
      },
    });
    second.accountGenerationToken = 'second';
    const consumer = createReliableReportingConsumerV1({
      accounts: [first],
      persistence,
      ownerToken: 'notification-generation',
      async onError(error, accountId, context) {
        errors.push([context.reason, context.accountGenerationToken, error.code]);
        await releaseError.promise;
      },
      onAccountGenerationDrained(token) {
        drained.push(token);
      },
    });
    try {
      const notification = consumer.runAccount(ACCOUNT_ID, 'reporting.ledger_changed');
      await started.promise;
      const joined = consumer.handleAuthenticatedNotification(
        {
          notification_type: 'reporting.status_changed',
          account_id: ACCOUNT_ID,
          idempotency_key: 'joined-status-refresh',
        },
        AUTHENTICATION
      );
      await new Promise(resolve => setImmediate(resolve));
      finish.resolve();
      await assert.rejects(notification, error => error === failure);
      assert.deepEqual(drained, ['second']);
      assert.deepEqual(errors, [['reporting.status_changed', 'first', failure.code]]);
      assert.equal(persistence.revisionReads.get(`${first.consumerScope}|${ACCOUNT_ID}`).ledgerWalk.cursor, 'next');
      assert.equal(persistence.cursors.size, 0);
      releaseError.resolve();
      assert.equal(await joined, null);
      assert.deepEqual(drained, ['second', 'first']);
    } finally {
      finish.resolve();
      releaseError.resolve();
      await consumer.stop();
    }
  });

  test('notification continuations yield after three turns without marking a partial walk processed', async t => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const cursors = [];
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const seller = account({
      async getReportingStatus({ pagination }) {
        cursors.push(pagination.cursor);
        now += 180_000;
        return page({ checkpoint: 'after', hasMore: cursors.length < 4, cursor: String(cursors.length) });
      },
    });
    seller.reconciliation.ledgerLimits = { maxLoadMs: 180_000 };
    const consumer = createReliableReportingConsumerV1({
      accounts: [seller],
      persistence,
      ownerToken: 'notification-bounded-walk',
    });
    const deliver = () =>
      consumer.handleAuthenticatedNotification(
        { notification_type: 'reporting.status_changed', account_id: ACCOUNT_ID, idempotency_key: 'status-slow-walk' },
        AUTHENTICATION
      );
    try {
      await assert.rejects(deliver(), { code: 'LEDGER_LIMIT_EXCEEDED' });
      assert.deepEqual(cursors, [undefined, '1', '2']);
      assert.equal(persistence.cursors.size, 0);
      assert.equal((await deliver()).state, 'reconciled');
      assert.equal((await deliver()).state, 'duplicate');
      assert.deepEqual(cursors, [undefined, '1', '2', '3']);
    } finally {
      await consumer.stop();
    }
  });

  test('a notification joining an older poll cannot take over its partial snapshot', async t => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const started = deferred();
    const finish = deferred();
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    let calls = 0;
    const seller = account({
      async getReportingStatus() {
        calls++;
        started.resolve();
        await finish.promise;
        now += 180_000;
        return page({ checkpoint: 'older', hasMore: true, cursor: 'older-page' });
      },
    });
    seller.reconciliation.ledgerLimits = { maxLoadMs: 180_000 };
    const consumer = createReliableReportingConsumerV1({
      accounts: [seller],
      persistence,
      ownerToken: 'notification-during-poll',
    });
    try {
      const poll = consumer.runAccount(ACCOUNT_ID, 'poll');
      await started.promise;
      const notification = consumer.runAccount(ACCOUNT_ID, 'reporting.delivery_ready');
      finish.resolve();
      await Promise.all([poll, notification].map(work => assert.rejects(work, { code: 'LEDGER_LIMIT_EXCEEDED' })));
      assert.equal(calls, 1);
      assert.equal(persistence.cursors.size, 0);
    } finally {
      await consumer.stop();
    }
  });

  test('a notification stops at a hard page limit even with a saved cursor', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    let claims = 0;
    const claim = persistence.workLeases.claim;
    persistence.workLeases.claim = input => {
      claims++;
      return claim(input);
    };
    const seller = account({
      async getReportingStatus() {
        return page({ checkpoint: 'limit', hasMore: true, cursor: 'next' });
      },
    });
    seller.reconciliation.ledgerLimits = { maxPages: 1 };
    const consumer = createReliableReportingConsumerV1({
      accounts: [seller],
      persistence,
      ownerToken: 'notification-page-limit',
    });
    try {
      await assert.rejects(consumer.runAccount(ACCOUNT_ID, 'reporting.delivery_ready'), {
        code: 'LEDGER_LIMIT_EXCEEDED',
      });
      assert.equal(claims, 1);
      assert.equal(persistence.cursors.size, 0);
    } finally {
      await consumer.stop();
    }
  });

  async function completedWalk(t, probe) {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const requests = [];
    const seller = account({
      async getReportingStatus(request) {
        requests.push(request);
        if (request.changes_after) return probe(request);
        return page({ checkpoint: 'confirmed' });
      },
    });
    seller.reconciliation.ledgerLimits = { maxLoadMs: 1000 };
    const consumer = createReliableReportingConsumerV1({
      accounts: [seller],
      persistence,
      ownerToken: 'changes-probe-worker',
      runOnStart: false,
    });
    t.after(() => consumer.stop());
    assert.equal((await consumer.runAccount(ACCOUNT_ID)).state, 'reconciled');
    const notification = {
      notification_type: 'reporting.ledger_changed',
      account_id: ACCOUNT_ID,
      idempotency_key: 'ledger-probe-0001',
    };
    const acknowledgments = t.mock.method(persistence.notifications, 'markProcessed');
    return {
      notify: () => consumer.handleAuthenticatedNotification(notification, AUTHENTICATION),
      poll: () => consumer.runAccount(ACCOUNT_ID, 'poll'),
      calls: () => requests.map(request => request.changes_after),
      checkpoint: () => persistence.cursors.get(`${AUTHENTICATION.consumerScope}|${ACCOUNT_ID}`),
      acknowledgments: () => acknowledgments.mock.callCount(),
    };
  }

  for (const [reason, error] of [
    ['REQUEST_TIMEOUT', Object.assign(new Error('Request timed out'), { code: 'REQUEST_TIMEOUT' })],
    ['AbortError', new DOMException('Request aborted', 'AbortError')],
  ]) {
    test(`changes probe retries ${reason} without another full walk`, async t => {
      let attempts = 0;
      const run = await completedWalk(t, () => {
        if (++attempts === 1) throw error;
        return page({ checkpoint: 'next' });
      });
      assert.equal((await run.notify()).state, 'unchanged');
      assert.deepEqual(run.calls(), [undefined, 'confirmed', 'confirmed']);
      assert.deepEqual(run.checkpoint(), { checkpoint: 'next', generation: 2 });
      assert.equal(run.acknowledgments(), 1);
    });
  }

  test('changes probe surfaces the second timeout without advancing or acknowledging', async t => {
    const second = new DOMException('Second timeout', 'TimeoutError');
    let attempts = 0;
    const run = await completedWalk(t, () => {
      if (++attempts === 1) throw new DOMException('First timeout', 'TimeoutError');
      if (attempts === 2) throw second;
      return page({ checkpoint: 'next' });
    });
    await assert.rejects(run.notify(), error => error === second);
    assert.deepEqual(run.calls(), [undefined, 'confirmed', 'confirmed']);
    assert.deepEqual(run.checkpoint(), { checkpoint: 'confirmed', generation: 1 });
    assert.equal(run.acknowledgments(), 0);
    assert.equal((await run.poll()).state, 'unchanged');
    assert.deepEqual(run.calls(), [undefined, 'confirmed', 'confirmed', 'confirmed']);
    assert.equal(run.acknowledgments(), 0);
  });

  test('changes probe shares the original deadline across attempts', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-20T00:00:00Z') });
    let attempts = 0;
    const run = await completedWalk(t, () => {
      t.mock.timers.tick(600);
      if (++attempts === 1) throw new DOMException('Timed out', 'TimeoutError');
      return page({ checkpoint: 'too-late' });
    });
    await assert.rejects(run.notify(), { code: 'CHANGE_LIMIT_EXCEEDED' });
    assert.deepEqual(run.calls(), [undefined, 'confirmed', 'confirmed']);
    assert.equal(run.acknowledgments(), 0);
  });

  test('changes probe does not retry under an expired lease', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2098-12-31T23:59:59.900Z') });
    const run = await completedWalk(t, () => {
      t.mock.timers.tick(101);
      throw new DOMException('Timed out', 'TimeoutError');
    });
    assert.equal((await run.notify()).state, 'lease_lost');
    assert.deepEqual(run.calls(), [undefined, 'confirmed']);
    assert.equal(run.acknowledgments(), 0);
  });

  test('changes probe restarts a partial probe from the confirmed checkpoint and reconciles a real change', async t => {
    const cursors = [];
    const run = await completedWalk(t, request => {
      cursors.push(request.pagination.cursor);
      if (cursors.length === 1) return page({ checkpoint: 'partial', cursor: 'page-two', hasMore: true });
      if (cursors.length === 2) throw new DOMException('Timed out', 'TimeoutError');
      return page({ checkpoint: 'changed', total: 1 });
    });
    const result = await run.notify();
    assert.equal(result.state, 'reconciled');
    assert.equal(result.cursorRecovered, false);
    assert.deepEqual(cursors, [undefined, 'page-two', undefined]);
    assert.deepEqual(run.calls(), [undefined, 'confirmed', 'confirmed', 'confirmed', undefined]);
    assert.equal(run.acknowledgments(), 1);
  });

  test('changes probe reconciles in full when the retry rejects the cursor', async t => {
    let attempts = 0;
    const run = await completedWalk(t, () => {
      if (++attempts === 1) throw new DOMException('Timed out', 'TimeoutError');
      throw Object.assign(new Error('Invalid cursor'), { code: 'CURSOR_SNAPSHOT_MISMATCH' });
    });
    const result = await run.notify();
    assert.equal(result.state, 'reconciled');
    assert.equal(result.cursorRecovered, true);
    assert.deepEqual(run.calls(), [undefined, 'confirmed', 'confirmed', undefined]);
    assert.equal(run.acknowledgments(), 1);
  });

  test('bootstraps durably, repairs ledger notifications, and skips duplicate doorbells', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    let fullCheckpoint = 'checkpoint-1';
    let deltaCount = 1;
    const calls = [];
    const client = {
      async getReportingStatus(params) {
        calls.push(params);
        if (params.changes_after) return page({ checkpoint: fullCheckpoint, total: deltaCount, snapshot: 'delta' });
        return page({ checkpoint: fullCheckpoint, snapshot: `full-${fullCheckpoint}` });
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [account(client)],
      persistence,
      ownerToken: 'buyer-worker-1',
      runOnStart: false,
    });

    const bootstrap = await consumer.runAccount(ACCOUNT_ID);
    assert.equal(bootstrap.state, 'reconciled');
    assert.equal(bootstrap.changesCheckpoint, 'checkpoint-1');

    fullCheckpoint = 'checkpoint-2';
    const repaired = await consumer.handleAuthenticatedNotification(
      {
        notification_type: 'reporting.ledger_changed',
        account_id: ACCOUNT_ID,
        idempotency_key: 'ledger-notification-0001',
      },
      AUTHENTICATION
    );
    assert.equal(repaired.state, 'reconciled');
    assert.equal(repaired.changesCheckpoint, 'checkpoint-2');
    assert.equal(calls.at(-2).changes_after, 'checkpoint-1', 'the doorbell is repaired from durable state');
    assert.equal(calls.at(-1).changes_after, undefined, 'changed data triggers an authoritative full reconcile');

    deltaCount = 0;
    const beforeDuplicate = calls.length;
    const duplicate = await consumer.handleAuthenticatedNotification(
      {
        notification_type: 'reporting.delivery_ready',
        account_id: ACCOUNT_ID,
        idempotency_key: 'delivery-notification-0001',
      },
      AUTHENTICATION
    );
    assert.equal(duplicate.state, 'unchanged');
    assert.equal(calls.length, beforeDuplicate + 1, 'an empty delta avoids redundant destination work');

    const beforeStatus = calls.length;
    const status = await consumer.handleAuthenticatedNotification(
      {
        notification_type: 'reporting.status_changed',
        account_id: ACCOUNT_ID,
        idempotency_key: 'status-notification-0001',
      },
      AUTHENTICATION
    );
    assert.equal(status.state, 'reconciled');
    assert.equal(calls.length, beforeStatus + 1, 'clock-driven health always performs a non-incremental read');
    const repeated = await consumer.handleAuthenticatedNotification(
      {
        notification_type: 'reporting.status_changed',
        account_id: ACCOUNT_ID,
        idempotency_key: 'status-notification-0001',
      },
      AUTHENTICATION
    );
    assert.equal(repeated.state, 'duplicate');
    assert.equal(calls.length, beforeStatus + 1, 'a processed transport retry performs no ledger read');
    assert.equal(await consumer.handleAuthenticatedNotification({ notification_type: 'unrelated' }), null);
    await consumer.stop();
  });

  test('polls a completed ledger by changes_after and opens a full walk only when records change', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const calls = [];
    let checkpoint = 'checkpoint-1';
    let changed = false;
    let failFull = false;
    const client = {
      async getReportingStatus(params) {
        calls.push(params);
        if (params.changes_after) return page({ checkpoint, total: changed ? 1 : 0 });
        if (failFull) throw new Error('full status read failed');
        return page({ checkpoint });
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [account(client)],
      persistence,
      ownerToken: 'buyer-worker-completed-poll',
      runOnStart: false,
    });
    try {
      assert.equal((await consumer.runAccount(ACCOUNT_ID)).state, 'reconciled');
      assert.equal((await consumer.runAccount(ACCOUNT_ID, 'poll')).state, 'unchanged');
      checkpoint = 'opaque-checkpoint-2';
      assert.equal((await consumer.runAccount(ACCOUNT_ID, 'poll')).state, 'unchanged');
      assert.deepEqual(
        calls.map(call => call.changes_after),
        [undefined, 'checkpoint-1', 'checkpoint-1']
      );
      assert.equal([...persistence.cursors.values()][0].checkpoint, 'opaque-checkpoint-2');
      checkpoint = 'checkpoint-3';
      changed = true;
      assert.equal((await consumer.runAccount(ACCOUNT_ID, 'poll')).state, 'reconciled');
      assert.deepEqual(
        calls.slice(-2).map(call => call.changes_after),
        ['opaque-checkpoint-2', undefined]
      );
      failFull = true;
      await assert.rejects(consumer.runAccount(ACCOUNT_ID), /full status read failed/);
      failFull = false;
      await consumer.runAccount(ACCOUNT_ID, 'poll');
      assert.equal(calls.at(-1).changes_after, undefined, 'a failed full read is retried by the next poll');
      changed = false;
      consumer.replaceAccounts([{ ...account(client), accountGenerationToken: 'next-generation' }]);
      await consumer.runAccount(ACCOUNT_ID, 'poll');
      assert.equal(calls.at(-1).changes_after, undefined, 'a replaced account starts with a full walk');
    } finally {
      await consumer.stop();
    }
  });

  test('shares the account concurrency limit across manual runs and authenticated notifications', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    let inFlight = 0;
    let peak = 0;
    const accounts = Array.from({ length: 8 }, (_, index) => {
      const accountId = `buyer-account-concurrency-${index}`;
      return {
        consumerScope: AUTHENTICATION.consumerScope,
        accountId,
        reconciliation: {
          request: { account: { account_id: accountId } },
          expectedPeriods: [],
          inspect: async () => ({ rowCount: 0, controlTotals: [] }),
          client: {
            async getReportingStatus() {
              inFlight += 1;
              peak = Math.max(peak, inFlight);
              await new Promise(resolve => setTimeout(resolve, 10));
              inFlight -= 1;
              return { ...page({ checkpoint: `cursor-${index}` }), account_id: accountId };
            },
            async syncReportingReceipts() {
              return { status: 'completed', results: [] };
            },
          },
        },
      };
    });
    const consumer = createReliableReportingConsumerV1({
      accounts,
      persistence: memoryPersistence(),
      ownerToken: 'buyer-concurrency-worker',
      maxConcurrentAccounts: 1,
      runOnStart: false,
    });
    const results = await Promise.all(
      accounts.map((account, index) =>
        index % 2 === 0
          ? consumer.runAccount(account.accountId)
          : consumer.handleAuthenticatedNotification(
              {
                notification_type: 'reporting.status_changed',
                account_id: account.accountId,
                idempotency_key: `notification-concurrency-${index}`,
              },
              AUTHENTICATION
            )
      )
    );
    assert.equal(peak, 1);
    assert.ok(results.every(result => result.state === 'reconciled'));
    await consumer.stop();
  });

  test('classifies malformed reporting notifications as non-retryable input errors', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const consumer = createReliableReportingConsumerV1({
      accounts: [],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-malformed-notification-worker',
      runOnStart: false,
    });
    await assert.rejects(
      () =>
        consumer.handleAuthenticatedNotification(
          { notification_type: 'reporting.status_changed', account_id: ACCOUNT_ID, idempotency_key: 'bad' },
          AUTHENTICATION
        ),
      error => error?.code === 'INVALID_NOTIFICATION'
    );
  });

  test('binds duplicate account IDs to the authenticated seller/principal scope', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const calls = [];
    const client = scope => ({
      async getReportingStatus() {
        calls.push(scope);
        return page({ checkpoint: `checkpoint-${scope}` });
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
    });
    const left = account(client('left'));
    const right = { ...account(client('right')), consumerScope: 'other-seller.example|buyer-principal-1' };
    const consumer = createReliableReportingConsumerV1({
      accounts: [left, right],
      persistence,
      ownerToken: 'buyer-worker-scoped',
      runOnStart: false,
    });
    await assert.rejects(() => consumer.runAccount(ACCOUNT_ID), /consumerScope is required/);
    await assert.rejects(
      () =>
        consumer.handleAuthenticatedNotification({
          notification_type: 'reporting.ledger_changed',
          account_id: ACCOUNT_ID,
          idempotency_key: 'scope-notification-0001',
        }),
      /consumerScope is required/
    );
    const result = await consumer.handleAuthenticatedNotification(
      {
        notification_type: 'reporting.ledger_changed',
        account_id: ACCOUNT_ID,
        idempotency_key: 'scope-notification-0001',
      },
      { consumerScope: right.consumerScope }
    );
    assert.equal(result.state, 'reconciled');
    assert.equal(result.consumerScope, right.consumerScope);
    assert.deepEqual(calls, ['right']);
    await consumer.stop();
  });

  test('requires authenticated scope even when an account ID is globally unique', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const consumer = createReliableReportingConsumerV1({
      accounts: [
        account({
          async getReportingStatus() {
            return page({ checkpoint: 'checkpoint-auth-required' });
          },
          async syncReportingReceipts() {
            return { status: 'completed', results: [] };
          },
        }),
      ],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-auth',
      runOnStart: false,
    });
    await assert.rejects(
      () =>
        consumer.handleAuthenticatedNotification({
          notification_type: 'reporting.ledger_changed',
          account_id: ACCOUNT_ID,
          idempotency_key: 'auth-required-notification-0001',
        }),
      /consumerScope is required/
    );
    await consumer.stop();
  });

  test('returns a completed reconciliation when the seller omits optional change checkpoints', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const consumer = createReliableReportingConsumerV1({
      accounts: [
        account({
          async getReportingStatus() {
            const response = page({ checkpoint: 'unused' });
            delete response.changes_checkpoint;
            delete response.pagination.total_count;
            return response;
          },
          async syncReportingReceipts() {
            return { status: 'completed', results: [] };
          },
        }),
      ],
      persistence,
      ownerToken: 'buyer-worker-without-changes',
      runOnStart: false,
    });
    const result = await consumer.runAccount(ACCOUNT_ID);
    assert.equal(result.state, 'reconciled');
    assert.equal('changesCheckpoint' in result, false);
    assert.equal(persistence.cursors.size, 0);
    await consumer.stop();
  });

  test('advances the changes checkpoint when revision-read state persistence fails', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const persistenceError = new Error('revision-read state unavailable');
    let putAttempts = 0;
    persistence.revisionReadStateStore.put = async () => {
      putAttempts += 1;
      if (putAttempts === 1) throw persistenceError;
    };
    const errors = [];
    const consumer = createReliableReportingConsumerV1({
      accounts: [
        account({
          async getReportingStatus() {
            return page({ checkpoint: 'checkpoint-after-reconciliation' });
          },
          async syncReportingReceipts() {
            return { status: 'completed', results: [] };
          },
        }),
      ],
      persistence,
      ownerToken: 'buyer-worker-revision-state-failure',
      runOnStart: false,
      onError(error, accountId, context) {
        errors.push({ error, accountId, context });
      },
    });
    try {
      const result = await consumer.runAccount(ACCOUNT_ID);
      assert.equal(result.state, 'reconciled');
      assert.equal(result.changesCheckpoint, 'checkpoint-after-reconciliation');
      assert.deepEqual(
        [...persistence.cursors.values()],
        [{ checkpoint: 'checkpoint-after-reconciliation', generation: 1 }]
      );
      assert.equal(putAttempts, 1);
      assert.equal(errors.length, 1);
      assert.equal(errors[0].error, persistenceError);
      assert.equal(errors[0].accountId, ACCOUNT_ID);
      assert.equal(errors[0].context.consumerScope, AUTHENTICATION.consumerScope);
    } finally {
      await consumer.stop();
    }
  });

  test('returns lease_lost when the revision-read state lease is replaced after reconciliation', async () => {
    const {
      ReportingConsumerPersistenceConflictError,
      createReliableReportingConsumerV1,
    } = require('../../dist/lib/reporting/index.js');
    const { persistence, replaceLease, clearLease } = fencedMemoryPersistence(
      ReportingConsumerPersistenceConflictError
    );

    const errors = [];
    const work = revisionWork(1);
    let revisionReads = 0;
    let replaceOnFirstRead = true;
    const configuredAccount = account({
      async getReportingStatus() {
        return revisionLedgerPage(work);
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
      async syncReportingStatus(params) {
        return {
          status: 'completed',
          results: params.statuses.map(status => ({
            result: 'recorded',
            reporting_status_id: status.reporting_status_id,
          })),
        };
      },
      async getMediaBuyDelivery() {
        revisionReads += 1;
        const result = exactRevisionResponse(work[0].revision);
        if (replaceOnFirstRead) {
          replaceLease();
          replaceOnFirstRead = false;
        }
        return result;
      },
    });
    configuredAccount.reconciliation.expectedPeriods = work.map(item => item.expected);
    const consumer = createReliableReportingConsumerV1({
      accounts: [configuredAccount],
      persistence,
      ownerToken: 'buyer-worker-lease-replaced',
      runOnStart: false,
      onError(error) {
        errors.push(error);
      },
    });
    try {
      const first = await consumer.runAccount(ACCOUNT_ID);
      assert.equal(replaceOnFirstRead, false, 'the successor lease is installed before the final state save');
      assert.equal(first.state, 'lease_lost');
      assert.equal(errors.length, 0, 'a fenced lease conflict is not a consumer failure');
      assert.equal(persistence.cursors.size, 0, 'the lost lease cannot advance the durable checkpoint');

      clearLease();
      const retry = await consumer.runAccount(ACCOUNT_ID);
      assert.equal(retry.state, 'reconciled');
      assert.equal(retry.changesCheckpoint, 'runtime-revision-checkpoint');
      assert.equal(revisionReads, 2, 'the revision is retried after the lost lease');
    } finally {
      clearLease();
      await consumer.stop();
    }
  });

  test('returns lease_lost when the revision-read state lease is replaced during a ledger walk', async () => {
    const {
      ReportingConsumerPersistenceConflictError,
      createReliableReportingConsumerV1,
    } = require('../../dist/lib/reporting/index.js');
    const { persistence, replaceLease, clearLease } = fencedMemoryPersistence(
      ReportingConsumerPersistenceConflictError
    );
    const errors = [];
    const work = revisionWork(1);
    const ledgerPage = revisionLedgerPage(work);
    let replaceOnFirstPage = true;
    let revisionReads = 0;
    const client = {
      async getReportingStatus(params) {
        const firstPage = params.pagination?.cursor === undefined;
        const result = firstPage ? ledgerPage : page({ checkpoint: 'runtime-revision-checkpoint' });
        if (firstPage && replaceOnFirstPage) {
          replaceLease();
          replaceOnFirstPage = false;
        }
        return {
          ...result,
          ledger_snapshot_id: 'snapshot-lease-replaced-walk',
          ledger_as_of: ledgerPage.ledger_as_of,
          changes_checkpoint: ledgerPage.changes_checkpoint,
          scope: ledgerPage.scope,
          pagination: {
            total_count: 2,
            has_more: firstPage,
            ...(firstPage ? { cursor: 'page-2' } : {}),
          },
        };
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
      async syncReportingStatus(params) {
        return {
          status: 'completed',
          results: params.statuses.map(status => ({
            result: 'recorded',
            reporting_status_id: status.reporting_status_id,
          })),
        };
      },
      async getMediaBuyDelivery() {
        revisionReads += 1;
        return exactRevisionResponse(work[0].revision);
      },
    };
    const configuredAccount = {
      ...account(client),
      reconciliation: {
        ...account(client).reconciliation,
        expectedPeriods: work.map(item => item.expected),
      },
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [configuredAccount],
      persistence,
      ownerToken: 'buyer-worker-walk-lease-replaced',
      runOnStart: false,
      onError(error) {
        errors.push(error);
      },
    });
    try {
      const first = await consumer.runAccount(ACCOUNT_ID);
      assert.equal(first.state, 'lease_lost');
      assert.equal(errors.length, 0, 'a fenced walk checkpoint is not a consumer failure');
      assert.equal(revisionReads, 0, 'the fenced page checkpoint stops the rest of the walk');

      clearLease();
      const retry = await consumer.runAccount(ACCOUNT_ID);
      assert.equal(retry.state, 'reconciled');
      assert.equal(revisionReads, 1, 'the retry completes the walk from the prior durable checkpoint');
    } finally {
      clearLease();
      await consumer.stop();
    }
  });

  test('rejects a natural-key response outside the leased account before reconciliation side effects', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    let receiptSubmissions = 0;
    const consumer = createReliableReportingConsumerV1({
      accounts: [
        {
          consumerScope: AUTHENTICATION.consumerScope,
          accountId: ACCOUNT_ID,
          reconciliation: {
            client: {
              async getReportingStatus() {
                return { ...page({ checkpoint: 'wrong-account-checkpoint' }), account_id: 'other-account' };
              },
              async syncReportingReceipts() {
                receiptSubmissions += 1;
                return { status: 'completed', results: [] };
              },
            },
            request: { account: { property_id: 'publisher.example' } },
            expectedPeriods: [],
            inspect: async () => ({ rowCount: 0, controlTotals: [] }),
          },
        },
      ],
      persistence,
      ownerToken: 'buyer-worker-natural-key',
      runOnStart: false,
    });
    await assert.rejects(
      () => consumer.runAccount(ACCOUNT_ID),
      error => error?.code === 'ACCOUNT_SCOPE_MISMATCH'
    );
    assert.equal(receiptSubmissions, 0);
    assert.equal(persistence.cursors.size, 0);
    await consumer.stop();
  });

  test('preserves queued polling turns only for continuously registered scoped accounts', async t => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const started = deferred();
    const release = deferred();
    const turns = [];
    function configured(id, settings, consumerScope = AUTHENTICATION.consumerScope) {
      const client = {
        async getReportingStatus() {
          turns.push(`${settings}/${id}`);
          if (settings === 'first' && id === 'a') {
            started.resolve();
            await release.promise;
          }
          return { ...page({ checkpoint: undefined }), account_id: id };
        },
      };
      return {
        ...account(client),
        accountId: id,
        consumerScope,
        accountGenerationToken: settings,
        reconciliation: { ...account(client).reconciliation, request: { account: { account_id: id } } },
      };
    }
    const refreshed = [
      configured('c', 'second'),
      configured('removed', 'other', 'other.example|buyer-principal-1'),
      configured('b', 'second'),
      configured('a', 'second'),
    ];
    const errors = [];
    const consumer = createReliableReportingConsumerV1({
      accounts: ['a', 'b', 'removed', 'returning', 'c'].map(id => configured(id, 'first')),
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-refresh',
      maxConcurrentAccounts: 1,
      pollIntervalMs: 1000,
      onError: error => errors.push(error),
    });
    t.after(() => consumer.stop());
    consumer.start();
    await started.promise;
    consumer.replaceAccounts(refreshed);
    consumer.replaceAccounts([...refreshed, configured('returning', 'second')]);
    assert.deepEqual(turns, ['first/a']);
    release.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(turns, ['first/a', 'second/b', 'second/c']);
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(turns.slice(3), ['second/c', 'other/removed', 'second/b', 'second/a', 'second/returning']);
    assert.deepEqual(errors, []);
  });

  test('atomically refreshes the buyer account roster without restarting', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const consumer = createReliableReportingConsumerV1({
      accounts: [],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-dynamic-roster',
      runOnStart: false,
    });
    await assert.rejects(() => consumer.runAccount(ACCOUNT_ID), /unknown reporting consumer account/);
    consumer.replaceAccounts([
      account({
        async getReportingStatus() {
          return page({ checkpoint: 'checkpoint-dynamic' });
        },
        async syncReportingReceipts() {
          return { status: 'completed', results: [] };
        },
      }),
    ]);
    assert.equal((await consumer.runAccount(ACCOUNT_ID)).state, 'reconciled');
    consumer.replaceAccounts([]);
    await assert.rejects(() => consumer.runAccount(ACCOUNT_ID), /unknown reporting consumer account/);
    await consumer.stop();
  });

  test('reports the original account generation when a read completes after roster replacement', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    let started;
    let release;
    const readStarted = new Promise(resolve => {
      started = resolve;
    });
    const readGate = new Promise(resolve => {
      release = resolve;
    });
    let readAborted;
    let replacementReads = 0;
    const results = [];
    const original = {
      ...account({
        async getReportingStatus(_request, { signal }) {
          started();
          await readGate;
          readAborted = signal.aborted;
          return page({ checkpoint: 'original-generation' });
        },
        async syncReportingReceipts() {
          return { status: 'completed', results: [] };
        },
      }),
      accountGenerationToken: 'generation-1',
    };
    const replacement = {
      ...account({
        async getReportingStatus() {
          replacementReads += 1;
          return page({ checkpoint: 'replacement-generation' });
        },
        async syncReportingReceipts() {
          return { status: 'completed', results: [] };
        },
      }),
      accountGenerationToken: 'generation-2',
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [original],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-generation-result',
      runOnStart: false,
      onResult(result) {
        results.push(result);
      },
    });
    try {
      const running = consumer.runAccount(ACCOUNT_ID);
      await readStarted;
      consumer.replaceAccounts([replacement]);
      release();
      assert.equal((await running).state, 'reconciled');
      assert.equal(readAborted, false);
      assert.equal(replacementReads, 0);
      assert.equal(results.length, 1);
      assert.equal(results[0].accountGenerationToken, 'generation-1');
    } finally {
      release();
      await consumer.stop();
    }
  });

  test('claims queued account work with the selected generation across roster replacement', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    const claimInputs = [];
    const claim = persistence.workLeases.claim;
    persistence.workLeases.claim = input => {
      claimInputs.push({ ...input });
      return claim(input);
    };
    const holderStarted = deferred();
    const releaseHolder = deferred();
    const holderAccountId = 'slot-holder';
    const queuedAccountId = 'queued-account';
    const configuredAccount = (accountId, accountGenerationToken, client) => ({
      ...account(client),
      accountId,
      ...(accountGenerationToken === undefined ? {} : { accountGenerationToken }),
      reconciliation: {
        ...account(client).reconciliation,
        request: { account: { account_id: accountId } },
      },
    });
    const holder = configuredAccount(holderAccountId, undefined, {
      async getReportingStatus() {
        holderStarted.resolve();
        await releaseHolder.promise;
        return { ...page({ checkpoint: 'holder' }), account_id: holderAccountId };
      },
    });
    const original = configuredAccount(queuedAccountId, 'generation-1', {
      async getReportingStatus() {
        return { ...page({ checkpoint: 'original' }), account_id: queuedAccountId };
      },
    });
    const replacement = configuredAccount(queuedAccountId, 'generation-2', {
      async getReportingStatus() {
        return { ...page({ checkpoint: 'replacement' }), account_id: queuedAccountId };
      },
    });
    const consumer = createReliableReportingConsumerV1({
      accounts: [holder, original],
      persistence,
      ownerToken: 'buyer-worker-generation-claim',
      maxConcurrentAccounts: 1,
      runOnStart: false,
    });
    try {
      const holding = consumer.runAccount(holderAccountId);
      await holderStarted.promise;
      const queued = consumer.runAccount(queuedAccountId);
      consumer.replaceAccounts([holder, replacement]);
      original.accountGenerationToken = 'changed-after-selection';
      releaseHolder.resolve();
      assert.equal((await holding).state, 'reconciled');
      assert.equal((await queued).state, 'reconciled');
      assert.equal((await consumer.runAccount(queuedAccountId)).state, 'reconciled');
      assert.equal(Object.hasOwn(claimInputs[0], 'accountGenerationToken'), false);
      assert.deepEqual(
        claimInputs.map(input => input.accountGenerationToken),
        [undefined, 'generation-1', 'generation-2']
      );
    } finally {
      releaseHolder.resolve();
      await consumer.stop();
    }
  });

  test('reports the original account generation when a read fails after roster replacement', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    let started;
    let release;
    let observed;
    const readStarted = new Promise(resolve => {
      started = resolve;
    });
    const readGate = new Promise(resolve => {
      release = resolve;
    });
    const errorObserved = new Promise(resolve => {
      observed = resolve;
    });
    let readAborted;
    const original = {
      ...account({
        async getReportingStatus(_request, { signal }) {
          started();
          await readGate;
          readAborted = signal.aborted;
          throw new Error('original read failed');
        },
      }),
      accountGenerationToken: 'generation-1',
    };
    const replacement = {
      ...account({
        async getReportingStatus() {
          return page({ checkpoint: 'replacement-generation' });
        },
      }),
      accountGenerationToken: 'generation-2',
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [original],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-generation-error',
      runOnStart: true,
      onError(error, accountId, context) {
        observed({ error, accountId, context });
      },
    });
    try {
      consumer.start();
      await readStarted;
      consumer.replaceAccounts([replacement]);
      release();
      const { error, accountId, context } = await errorObserved;
      assert.equal(error.message, 'original read failed');
      assert.equal(accountId, ACCOUNT_ID);
      assert.equal(context.accountGenerationToken, 'generation-1');
      assert.equal(readAborted, false);
    } finally {
      release();
      await consumer.stop();
    }
  });

  test('drains idle generations once across replacement and account removal', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const client = {
      async getReportingStatus() {
        return page({ checkpoint: 'idle-generation' });
      },
    };
    const generation = token => ({ ...account(client), accountGenerationToken: token });
    const drained = [];
    const consumer = createReliableReportingConsumerV1({
      accounts: [generation('generation-1')],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-idle-drain',
      runOnStart: false,
      onAccountGenerationDrained(token) {
        drained.push(token);
      },
    });
    try {
      consumer.replaceAccounts([generation('generation-2')]);
      assert.deepEqual(drained, ['generation-1']);
      consumer.replaceAccounts([generation('generation-3')]);
      consumer.replaceAccounts([]);
      consumer.replaceAccounts([]);
      assert.deepEqual(drained, ['generation-1', 'generation-2', 'generation-3']);
    } finally {
      await consumer.stop();
    }
  });

  test('drains a retired generation only after its result callback finishes', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const readStarted = deferred();
    const releaseRead = deferred();
    const resultStarted = deferred();
    const releaseResult = deferred();
    const drained = [];
    const original = {
      ...account({
        async getReportingStatus() {
          readStarted.resolve();
          await releaseRead.promise;
          return page({ checkpoint: 'read-before-refresh' });
        },
      }),
      accountGenerationToken: 'generation-1',
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [original],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-result-drain',
      runOnStart: false,
      async onResult(result) {
        assert.equal(result.accountGenerationToken, 'generation-1');
        resultStarted.resolve();
        await releaseResult.promise;
      },
      onAccountGenerationDrained(token) {
        drained.push(token);
      },
    });
    try {
      const running = consumer.runAccount(ACCOUNT_ID);
      await readStarted.promise;
      consumer.replaceAccounts([{ ...original, accountGenerationToken: 'generation-2' }]);
      assert.deepEqual(drained, []);
      releaseRead.resolve();
      await resultStarted.promise;
      assert.deepEqual(drained, []);
      releaseResult.resolve();
      assert.equal((await running).state, 'reconciled');
      assert.deepEqual(drained, ['generation-1']);
    } finally {
      releaseRead.resolve();
      releaseResult.resolve();
      await consumer.stop();
    }
  });

  test('drains a removed account only after its in-flight read and result callback finish', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const readStarted = deferred();
    const releaseRead = deferred();
    const resultStarted = deferred();
    const releaseResult = deferred();
    const drained = [];
    const original = {
      ...account({
        async getReportingStatus() {
          readStarted.resolve();
          await releaseRead.promise;
          return page({ checkpoint: 'removed-account-read' });
        },
      }),
      accountGenerationToken: 'generation-1',
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [original],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-removed-account-drain',
      runOnStart: false,
      async onResult(result) {
        assert.equal(result.accountGenerationToken, 'generation-1');
        resultStarted.resolve();
        await releaseResult.promise;
      },
      onAccountGenerationDrained(token) {
        drained.push(token);
      },
    });
    try {
      const running = consumer.runAccount(ACCOUNT_ID);
      await readStarted.promise;
      consumer.replaceAccounts([]);
      assert.deepEqual(drained, []);
      await assert.rejects(consumer.runAccount(ACCOUNT_ID), /unknown reporting consumer account/);
      releaseRead.resolve();
      await resultStarted.promise;
      assert.deepEqual(drained, []);
      releaseResult.resolve();
      assert.equal((await running).state, 'reconciled');
      consumer.replaceAccounts([]);
      assert.deepEqual(drained, ['generation-1']);
    } finally {
      releaseRead.resolve();
      releaseResult.resolve();
      await consumer.stop();
    }
  });

  test('drains after a terminal error callback and attributes joined work to its starting generation', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const readStarted = deferred();
    const releaseRead = deferred();
    const errorStarted = deferred();
    const releaseError = deferred();
    const drained = [];
    const errors = [];
    const original = {
      ...account({
        async getReportingStatus() {
          readStarted.resolve();
          await releaseRead.promise;
          throw new Error('seller read failed');
        },
      }),
      accountGenerationToken: 'generation-1',
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [original],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-error-drain',
      runOnStart: true,
      async onError(error, _accountId, context) {
        errors.push({ message: error.message, token: context.accountGenerationToken });
        errorStarted.resolve();
        await releaseError.promise;
      },
      onAccountGenerationDrained(token) {
        drained.push(token);
      },
    });
    try {
      const running = consumer.runAccount(ACCOUNT_ID).catch(() => undefined);
      await readStarted.promise;
      consumer.replaceAccounts([{ ...original, accountGenerationToken: 'generation-2' }]);
      consumer.start();
      releaseRead.resolve();
      await errorStarted.promise;
      assert.deepEqual(errors, [{ message: 'seller read failed', token: 'generation-1' }]);
      assert.deepEqual(drained, []);
      releaseError.resolve();
      await consumer.stop();
      await running;
      assert.deepEqual(drained, ['generation-1']);
    } finally {
      releaseRead.resolve();
      releaseError.resolve();
      await consumer.stop();
    }
  });

  test('keeps a generation through an intermediate error followed by success', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    await persistence.changesCheckpointStore.compareAndSet(
      { consumerScope: AUTHENTICATION.consumerScope, accountId: ACCOUNT_ID },
      null,
      'previous-checkpoint'
    );
    const errorStarted = deferred();
    const releaseError = deferred();
    const drained = [];
    const events = [];
    const original = {
      ...account({
        async getReportingStatus(request) {
          if (request.changes_after) throw new Error('incremental read failed');
          return page({ checkpoint: 'recovered-checkpoint' });
        },
      }),
      accountGenerationToken: 'generation-1',
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [original],
      persistence,
      ownerToken: 'buyer-worker-intermediate-drain',
      runOnStart: false,
      async onError(_error, _accountId, context) {
        events.push(`error:${context.accountGenerationToken}`);
        errorStarted.resolve();
        await releaseError.promise;
      },
      onResult(result) {
        events.push(`result:${result.accountGenerationToken}`);
      },
      onAccountGenerationDrained(token) {
        drained.push(token);
      },
    });
    try {
      const running = consumer.runAccount(ACCOUNT_ID, 'reporting.delivery_ready');
      await errorStarted.promise;
      consumer.replaceAccounts([{ ...original, accountGenerationToken: 'generation-2' }]);
      assert.deepEqual(drained, []);
      releaseError.resolve();
      const result = await running;
      assert.equal(result.state, 'reconciled');
      assert.equal(result.cursorRecovered, true);
      assert.deepEqual(events, ['error:generation-1', 'result:generation-1']);
      assert.deepEqual(drained, ['generation-1']);
    } finally {
      releaseError.resolve();
      await consumer.stop();
    }
  });

  test('does not start captured principal-change work after its generation is retired', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const drained = [];
    let secondReads = 0;
    const first = {
      ...account({
        async getReportingStatus() {
          firstStarted.resolve();
          await releaseFirst.promise;
          return page({ checkpoint: 'principal-first' });
        },
      }),
      accountGenerationToken: 'generation-1',
    };
    const second = {
      ...account({
        async getReportingStatus() {
          secondReads += 1;
          return { ...page({ checkpoint: 'principal-second' }), account_id: 'buyer-account-2' };
        },
      }),
      accountId: 'buyer-account-2',
      accountGenerationToken: 'generation-1',
    };
    second.reconciliation = {
      ...second.reconciliation,
      request: { account: { account_id: 'buyer-account-2' } },
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [first, second],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-principal-drain',
      runOnStart: false,
      onAccountGenerationDrained(token) {
        drained.push(token);
      },
    });
    try {
      const handling = consumer.handleAuthenticatedPrincipalChanged(
        {
          notification_type: 'principal.changed',
          idempotency_key: 'principal-refresh-0001',
          reason: 'account_changed',
        },
        AUTHENTICATION
      );
      await firstStarted.promise;
      consumer.replaceAccounts([
        { ...first, accountGenerationToken: 'generation-2' },
        { ...second, accountGenerationToken: 'generation-2' },
      ]);
      assert.deepEqual(drained, []);
      releaseFirst.resolve();
      await handling;
      assert.equal(secondReads, 0);
      assert.deepEqual(drained, ['generation-1']);
    } finally {
      releaseFirst.resolve();
      await consumer.stop();
    }
  });

  test('runs a follow-up reconciliation for a notification received during older work', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    let releaseFirst;
    const firstBlocked = new Promise(resolve => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const consumer = createReliableReportingConsumerV1({
      accounts: [
        account({
          async getReportingStatus() {
            calls += 1;
            if (calls === 1) await firstBlocked;
            return page({
              checkpoint: calls === 1 ? 'checkpoint-before-notification' : 'checkpoint-after-notification',
            });
          },
          async syncReportingReceipts() {
            return { status: 'completed', results: [] };
          },
        }),
      ],
      persistence,
      ownerToken: 'buyer-worker-followup',
      runOnStart: false,
    });
    const older = consumer.runAccount(ACCOUNT_ID);
    await new Promise(resolve => setImmediate(resolve));
    const notified = consumer.handleAuthenticatedNotification(
      {
        notification_type: 'reporting.status_changed',
        account_id: ACCOUNT_ID,
        idempotency_key: 'overlap-notification-0001',
      },
      AUTHENTICATION
    );
    releaseFirst();
    assert.equal((await older).changesCheckpoint, 'checkpoint-before-notification');
    const result = await notified;
    assert.equal(result.state, 'reconciled');
    assert.equal(result.changesCheckpoint, 'checkpoint-after-notification');
    assert.equal(calls, 2);
    assert.equal(
      (
        await consumer.handleAuthenticatedNotification(
          {
            notification_type: 'reporting.status_changed',
            account_id: ACCOUNT_ID,
            idempotency_key: 'overlap-notification-0001',
          },
          AUTHENTICATION
        )
      ).state,
      'duplicate'
    );
    await consumer.stop();
  });

  test('coalesces overlapping work and waits for it during graceful shutdown', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    let release;
    const blocked = new Promise(resolve => {
      release = resolve;
    });
    let calls = 0;
    const client = {
      async getReportingStatus() {
        calls += 1;
        await blocked;
        return page({ checkpoint: 'checkpoint-stop' });
      },
      async syncReportingReceipts() {
        return { status: 'completed', results: [] };
      },
    };
    const consumer = createReliableReportingConsumerV1({
      accounts: [account(client)],
      persistence,
      ownerToken: 'buyer-worker-stop',
      runOnStart: false,
    });
    const first = consumer.runAccount(ACCOUNT_ID);
    const second = consumer.runAccount(ACCOUNT_ID);
    const stopping = consumer.stop();
    await new Promise(resolve => setImmediate(resolve));
    let stopped = false;
    stopping.then(() => {
      stopped = true;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    release();
    assert.strictEqual(await first, await second);
    await stopping;
    assert.equal(calls, 1);
    assert.equal((await consumer.runAccount(ACCOUNT_ID)).state, 'stopping');
  });

  test('aborts an in-flight seller read during graceful shutdown', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    let readStarted;
    const started = new Promise(resolve => {
      readStarted = resolve;
    });
    const consumer = createReliableReportingConsumerV1({
      accounts: [
        account({
          async getReportingStatus(_request, { signal }) {
            readStarted();
            return new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
          },
        }),
      ],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-stop-abort',
      runOnStart: false,
    });
    const running = consumer.runAccount(ACCOUNT_ID);
    await started;
    await consumer.stop();
    assert.equal((await running).state, 'stopping');
  });

  test('fences checkpoint writes when lease renewal stalls past expiry', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/index.js');
    const persistence = memoryPersistence();
    persistence.workLeases.claim = async ({ key, ownerToken }) => ({
      scopeKey: `${key.consumerScope}|${key.accountId}`,
      ownerToken,
      generation: 1,
      expiresAt: new Date(Date.now() + 1_000).toISOString(),
    });
    persistence.workLeases.renew = async () => new Promise(() => {});
    persistence.workLeases.release = async () => false;
    const consumer = createReliableReportingConsumerV1({
      accounts: [
        account({
          async getReportingStatus() {
            await new Promise(resolve => setTimeout(resolve, 1_100));
            return page({ checkpoint: 'checkpoint-after-expired-lease' });
          },
          async syncReportingReceipts() {
            return { status: 'completed', results: [] };
          },
        }),
      ],
      persistence,
      ownerToken: 'buyer-worker-stalled-renewal',
      leaseMilliseconds: 1_000,
      runOnStart: false,
    });
    const result = await consumer.runAccount(ACCOUNT_ID);
    assert.equal(result.state, 'lease_lost');
    assert.equal(persistence.cursors.size, 0, 'expired ownership cannot advance the durable cursor');
    await consumer.stop();
  });

  for (const runOnStart of [true, false]) {
    test(`reports ${runOnStart ? 'startup' : 'poll'} failures without an observer or sensitive error text`, async () => {
      const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/consumer/index.js');
      const warnings = [];
      const originalWarn = console.warn;
      let observed;
      const warning = new Promise(resolve => {
        observed = resolve;
      });
      let timeout;
      console.warn = (...args) => {
        warnings.push(args);
        observed();
      };
      const consumer = createReliableReportingConsumerV1({
        accounts: [
          account({
            async getReportingStatus() {
              throw new Error('Bearer private-token');
            },
          }),
        ],
        persistence: memoryPersistence(),
        ownerToken: `buyer-worker-${runOnStart ? 'startup' : 'poll'}`,
        pollIntervalMs: 1_000,
        runOnStart,
      });
      try {
        consumer.start();
        await Promise.race([
          warning,
          new Promise((_resolve, reject) => {
            timeout = setTimeout(() => reject(new Error('missing warning')), 2_500);
          }),
        ]);
        assert.equal(warnings[0][0], '[adcp/reporting] buyer consumer failure');
        assert.deepEqual(warnings[0][1], {
          consumerScope: AUTHENTICATION.consumerScope,
          accountId: ACCOUNT_ID,
          reason: runOnStart ? 'startup' : 'poll',
          source: 'background',
        });
        assert.doesNotMatch(JSON.stringify(warnings), /private-token/);
      } finally {
        clearTimeout(timeout);
        console.warn = originalWarn;
        await consumer.stop();
      }
    });
  }

  for (const observerFails of [false, true]) {
    test(`a throwing result hook exposes only safe context${observerFails ? ' when error observer fails' : ''}`, async () => {
      const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/consumer/index.js');
      const warnings = [];
      const contexts = [];
      const originalWarn = console.warn;
      console.warn = (...args) => warnings.push(args);
      const consumer = createReliableReportingConsumerV1({
        accounts: [
          account({
            async getReportingStatus() {
              return page({ checkpoint: 'private-checkpoint' });
            },
            async syncReportingReceipts() {
              return { status: 'completed', results: [] };
            },
          }),
        ],
        persistence: memoryPersistence(),
        ownerToken: `buyer-hook-${observerFails ? 'failed' : 'missing'}`,
        runOnStart: false,
        onResult() {
          throw new Error('Bearer private-token');
        },
        ...(observerFails
          ? {
              onError(_error, _accountId, context) {
                contexts.push(context);
                throw new Error('observer private-token');
              },
            }
          : {}),
      });
      try {
        assert.equal((await consumer.runAccount(ACCOUNT_ID)).state, 'reconciled');
        assert.deepEqual(
          contexts,
          observerFails
            ? [
                {
                  consumerScope: AUTHENTICATION.consumerScope,
                  accountId: ACCOUNT_ID,
                  reason: 'manual',
                },
              ]
            : []
        );
        assert.deepEqual(warnings, [
          [
            '[adcp/reporting] buyer consumer failure',
            {
              consumerScope: AUTHENTICATION.consumerScope,
              accountId: ACCOUNT_ID,
              reason: 'manual',
              source: observerFails ? 'observer' : 'background',
            },
          ],
        ]);
        assert.doesNotMatch(JSON.stringify(warnings), /private-token|private-checkpoint|reconciliation/);
      } finally {
        console.warn = originalWarn;
        await consumer.stop();
      }
    });
  }

  test('error observers distinguish sellers sharing an account ID', async () => {
    const { createReliableReportingConsumerV1 } = require('../../dist/lib/reporting/consumer/index.js');
    const contexts = [];
    const seenErrors = [];
    let observed;
    const done = new Promise(resolve => {
      observed = resolve;
    });
    const broken = () =>
      account({
        async getReportingStatus() {
          throw new Error('seller read failed');
        },
      });
    const first = broken();
    const second = { ...broken(), consumerScope: 'other-seller.example|buyer-principal-1' };
    const consumer = createReliableReportingConsumerV1({
      accounts: [first, second],
      persistence: memoryPersistence(),
      ownerToken: 'buyer-worker-two-sellers',
      onError(error, accountId, context) {
        seenErrors.push({ message: error.message, accountId });
        contexts.push(context);
        if (contexts.length === 2) observed();
      },
    });
    let timeout;
    try {
      consumer.start();
      await Promise.race([
        done,
        new Promise((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('missing two error contexts')), 2_500);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
      await consumer.stop();
    }
    assert.deepEqual(seenErrors, [
      { message: 'seller read failed', accountId: ACCOUNT_ID },
      { message: 'seller read failed', accountId: ACCOUNT_ID },
    ]);
    assert.deepEqual(
      contexts.map(context => context.consumerScope).sort(),
      [first.consumerScope, second.consumerScope].sort()
    );
    assert.ok(contexts.every(context => context.reason === 'startup' && context.accountId === ACCOUNT_ID));
  });
});
