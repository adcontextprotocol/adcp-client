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
import { accountIdOf, type AccountText, type SandboxAccountGuard } from './sandbox-account-guard';
import type {
  SchemaValidationError,
  StoryboardContext,
  StoryboardResult,
  StoryboardStepResult,
  ValidationResult,
} from './types';

const OMITTED = '[omitted: from an account outside this run]';
/** All that is reported about an account the run named or tried to open but could not confirm. */
const REDUCED_KEYS = ['account_id', 'action', 'sandbox', 'status'];

function reduceAccount(account: Record<string, unknown>): Record<string, unknown> {
  const reduced: Record<string, unknown> = {};
  for (const key of REDUCED_KEYS) if (account[key] !== undefined) reduced[key] = account[key];
  if (!Array.isArray(account.errors)) return reduced;
  return { ...reduced, errors: account.errors.filter(isPlainObject).map(error => ({ code: error.code })) };
}

/** Verdicts whose details are the runner's own and never a value from the response. */
const GUARD_CHECKS: ReadonlySet<string> = new Set([
  'sandbox_account_guard',
  'unresolved_substitution',
  'http_status',
  'http_status_in',
]);

function isSchemaErrors(value: unknown): value is SchemaValidationError[] {
  return (
    Array.isArray(value) &&
    value.every(
      item => isPlainObject(item) && typeof item.instance_path === 'string' && typeof item.schema_path === 'string'
    )
  );
}

/** Class instances such as `Date` carry no account records and would not survive a copy. */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

interface Omission {
  /** Where in the response the record was, as JSON pointer segments. */
  at: string[];
  /** The record is still reported, without everything but `REDUCED_KEYS`. */
  reduced: boolean;
}

