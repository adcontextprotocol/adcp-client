import { randomUUID } from 'node:crypto';

export interface ReportingCommitOriginV1 {
  readonly namespace: string;
  readonly consumerScope: string;
  readonly scopeKey: string;
  readonly accountId: string;
  readonly ownerToken: string;
  readonly generation: number;
  readonly accountGenerationToken: string;
  readonly readDeadline: number;
  readonly settlementDeadline: number;
}

export type ReportingCommitSettlementV1 =
  | { readonly state: 'terminal'; readonly outcome: 'committed' | 'rolled_back' | 'unknown'; readonly proof: string }
  | { readonly state: 'excluded'; readonly proof: string }
  | { readonly state: 'unresolved'; readonly operationId: string };

export interface ReportingCommitSubmissionV1<T> {
  readonly result: Promise<T>;
  settle(): Promise<ReportingCommitSettlementV1>;
}

export interface ReportingCommitHandleV1 {
  readonly origin: ReportingCommitOriginV1;
  readonly signal: AbortSignal;
  run<T>(
    operationId: string,
    submit: (
      commit: ReportingCommitHandleV1
    ) => ReportingCommitSubmissionV1<T> | Promise<ReportingCommitSubmissionV1<T>>
  ): Promise<T>;
}

export interface ReportingCommitRegistrationV1 {
  readonly operationId: string;
  readonly parentOperationId?: string;
  readonly kind: 'invocation' | 'effect';
}

export interface ReportingCommitStoreV1 {
  readonly durability: 'durable';
  begin(origin: ReportingCommitOriginV1): Promise<void>;
  register(origin: ReportingCommitOriginV1, operation: ReportingCommitRegistrationV1): Promise<void>;
  recordSettlement(
    origin: ReportingCommitOriginV1,
    operationId: string,
    settlement: ReportingCommitSettlementV1
  ): Promise<void>;
  completeInvocation(origin: ReportingCommitOriginV1, operationId: string): Promise<void>;
  complete(origin: ReportingCommitOriginV1): Promise<void>;
}

export interface ReportingCommitCoordinationV1 {
  readonly namespace: string;
  readonly store: ReportingCommitStoreV1;
}

export class ReportingCommitCoordinationError extends Error {
  readonly code = 'REPORTING_COMMIT_UNCONFIRMED';
  constructor(message: string) {
    super(message);
    this.name = 'ReportingCommitCoordinationError';
  }
}

const executions = new WeakMap<object, ReportingCommitExecution>();

export function bindReportingCommitExecution(client: object, execution: ReportingCommitExecution): void {
  executions.set(client, execution);
}

export function reportingCommitExecution(client: object): ReportingCommitExecution | undefined {
  return executions.get(client);
}

export class ReportingCommitExecution {
  readonly origin: ReportingCommitOriginV1;
  private readonly controller = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly operationIds = new Set<string>();
  private readonly children = new Map<string, Set<Promise<unknown>>>();
  private readonly emptyReservations = new Set<string>();
  private readonly optionalReads = new WeakSet<AbortSignal>();
  private readonly deadlineTimer: ReturnType<typeof setTimeout>;
  private closed = false;
  private unresolved = false;
  private unknownOutcome = false;
  private interrupted = false;
  private begun = false;
  private completed = false;
  private completionAttempt: Promise<void> | undefined;

  constructor(
    origin: ReportingCommitOriginV1,
    private readonly store: ReportingCommitStoreV1,
    private readonly assertAuthority: () => void,
    private readonly acceptsReads: () => boolean,
    private readonly leaseSignal: AbortSignal,
    private readonly joinRenewal: () => Promise<void> = async () => {}
  ) {
    this.origin = Object.freeze({ ...origin });
    leaseSignal.addEventListener('abort', this.onLeaseLost, { once: true });
    this.deadlineTimer = setTimeout(
      () => {
        this.closed = true;
        this.controller.abort(new ReportingCommitCoordinationError('The original settlement deadline expired'));
      },
      Math.max(0, origin.settlementDeadline - Date.now())
    );
    this.deadlineTimer.unref?.();
  }

  private readonly onLeaseLost = (): void => {
    this.closed = true;
    this.controller.abort(this.leaseSignal.reason);
  };

  async begin(): Promise<void> {
    this.assertSubmission();
    await this.store.begin(this.origin);
    this.begun = true;
    this.assertSubmission();
  }

