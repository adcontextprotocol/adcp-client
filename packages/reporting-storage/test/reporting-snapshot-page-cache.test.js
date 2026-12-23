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

  test('never holds a snapshot larger than the byte limit', async () => {
    const { reads, load } = reader(new SnapshotPageCache(100, 60_000));
    await load('held', 60);
    await load('oversized', 101);
    await load('oversized', 101);
    await load('held', 60);
    assert.deepEqual(reads, ['held', 'oversized', 'oversized']);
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
