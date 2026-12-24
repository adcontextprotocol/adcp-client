export class ReportingLedgerSnapshotBusyError extends Error {
  constructor() {
    super('Reporting ledger is busy with other snapshots');
    this.name = 'ReportingLedgerSnapshotBusyError';
  }
}

export class SnapshotWorkBudget {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private concurrent: number,
    private readonly waitMilliseconds: number
  ) {}

  allow(concurrent: number): void {
    this.concurrent = concurrent;
    this.admitWaiting();
  }

  async run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      return await work();
    } finally {
      this.running--;
      this.admitWaiting();
    }
  }

  private acquire(signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.running < this.concurrent) {
      this.running++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const stopWaiting = () => {
        clearTimeout(deadline);
        signal?.removeEventListener('abort', leave);
      };
      const start = () => {
        stopWaiting();
        resolve();
      };
      const giveUp = (reason: unknown) => {
        stopWaiting();
        this.waiting.splice(this.waiting.indexOf(start), 1);
        reject(reason);
      };
      const leave = () => giveUp(signal?.reason);
      const deadline = setTimeout(() => giveUp(new ReportingLedgerSnapshotBusyError()), this.waitMilliseconds);
      signal?.addEventListener('abort', leave, { once: true });
      this.waiting.push(start);
    });
  }

  private admitWaiting(): void {
    while (this.running < this.concurrent && this.waiting.length) {
      this.running++;
      this.waiting.shift()!();
    }
  }
}

export const snapshotWork = new SnapshotWorkBudget(1, 10_000);

export function setReportingSnapshotConcurrency(concurrent: number): void {
  if (!Number.isSafeInteger(concurrent) || concurrent < 1) {
    throw new RangeError('Reporting snapshot concurrency must be a positive integer');
  }
  snapshotWork.allow(concurrent);
}
