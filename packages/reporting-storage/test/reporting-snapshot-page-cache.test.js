'use strict';

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { SnapshotPageCache } = require('../dist/snapshot-page-cache.js');

describe('held reporting status snapshots', () => {
  const reader = cache => {
    const reads = [];
    const load = (key, retainedBytes) =>
      cache.load(key, async () => {
        reads.push(key);
        return { snapshot: { snapshotId: key }, retainedBytes };
      });
    return { reads, load };
  };

  test('keeps the most recently paged snapshots within the byte limit', async () => {
    const { reads, load } = reader(new SnapshotPageCache(100, 60_000));
    await load('first', 40);
    await load('second', 40);
    await load('first', 40);
    await load('third', 40);
    await load('first', 40);
    assert.deepEqual(reads, ['first', 'second', 'third']);
    await load('second', 40);
    assert.deepEqual(reads, ['first', 'second', 'third', 'second']);
  });

  test('holds one snapshot larger than the byte limit, alone', async () => {
    const { reads, load } = reader(new SnapshotPageCache(100, 60_000));
    await load('held', 60);
    await load('oversized', 101);
    await load('oversized', 101);
    assert.deepEqual(reads, ['held', 'oversized']);
    await load('held', 60);
    await load('oversized', 101);
    assert.deepEqual(reads, ['held', 'oversized', 'held', 'oversized']);
  });

  test('releases a snapshot that nobody pages', async () => {
    const { reads, load } = reader(new SnapshotPageCache(100, 20));
    await load('idle', 10);
    await delay(60);
    await load('idle', 10);
    assert.deepEqual(reads, ['idle', 'idle']);
  });

  test('reads a snapshot once for pages that ask at the same time', async () => {
    const { reads, load } = reader(new SnapshotPageCache(100, 60_000));
    const [first, second] = await Promise.all([load('shared', 10), load('shared', 10)]);
    assert.equal(first, second);
    assert.deepEqual(reads, ['shared']);
  });

  function heldLoad() {
    const signals = [];
    let finish;
    const read = abandoned =>
      new Promise((resolve, reject) => {
        signals.push(abandoned);
        abandoned.addEventListener('abort', () => reject(abandoned.reason));
        finish = () => resolve({ snapshot: { snapshotId: 'shared' }, retainedBytes: 1 });
      });
    return { signals, read, finish: () => finish() };
  }

  test('keeps a shared read going for the callers that stay', async () => {
    const cache = new SnapshotPageCache(100, 60_000);
    const { signals, read, finish } = heldLoad();
    const leaving = new AbortController();
    const gone = new Error('the caller went away');
    const left = cache.load('shared', read, leaving.signal);
    const stayed = cache.load('shared', read, new AbortController().signal);

    leaving.abort(gone);
    await assert.rejects(left, error => error === gone);
    assert.equal(signals[0].aborted, false);
    finish();
    assert.equal((await stayed).snapshotId, 'shared');
    assert.equal(signals.length, 1);
  });

  test('abandons a read that every caller left, and reads again for the next one', async () => {
    const cache = new SnapshotPageCache(100, 60_000);
    const { signals, read, finish } = heldLoad();
    const callers = [new AbortController(), new AbortController()];
    const loads = callers.map(caller => cache.load('shared', read, caller.signal));

    for (const caller of callers) caller.abort(new Error('the caller went away'));
    await Promise.all(loads.map(load => assert.rejects(load, /the caller went away/)));
    assert.equal(signals[0].aborted, true);

    const next = cache.load('shared', read);
    finish();
    assert.equal((await next).snapshotId, 'shared');
    assert.equal(signals.length, 2);
  });

  test('reads again after a failed read', async () => {
    const cache = new SnapshotPageCache(100, 60_000);
    await assert.rejects(
      () =>
        cache.load('broken', async () => {
          throw new Error('unreadable');
        }),
      /unreadable/
    );
    const snapshot = await cache.load('broken', async () => ({ snapshot: { snapshotId: 'broken' }, retainedBytes: 1 }));
    assert.equal(snapshot.snapshotId, 'broken');
  });
});
