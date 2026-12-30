/**
 * Keeps other advertisers' accounts out of storyboard evidence.
 *
 * A seller that ignores a filter can return production accounts. Validations
 * run against the full response; this pass runs on what the runner reports.
 *
 * Spec: runner-output-contract.yaml > account_evidence (DR-0041).
 */
import { isPlainObject } from './account-fixtures';
import { resolvePath } from './path';
import { accountIdOf, type SandboxAccountGuard } from './sandbox-account-guard';
import type { StoryboardContext, StoryboardResult, StoryboardStepResult, ValidationResult } from './types';

const OMITTED = '[omitted: from an account outside this run]';
/** All that is reported about an account the run named or tried to open but could not confirm. */
const REDUCED_KEYS = ['account_id', 'action', 'sandbox', 'status'];

function reduceAccount(account: Record<string, unknown>): Record<string, unknown> {
  const reduced: Record<string, unknown> = {};
  for (const key of REDUCED_KEYS) if (account[key] !== undefined) reduced[key] = account[key];
  if (!Array.isArray(account.errors)) return reduced;
  return { ...reduced, errors: account.errors.filter(isPlainObject).map(error => ({ code: error.code })) };
}

/** Class instances such as `Date` carry no account records and would not survive a copy. */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Copies only what it changes: the runner keys some state by object identity. */
class EvidenceRedactor {
  private readonly foreignText: ReadonlySet<string>;
  private readonly foreignPattern: RegExp | undefined;
  /** Fields of the current step that lost a record. `''` means the response itself was one. */
  private omittedFrom = new Set<string>();

