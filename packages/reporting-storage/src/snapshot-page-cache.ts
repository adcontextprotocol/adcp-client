import type { ReportingLedgerSnapshotV1 } from '@adcp/sdk/reporting/ledger';

export type HeldSnapshot = { snapshot: ReportingLedgerSnapshotV1; retainedBytes: number };

type Entry = HeldSnapshot & { idle: NodeJS.Timeout };

export class SnapshotPageCache {
  private readonly entries = new Map<string, Entry>();
  private readonly loading = new Map<string, Promise<HeldSnapshot>>();
  private retainedBytes = 0;

  constructor(
    private readonly maxRetainedBytes: number,
    private readonly idleMilliseconds: number
  ) {}

  async load(key: string, read: () => Promise<HeldSnapshot>): Promise<ReportingLedgerSnapshotV1> {
    const entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
      entry.idle.refresh();
      return entry.snapshot;
    }
    let pending = this.loading.get(key);
    if (!pending) {
      pending = read()
        .then(held => {
          this.hold(key, held);
          return held;
        })
        .finally(() => this.loading.delete(key));
      this.loading.set(key, pending);
    }
    return (await pending).snapshot;
  }

  hold(key: string, held: HeldSnapshot): void {
    this.drop(key);
    if (held.retainedBytes > this.maxRetainedBytes) return;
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