  private assertSubmission(): void {
    this.assertAuthority();
    if (this.controller.signal.aborted || Date.now() >= this.origin.settlementDeadline) {
      throw new ReportingCommitCoordinationError('The original execution cannot submit effects');
    }
  }

  private assertRead(): void {
    this.assertSubmission();
    if (this.closed || !this.acceptsReads() || Date.now() >= this.origin.readDeadline) {
      throw new ReportingCommitCoordinationError('Read and root registration is closed');
    }
  }

  private track<T>(work: Promise<T>, parentOperationId?: string): Promise<T> {
    this.pending.add(work);
    if (parentOperationId) {
      const children = this.children.get(parentOperationId) ?? new Set<Promise<unknown>>();
      children.add(work);
      this.children.set(parentOperationId, children);
    }
    void work.then(
      () => this.pending.delete(work),
      () => this.pending.delete(work)
    );
    return work;
  }

  private async joinChildren(operationId: string): Promise<void> {
    const children = this.children.get(operationId);
    if (children) await Promise.allSettled([...children]);
    this.children.delete(operationId);
  }

  private async record(operationId: string, settlement: ReportingCommitSettlementV1): Promise<void> {
    if (settlement.state === 'unresolved') this.unresolved = true;
    if (settlement.state === 'terminal' && settlement.outcome === 'unknown') this.unknownOutcome = true;
    try {
      await this.store.recordSettlement(this.origin, operationId, settlement);
    } catch (error) {
      this.unresolved = true;
      throw error;
    }
  }

  private async register(operation: ReportingCommitRegistrationV1): Promise<void> {
    if (!this.begun || this.operationIds.has(operation.operationId) || !operation.operationId.trim()) {
      throw new ReportingCommitCoordinationError('Operation registration requires a unique nonempty ID');
    }
    this.operationIds.add(operation.operationId);
    try {
      await this.store.register(this.origin, Object.freeze({ ...operation }));
    } catch (error) {
      this.unresolved = true;
      throw error;
    }
  }

  private handle(parentOperationId: string, accepts: () => void): ReportingCommitHandleV1 {
    return Object.freeze({
      origin: this.origin,
      signal: this.controller.signal,
      run: <T>(
        operationId: string,
        submit: (
          commit: ReportingCommitHandleV1
        ) => ReportingCommitSubmissionV1<T> | Promise<ReportingCommitSubmissionV1<T>>
      ): Promise<T> => {
        accepts();
        this.assertSubmission();
        return this.track(this.effect(operationId, parentOperationId, submit), parentOperationId);
      },
    });
  }

  private async effect<T>(
    operationId: string,
    parentOperationId: string,
    submit: (
      commit: ReportingCommitHandleV1
    ) => ReportingCommitSubmissionV1<T> | Promise<ReportingCommitSubmissionV1<T>>
  ): Promise<T> {
    await this.register({ operationId, parentOperationId, kind: 'effect' });
    let recorded = false;
    let open = true;
    try {
      this.assertSubmission();
      const nested = this.handle(operationId, () => {
        if (!open) throw new ReportingCommitCoordinationError('Parent effect registration is closed');
      });
      const submission = await submit(nested);
      const [result, settled] = await Promise.allSettled([
        submission.result,
        Promise.resolve().then(() => submission.settle()),
      ]);
      open = false;
      await this.joinChildren(operationId);
      let evidence: ReportingCommitSettlementV1 = { state: 'unresolved', operationId };
      if (settled.status === 'fulfilled') {
        const value = settled.value;
        if (
          value &&
          ((value.state === 'terminal' &&
            ['committed', 'rolled_back', 'unknown'].includes(value.outcome) &&
            value.proof?.trim()) ||
            (value.state === 'excluded' && value.proof?.trim()) ||
            (value.state === 'unresolved' && value.operationId === operationId))
        )
          evidence = Object.freeze({ ...value });
      }
      await this.record(operationId, evidence);
      recorded = true;
      if (evidence.state !== 'terminal' || evidence.outcome !== 'committed') {
        throw new ReportingCommitCoordinationError(`Operation ${operationId} did not confirm a commit`);
      }
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    } catch (error) {
      open = false;
      if (!recorded) await this.record(operationId, { state: 'unresolved', operationId }).catch(() => undefined);
      this.interrupted = true;
      throw error;
    } finally {
      open = false;
      await this.joinChildren(operationId);
    }
  }

  reserveEmpty(key: string): void {
    this.assertRead();
    this.emptyReservations.add(key);
  }