  constructor(private readonly guard: SandboxAccountGuard) {
    this.foreignText = guard.foreignAccountText();
    // A shorter value is only replaced when it is the whole string.
    const searchable = [...this.foreignText].filter(text => text.length > 3).sort((a, b) => b.length - a.length);
    if (searchable.length > 0) {
      const alternatives = searchable.map(text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
      this.foreignPattern = new RegExp(`(?<![\\w-])(?:${alternatives})(?![\\w-])`, 'g');
    }
  }

  value(value: unknown, key?: string): unknown {
    if (typeof value === 'string') return this.text(value);
    if (Array.isArray(value)) return this.items(value, key ?? '').kept;
    if (!isRecord(value)) return value;
    const own = this.omission(value);
    if (own) {
      this.omittedFrom.add('');
      return { omitted: { [own]: 1 } };
    }
    if ((key === 'accounts' || key === 'account') && this.isReduced(value)) return reduceAccount(value);
    let changed = false;
    const result: Record<string, unknown> = {};
    for (const [name, item] of Object.entries(value)) {
      if (Array.isArray(item)) {
        const { kept, omitted } = this.items(item, name);
        result[name] = kept;
        if (Object.keys(omitted).length > 0) {
          result[`${name}_omitted`] = omitted;
          this.omittedFrom.add(name);
        }
      } else {
        result[name] = this.value(item, name);
      }
      changed ||= result[name] !== item;
    }
    return changed ? result : value;
  }

  /** An account the run named or tried to open. A result row without an ID can't have been confirmed. */
  private isReduced(record: Record<string, unknown>): boolean {
    const id = accountIdOf(record.account_id);
    if (id !== undefined) return this.guard.evidenceFor(id) === 'reduced';
    return record.action !== undefined && record.account === undefined;
  }

  /** The run's own context. It holds captured values, so it is not a record even when it has an `account_id`. */
  context(context: StoryboardContext): StoryboardContext {
    return Object.fromEntries(
      Object.entries(context).map(([key, item]) => [
        key,
        this.guard.isForeignCapture(key) ? OMITTED : this.value(item, key),
      ])
    );
  }

  private items(list: unknown[], name: string): { kept: unknown[]; omitted: Record<string, number> } {
    const omitted: Record<string, number> = {};
    const kept = list.flatMap(entry => {
      const reason = this.itemOmission(entry, name);
      if (reason === undefined) return [this.value(entry, name)];
      omitted[reason] = (omitted[reason] ?? 0) + 1;
      return [];
    });
    const same = kept.length === list.length && kept.every((entry, index) => entry === list[index]);
    return { kept: same ? list : kept, omitted };
  }

  private itemOmission(entry: unknown, name: string): string | undefined {
    if (typeof entry === 'string') {
      return this.guard.isForeign(entry) ? this.guard.exclusionReason(entry) : undefined;
    }
    return isRecord(entry) ? (this.omission(entry) ?? this.unnamedAccount(entry, name)) : undefined;
  }

  /** Why a record can't be reported, or undefined when it can. */
  private omission(record: Record<string, unknown>): string | undefined {
    const id = accountIdOf(record.account_id ?? (isRecord(record.account) ? record.account.account_id : undefined));
    return id !== undefined && this.guard.isForeign(id) ? this.guard.exclusionReason(id) : undefined;
  }

  /** An `accounts` row without an ID is reported only when its brand is one the storyboard names. */
  private unnamedAccount(entry: Record<string, unknown>, name: string): string | undefined {
    if (name !== 'accounts' || accountIdOf(entry.account_id) !== undefined || isRecord(entry.account)) return undefined;
    const ours = isRecord(entry.brand) ? this.guard.isAuthored(entry.brand.domain) : entry.action !== undefined;
    return ours && (entry.sandbox === true || entry.action !== undefined) ? undefined : 'no_account_id';
  }

  private text(value: string): string {
    // Step titles, IDs and other text the storyboard wrote.
    if (this.guard.isAuthored(value)) return value;
    if (this.foreignText.has(value)) return OMITTED;
    if (!this.foreignPattern) return value;
    const redacted = value.replace(this.foreignPattern, '[omitted]');
    // A serialized response can hold the whole account, so drop all of it.
    return redacted !== value && value.includes('{') ? OMITTED : redacted;
  }

  private validation(validation: ValidationResult): ValidationResult {
    const redacted = this.value(validation) as ValidationResult;
    if (validation.passed || this.omittedFrom.size === 0 || validation.check === 'sandbox_account_guard')
      return redacted;
    // The value may come from an omitted record, as a number or enum no text match finds.
    const segments = (validation.json_pointer ?? '').split('/');
    if (!this.omittedFrom.has('') && !segments.some(segment => segment && this.omittedFrom.has(segment))) {
      return redacted;
    }
    return { ...redacted, actual: OMITTED, ...(redacted.error !== undefined && { error: 'schema or value mismatch' }) };
  }

  step<T extends StoryboardStepResult>(step: T): T {
    const { validations, context, ...rest } = step;
    this.omittedFrom = new Set();
    return {
      ...(this.value(rest) as T),
      ...(context && { context: this.context(context) }),
      validations: validations.map(validation => this.validation(validation)),
    };
  }
}

/** Remove other advertisers' accounts from one step result. */
export function redactStepAccounts<T extends StoryboardStepResult>(step: T, guard: SandboxAccountGuard): T {
  return new EvidenceRedactor(guard).step(step);
}

/** Remove other advertisers' accounts from any other reported value. */
export function redactAccounts<T>(value: T, guard: SandboxAccountGuard): T {
  return new EvidenceRedactor(guard).value(value) as T;
}

/** Remove other advertisers' accounts from everything a run reports. */
export function redactRunAccounts(result: StoryboardResult, guard: SandboxAccountGuard): StoryboardResult {
  const redactor = new EvidenceRedactor(guard);
  const phases = (list: StoryboardResult['phases']) =>
    list.map(phase => ({ ...phase, steps: phase.steps.map(step => redactor.step(step)) }));
  const { phases: runPhases, passes, context, ...rest } = result;
  return {
    ...(redactor.value(rest) as StoryboardResult),
    ...(context && { context: redactor.context(context) }),
    phases: phases(runPhases),
    ...(passes && { passes: passes.map(pass => ({ ...pass, phases: phases(pass.phases) })) }),
  };
}

/** The ID of the innermost account record that `path` reads from inside, if any. */
export function accountAtPath(response: unknown, path: string): string | undefined {
  const segments = path.split(/(?=[.[])/);
  for (let end = segments.length; end >= 0; end--) {
    const holder = end === 0 ? response : resolvePath(response, segments.slice(0, end).join(''));
    if (!isPlainObject(holder)) continue;
    const id = accountIdOf(
      holder.account_id ?? (isPlainObject(holder.account) ? holder.account.account_id : undefined)
    );
    if (id !== undefined) return id;
  }
  return undefined;
}
