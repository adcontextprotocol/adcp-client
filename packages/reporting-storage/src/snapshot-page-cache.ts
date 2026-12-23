import type { ReportingLedgerSnapshotV1 } from '@adcp/sdk/reporting/ledger';

export type HeldSnapshot = { snapshot: ReportingLedgerSnapshotV1; retainedBytes: number };

type Entry = HeldSnapshot & { idle: NodeJS.Timeout };

type SharedRead = { held: Promise<HeldSnapshot>; abandoned: AbortController; interested: number };

export class SnapshotPageCache {
  private readonly entries = new Map<string, Entry>();
  private readonly loading = new Map<string, SharedRead>();
  private retainedBytes = 0;

  constructor(
    private readonly maxRetainedBytes: number,
    private readonly idleMilliseconds: number
  ) {}

  async load(
    key: string,
    read: (abandoned: AbortSignal) => Promise<HeldSnapshot>,
    signal?: AbortSignal
  ): Promise<ReportingLedgerSnapshotV1> {
    signal?.throwIfAborted();
    const entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
      entry.idle.refresh();
      return entry.snapshot;
    }
    const shared = this.loading.get(key) ?? this.startRead(key, read);
    shared.interested++;
    try {
      return (await untilAborted(shared.held, signal)).snapshot;
    } catch (error) {
      if (signal?.aborted && --shared.interested === 0) shared.abandoned.abort(signal.reason);
      throw error;
    }
  }

  private startRead(key: string, read: (abandoned: AbortSignal) => Promise<HeldSnapshot>): SharedRead {
    const abandoned = new AbortController();
    const held = read(abandoned.signal).then(held => {
      this.hold(key, held);
      return held;
    });
    const shared = { held, abandoned, interested: 0 };
    this.loading.set(key, shared);
    const forget = () => this.loading.delete(key);
    held.then(forget, forget);
    return shared;
  }

  hold(key: string, held: HeldSnapshot): void {
    this.drop(key);
    for (const oldest of this.entries.keys()) {
      if (this.retainedBytes + held.retainedBytes <= this.maxRetainedBytes) break;
      this.drop(oldest);
    }
    this.entries.set(key, { ...held, idle: setTimeout(() => this.drop(key), this.idleMilliseconds).unref() });
    this.retainedBytes += held.retainedBytes;
  }

  drop(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    clearTimeout(entry.idle);
    this.entries.delete(key);
    this.retainedBytes -= entry.retainedBytes;
  }
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const leave = () => reject(signal.reason);
    signal.addEventListener('abort', leave, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave));
  });
}

export const snapshotPages = new SnapshotPageCache(192 * 1024 * 1024, 60_000);

const poolIdentities = new WeakMap<object, number>();
let nextPoolIdentity = 0;

export function snapshotPageKey(pool: object, accountId: string, snapshotId: string): string {
  let identity = poolIdentities.get(pool);
  if (identity === undefined) {
    identity = nextPoolIdentity++;
    poolIdentities.set(pool, identity);
  }
  return JSON.stringify([identity, accountId, snapshotId]);
}