  optionalReadSignal(signal: AbortSignal): AbortSignal {
    this.optionalReads.add(signal);
    return signal;
  }

  isOptionalRead(signal?: AbortSignal): boolean {
    return signal !== undefined && this.optionalReads.has(signal);
  }

  invoke<T>(
    signal: AbortSignal | undefined,
    call: (commit: ReportingCommitHandleV1, signal: AbortSignal) => Promise<T>,
    emptyKeys?: readonly string[],
    finalization = false,
    optionalRead = false
  ): Promise<T> {
    if (finalization) {
      this.assertSettled();
      if (!this.acceptsReads()) throw new ReportingCommitCoordinationError('Execution admission is closed');
    } else if (emptyKeys) {
      this.assertSubmission();
      if (this.closed || !emptyKeys.length || emptyKeys.some(key => !this.emptyReservations.has(key))) {
        throw new ReportingCommitCoordinationError('Empty work was not accepted before the read cutoff');
      }
      for (const key of emptyKeys) this.emptyReservations.delete(key);
    } else this.assertRead();
    const deadline = emptyKeys || finalization ? this.origin.settlementDeadline : this.origin.readDeadline;
    const cutoff = new AbortController();
    const timer = setTimeout(
      () => cutoff.abort(new ReportingCommitCoordinationError('Invocation deadline expired')),
      Math.max(0, deadline - Date.now())
    );
    timer.unref?.();
    const callSignal = AbortSignal.any([this.controller.signal, cutoff.signal, ...(signal ? [signal] : [])]);
    const operationId = `invocation:${randomUUID()}`;
    let open = true;
    const abort = () => {
      open = false;
      if (!optionalRead) this.interrupted = true;
    };
    callSignal.addEventListener('abort', abort, { once: true });
    if (callSignal.aborted) abort();
    const handle = this.handle(operationId, () => {
      if (!open || finalization) throw new ReportingCommitCoordinationError('Invocation registration is closed');
      if (!emptyKeys) this.assertRead();
    });
    const work = (async () => {
      let registered = false;
      let failed = false;
      try {
        await this.register({ operationId, kind: 'invocation' });
        registered = true;
        this.assertSubmission();
        if (!emptyKeys && !finalization) this.assertRead();
        if (finalization && !this.acceptsReads())
          throw new ReportingCommitCoordinationError('Execution admission is closed');
        if (!open) throw new ReportingCommitCoordinationError('Invocation was cancelled before dispatch');
        return await call(handle, callSignal);
      } catch (error) {
        failed = true;
        if (finalization) this.unresolved = true;
        throw error;
      } finally {
        open = false;
        clearTimeout(timer);
        callSignal.removeEventListener('abort', abort);
        await this.joinChildren(operationId);
        if (finalization && (failed || callSignal.aborted)) {
          this.unresolved = true;
        } else if (registered) {
          try {
            await this.store.completeInvocation(this.origin, operationId);
          } catch (error) {
            this.unresolved = true;
            if (!failed) throw error;
          }
        }
      }
    })();
    return this.track(work);
  }

  finalize<T>(signal: AbortSignal | undefined, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.invoke(signal, (_commit, callSignal) => call(callSignal), undefined, true);
  }

  async drain(): Promise<void> {
    this.closed = true;
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    await this.joinRenewal();
  }

  assertSettled(): void {
    this.assertSubmission();
    if (this.pending.size || this.unresolved || this.unknownOutcome || this.interrupted) {
      throw new ReportingCommitCoordinationError('Accepted work has not established a successful settlement barrier');
    }
  }

  async complete(): Promise<boolean> {
    await this.drain();
    if (
      !this.begun ||
      this.unresolved ||
      this.unknownOutcome ||
      this.controller.signal.aborted ||
      Date.now() >= this.origin.settlementDeadline
    ) {
      return false;
    }
    this.assertAuthority();
    this.completionAttempt ??= Promise.resolve().then(() => this.store.complete(this.origin));
    await this.completionAttempt;
    this.assertAuthority();
    if (this.controller.signal.aborted || Date.now() >= this.origin.settlementDeadline) return false;
    this.completed = true;
    return true;
  }

  dispose(): void {
    clearTimeout(this.deadlineTimer);
    this.leaseSignal.removeEventListener('abort', this.onLeaseLost);
    if (!this.completed) this.controller.abort(new ReportingCommitCoordinationError('Execution remains blocked'));
  }
}
