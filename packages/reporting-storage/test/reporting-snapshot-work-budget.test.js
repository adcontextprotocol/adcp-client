const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const { setImmediate: turn } = require('node:timers/promises');

const { SnapshotWorkBudget, snapshotWork } = require('../dist/snapshot-work-budget.js');
const { setReportingSnapshotConcurrency } = require('../dist/index.js');

function held() {
  let finish;
  let fail;
  const done = new Promise((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { done, finish, fail };
}

function startedOn(budget, items, started, signals = []) {
  return items.map((item, index) =>
    budget.run(() => {
      started.push(index);
      return item.done;
    }, signals[index])
  );
}

describe('the snapshot work budget', () => {
  test('runs a bounded number at once and starts waiting work in arrival order', async () => {
    const budget = new SnapshotWorkBudget(2, 60_000);
    const started = [];
    const work = [held(), held(), held(), held()];
    const runs = startedOn(budget, work, started);
    await turn();
    assert.deepEqual(started, [0, 1]);

    work[1].finish();
    await runs[1];
    await turn();
    assert.deepEqual(started, [0, 1, 2]);

    work[0].finish();
    await runs[0];
    await turn();
    assert.deepEqual(started, [0, 1, 2, 3]);

    work[2].finish();
    work[3].finish();
    await Promise.all(runs);
  });

  test('refuses work that waits past the deadline without running it or losing a slot', async () => {
    const budget = new SnapshotWorkBudget(1, 20);
    const first = held();
    const running = budget.run(() => first.done);
    let ran = false;

    await assert.rejects(
      budget.run(async () => {
        ran = true;
      }),
      { name: 'ReportingLedgerSnapshotBusyError' }
    );
    assert.equal(ran, false);

    first.finish();
    await running;
    assert.equal(await budget.run(async () => 'next'), 'next');
  });

  test('frees the slot of work that fails', async () => {
    const budget = new SnapshotWorkBudget(1, 60_000);
    const first = held();
    const failing = budget.run(() => first.done);
    const waiting = budget.run(async () => 'next');

    first.fail(new Error('the database went away'));
    await assert.rejects(failing, /the database went away/);
    assert.equal(await waiting, 'next');
  });

  test('drops a waiting caller that leaves at once and never runs its work', async () => {
    const budget = new SnapshotWorkBudget(1, 60_000);
    const started = [];
    const work = [held(), held(), held()];
    const leaving = new AbortController();
    const runs = startedOn(budget, work, started, [undefined, leaving.signal]);
    const gone = new Error('the caller went away');

    leaving.abort(gone);
    await assert.rejects(runs[1], error => error === gone);
    assert.deepEqual(started, [0]);

    work[0].finish();
    await runs[0];
    await turn();
    assert.deepEqual(started, [0, 2]);
    work[2].finish();
    await runs[2];
  });

  test('runs nothing for a caller that has already left', async () => {
    const budget = new SnapshotWorkBudget(1, 60_000);
    const gone = new Error('the caller went away');
    let ran = false;

    await assert.rejects(
      budget.run(async () => {
        ran = true;
      }, AbortSignal.abort(gone)),
      error => error === gone
    );
    assert.equal(ran, false);
    assert.equal(await budget.run(async () => 'next'), 'next');
  });

  test('builds one snapshot at a time until a host allows more', async t => {
    t.after(() => setReportingSnapshotConcurrency(1));
    const started = [];
    const work = [held(), held(), held()];
    const runs = startedOn(snapshotWork, work, started);
    await turn();
    assert.deepEqual(started, [0]);

    setReportingSnapshotConcurrency(3);
    await turn();
    assert.deepEqual(started, [0, 1, 2]);
    for (const item of work) item.finish();
    await Promise.all(runs);

    for (const invalid of [0, -1, 1.5, Number.NaN, '2', undefined]) {
      assert.throws(() => setReportingSnapshotConcurrency(invalid), RangeError, String(invalid));
    }
  });
});