const segmentsOf = (pointer: string): string[] => pointer.split('/').slice(1);
const pointerSegment = (key: string | number): string => String(key).replace(/~/g, '~0').replace(/\//g, '~1');

/** Words, with URL escapes apart so `%20Zephyr` starts a word at "Z". */
const WORDS = /%[0-9a-f]{2}|[\p{L}\p{N}]+/giu;
const WORD_CHARACTER = /[\p{L}\p{N}_-]/u;
const ALPHANUMERIC = /[\p{L}\p{N}]/u;

/**
 * Finds account text inside longer strings. The run's own text is matched too,
 * so nothing inside it is replaced.
 *
 * Texts are looked up by their first word: a seller can return thousands of
 * accounts, which is more than one regular expression can hold.
 */
class AccountTextIndex {
  private readonly hidden = new Set<string>();
  /** Lower case. A single ordinary word only counts in its own spelling: an account can be called "Reach". */
  private readonly hiddenInAnyCase = new Set<string>();
  /** Where texts with this first word start and end around it, longest first. */
  private readonly shapes = new Map<string, { offset: number; length: number }[]>();

  constructor(private readonly text: AccountText) {
    for (const value of text.hidden) {
      // A short number is also a count or a price, and one letter is part of anything.
      if (value.length < 2 || (value.length < 4 && /^\d+$/.test(value))) continue;
      // Half a surrogate pair can't be URL-encoded.
      const encoded = encodeURIComponent(Buffer.from(value).toString());
      for (const form of new Set([value, encoded, encoded.replaceAll('%20', '+')])) {
        this.hidden.add(form);
        if (!/^\p{L}+$/u.test(form)) this.hiddenInAnyCase.add(form.toLowerCase());
        this.addShape(form);
      }
    }
    if (this.hidden.size > 0) text.shown.forEach(value => this.addShape(value));
    for (const shapes of this.shapes.values()) shapes.sort((a, b) => b.length - a.length);
  }

  private addShape(value: string): void {
    const word = [...value.matchAll(WORDS)].find(([match]) => !match.startsWith('%'));
    if (!word) return;
    const key = word[0].toLowerCase();
    const shapes = this.shapes.get(key) ?? [];
    this.shapes.set(key, shapes);
    if (!shapes.some(({ offset, length }) => offset === word.index && length === value.length)) {
      shapes.push({ offset: word.index, length: value.length });
    }
  }

  replace(value: string): string {
    if (this.shapes.size === 0) return value;
    let result = '';
    let done = 0;
    for (const { 0: word, index } of value.matchAll(WORDS)) {
      if (index < done) continue;
      for (const { offset, length } of this.shapes.get(word.toLowerCase()) ?? []) {
        const start = index - offset;
        const found = value.slice(start, start + length);
        if (start < done || found.length < length || !this.isWhole(value, start, found)) continue;
        const shown = this.text.shown.has(found);
        if (!shown && !this.hidden.has(found) && !this.hiddenInAnyCase.has(found.toLowerCase())) continue;
        result += value.slice(done, start) + (shown ? found : '[omitted]');
        done = start + length;
        break;
      }
    }
    return result + value.slice(done);
  }

  /** `acct_live_9` also shows up as `gam_acct_live_9_usd`, but `acct_live_95` is another account. */
  private isWhole(value: string, start: number, found: string): boolean {
    const generatedId = found.length >= 6 && /\d/.test(found);
    const joins = generatedId ? ALPHANUMERIC : WORD_CHARACTER;
    const before = value.slice(Math.max(0, start - 3), start);
    return (
      (/%[0-9a-f]{2}$/i.test(before) || !joins.test(before.slice(-1))) &&
      !joins.test(value.charAt(start + found.length))
    );
  }
}

/** Copies only what it changes: the runner keys some state by object identity. */
class EvidenceRedactor {
  private readonly foreignText: AccountText;
  private readonly index: AccountTextIndex;
  private readonly foreignNumbers: ReadonlySet<unknown>;
  /** Records the current step's response lost. */
  private omissions: Omission[] = [];
  /** Set where a value copied from another account can appear outside its record. */
  private maskNumbers = false;
  private maskedNumber = false;

  constructor(private readonly guard: SandboxAccountGuard) {
    this.foreignText = guard.accountText();
    this.index = new AccountTextIndex(this.foreignText);
    this.foreignNumbers = new Set([...guard.foreignCaptures()].filter(value => typeof value === 'number'));
  }

  /** `at` is the position in a response, given only where omissions decide what a validation may show. */
  value(value: unknown, key?: string, at?: string[]): unknown {
    if (typeof value === 'string') return this.text(value);
    if (typeof value === 'number') {
      if (!this.maskNumbers || !this.foreignNumbers.has(value)) return value;
      this.maskedNumber = true;
      return OMITTED;
    }
    if (Array.isArray(value)) return this.items(value, key ?? '', at).kept;
    if (!isRecord(value)) return value;
    const own = this.omission(value);
    if (own) {
      if (at) this.omissions.push({ at, reduced: false });
      return { omitted: { [own]: 1 } };
    }
    if ((key === 'accounts' || key === 'account') && this.isReduced(value)) {
      if (at) this.omissions.push({ at, reduced: true });
      return reduceAccount(value);
    }
    let changed = false;
    const result: Record<string, unknown> = {};
    const omittedKeys: Record<string, number> = {};
    for (const [name, item] of Object.entries(value)) {
      const inside = at && [...at, pointerSegment(name)];
      const reason = this.keyOmission(name);
      if (reason) {
        // A map keyed by account.
        omittedKeys[reason] = (omittedKeys[reason] ?? 0) + 1;
        if (inside) this.omissions.push({ at: inside, reduced: false });
        changed = true;
        continue;
      }
      if (Array.isArray(item)) {
        const { kept, omitted } = this.items(item, name, inside);
        result[name] = kept;
        if (Object.keys(omitted).length > 0) result[`${name}_omitted`] = omitted;
      } else {
        result[name] = this.value(item, name, inside);
      }
      changed ||= result[name] !== item;
    }
    if (Object.keys(omittedKeys).length > 0) result.omitted = omittedKeys;
    return changed ? result : value;
  }

  private keyOmission(name: string): string | undefined {
    if (this.guard.isAuthored(name)) return undefined;
    if (this.guard.isForeign(name)) return this.guard.exclusionReason(name);
    // A field name can also be a word in somebody's account name.
    return this.foreignText.hidden.has(name) && !/^[a-z][a-z_]*$/i.test(name) ? 'not_confirmed' : undefined;
  }

  /** An account the run named or tried to open. A result row without an ID can't have been confirmed. */
  private isReduced(record: Record<string, unknown>): boolean {
    const id = accountIdOf(record.account_id);
    if (id !== undefined) return this.guard.evidenceFor(id) === 'reduced';
    return record.action !== undefined && record.account === undefined;
  }

  /** The run's own context. It holds captured values, so it is not a record even when it has an `account_id`. */
  context(context: StoryboardContext): StoryboardContext {
    return this.withCopies(() =>
      Object.fromEntries(
        Object.entries(context).map(([key, item]) => [
          key,
          this.guard.isForeignCapture(key, item) ? OMITTED : this.value(item, key),
        ])
      )
    );
  }

  /** Redact something the runner built from context, where a captured number can be repeated. */
  private withCopies<T>(redact: () => T): T {
    this.maskNumbers = true;
    try {
      return redact();
    } finally {
      this.maskNumbers = false;
    }
  }

  private items(
    list: unknown[],
    name: string,
    at: string[] | undefined
  ): { kept: unknown[]; omitted: Record<string, number> } {
    const omitted: Record<string, number> = {};
    const kept = list.flatMap((entry, index) => {
      const inside = at && [...at, String(index)];
      const reason = this.itemOmission(entry, name);
      if (reason === undefined) return [this.value(entry, name, inside)];
      omitted[reason] = (omitted[reason] ?? 0) + 1;
      if (inside) this.omissions.push({ at: inside, reduced: false });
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
    if (this.foreignText.hidden.has(value)) return OMITTED;
    const redacted = this.index.replace(value);
    // A serialized response can hold the whole account, so drop all of it.
    return redacted !== value && value.includes('{') ? OMITTED : redacted;
  }

  /** Whether `pointer` reads from an omitted record, or from something that contained one. */
  private readsOmitted(pointer: string | null | undefined): boolean {
    const path = segmentsOf(pointer ?? '');
    return this.omissions.some(({ at, reduced }) => {
      // Nothing is graded from these, so they don't make a verdict on the whole response unsafe.
      if (path.length === 0) return at[0] !== 'context' && at[0] !== 'ext';
      return [path, path[0] === 'body' ? path.slice(1) : path].some(segments => {
        const shared = Math.min(segments.length, at.length);
        for (let index = 0; index < shared; index++) {
          if (segments[index] !== at[index] && segments[index] !== '*') return false;
        }
        return !(reduced && segments.length === at.length + 1 && REDUCED_KEYS.includes(segments[at.length]!));
      });
    });
  }

  /** Schema errors keep their location. The message can quote the value. */
  private schemaErrors(errors: unknown): unknown {
    if (!isSchemaErrors(errors)) return errors;
    return errors.map(error => (this.readsOmitted(error.instance_path) ? { ...error, message: OMITTED } : error));
  }

  private validation(validation: ValidationResult): ValidationResult {
    this.maskedNumber = false;
    const { expected, actual, request, ...rest } = validation;
    const redacted: ValidationResult = {
      ...(this.value(rest) as ValidationResult),
      ...this.withCopies(() => ({
        ...(expected !== undefined && { expected: this.value(expected) }),
        ...(request && { request: this.value(request) as typeof request }),
        ...(actual !== undefined && { actual: this.value(actual) }),
      })),
      ...(validation.strict?.issues && {
        strict: this.value({
          ...validation.strict,
          issues: this.schemaErrors(validation.strict.issues),
        }) as ValidationResult['strict'],
      }),
    };
    const generic = redacted.error !== undefined && { error: 'schema or value mismatch' };
    if (this.maskedNumber) return { ...redacted, ...generic };
    if (validation.passed || this.omissions.length === 0 || GUARD_CHECKS.has(validation.check)) return redacted;
    // The value may come from an omitted record, as a number or enum no text match finds.
    if (isSchemaErrors(actual) && actual.length > 0) {
      const unsafe = actual.filter(error => this.readsOmitted(error.instance_path));
      if (unsafe.length === 0) return redacted;
      const paths = [...new Set(actual.map(error => error.schema_path))].slice(0, 5).join(', ');
      return { ...redacted, actual: this.value(this.schemaErrors(actual)), error: `schema error at ${paths}` };
    }
    return this.readsOmitted(validation.json_pointer) ? { ...redacted, actual: OMITTED, ...generic } : redacted;
  }

  step<T extends StoryboardStepResult>(step: T): T {
    const { validations, context, response, response_record: record, request, next, ...rest } = step;
    this.omissions = [];
    return {
      ...(this.value(rest) as T),
      ...(response !== undefined && { response: this.value(response, undefined, []) }),
      ...(record && {
        response_record: {
          ...(this.value(record) as typeof record),
          payload: this.value(record.payload, undefined, []),
        },
      }),
      ...this.withCopies(() => ({
        ...(request && { request: this.value(request) }),
        ...(next && { next: this.value(next) }),
      })),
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
