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
import {
  accountIdOf,
  accountIdsOf,
  embeddedJson,
  serializedAccountIds,
  type AccountText,
  type SandboxAccountGuard,
} from './sandbox-account-guard';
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

/** "US" or "ctv" is somebody's account name and also an ordinary value. Only text around it tells which. */
const isSharedWord = (value: string, key: string): boolean => value.length < 4 && !/account|advertiser/i.test(key);

/** Omissions by path segment: a response can lose thousands of records and fail thousands of schema checks. */
interface OmissionNode {
  inside: Map<string, OmissionNode>;
  /** A record was omitted here. */
  omitted?: true;
  /** A record was reduced here. */
  reduced?: true;
}

function omissionTree(omissions: readonly Omission[]): OmissionNode {
  const root: OmissionNode = { inside: new Map() };
  for (const { at, reduced } of omissions) {
    let node = root;
    for (const segment of at) {
      const next = node.inside.get(segment) ?? { inside: new Map() };
      node.inside.set(segment, next);
      node = next;
    }
    node[reduced ? 'reduced' : 'omitted'] = true;
  }
  return root;
}

/** Whether `path` reads from an omission below `node`, or from something that contains one. */
function readsFrom(node: OmissionNode, path: readonly string[], index = 0): boolean {
  if (node.omitted || index === path.length) return true;
  // A reduced record still shows a few of its fields.
  if (node.reduced && !(index === path.length - 1 && REDUCED_KEYS.includes(path[index]!))) return true;
  if (path[index] === '*') return [...node.inside.values()].some(inside => readsFrom(inside, path, index + 1));
  const inside = node.inside.get(path[index]!);
  return inside !== undefined && readsFrom(inside, path, index + 1);
}

interface Omission {
  /** Where in the response the record was, as JSON pointer segments. */
  at: string[];
  /** The record is still reported, without everything but `REDUCED_KEYS`. */
  reduced: boolean;
}

const segmentsOf = (pointer: string): string[] => pointer.split('/').slice(1);
/** Where in the response a pointer into a wrapped copy of it reads from. */
function withoutPrefix(path: string[]): string[] {
  if (path[0] === 'body') return path.slice(1);
  return path[0] === 'product_page_collection' && path[1] === 'logical_response' ? path.slice(2) : path;
}
const pointerSegment = (key: string | number): string => String(key).replace(/~/g, '~0').replace(/\//g, '~1');

/** Fields of a runner result that hold what the seller or the storyboard sent. The rest is the runner's own. */
const SELLER_FIELDS: ReadonlySet<string> = new Set([
  'accepted_values',
  'actual',
  'adcp_error',
  'authorization_required',
  'context',
  'expected',
  'headers',
  'logical_response',
  'observations',
  'payload',
  'rejected_value',
  'request',
  'response',
  'sample_request',
  'seller_ids',
]);
/** Fields of a runner result whose value is a fixed word or a storyboard ID. A seller can name an account after one. */
const RUNNER_WORDS: ReadonlySet<string> = new Set([
  'assertion_id',
  'check',
  'code',
  'context_key',
  'disposition',
  'expected_variant',
  'fixture_type',
  'handle',
  'id',
  'keyword',
  'kind',
  'multi_instance_strategy',
  'observed_variant',
  'operation',
  'operator',
  'phase_id',
  'reason',
  'requested_variant',
  'requirement',
  'runner_capability_version',
  'schema_id',
  'schema_path',
  'schema_url',
  'scope',
  'severity',
  'skip_reason',
  'source_kind',
  'status',
  'step_id',
  'storyboard_id',
  'strategy',
  'task',
  'tested_at',
  'tool',
  'transport',
  'variant',
  'verdict_reason',
  'violation',
]);

/** A request or response record: the runner's fields around the seller's payload. */
const isWireRecord = (value: unknown): boolean => isRecord(value) && 'transport' in value && 'payload' in value;

/** Response data nested deeper than this is not reported. */
const MAX_DEPTH = 200;

/** Scripts written without spaces between words, or that attach particles to a name. */
const UNSPACED =
  '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}';
/** Words, with URL escapes apart so `%20Zephyr` starts a word at "Z", and every other character on its own. */
const TOKENS = new RegExp(`%[0-9a-f]{2}|[${UNSPACED}]|(?:(?![${UNSPACED}])[\\p{L}\\p{M}\\p{N}])+|\\S`, 'giu');
const STARTS_WORD = /^[\p{L}\p{N}]/u;
const WORD_CHARACTER = new RegExp(`(?![${UNSPACED}])[\\p{L}\\p{M}\\p{N}_-]`, 'u');
const ALPHANUMERIC = new RegExp(`(?![${UNSPACED}])[\\p{L}\\p{M}\\p{N}]`, 'u');

/** Lower case, one character for each character, so positions stay the same. */
function fold(text: string): string {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  return [...text].map(char => (char.toLowerCase().length === char.length ? char.toLowerCase() : char)).join('');
}

/** `text` with one spelling of spaces and quotes, which a seller's templates can change. */
function plainText(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[\u00ad\u200b\u2060]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"');
}

/** `text` with JSON and HTML escapes undone. */
function unescaped(text: string): string {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return text
    .replace(/(?<!\\)\\+u([0-9a-f]{4})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
    .replace(/(?<!\\)\\+(["'/])/g, '$1')
    .replace(/&#(x[0-9a-f]{1,6}|\d{1,7});/gi, (match, code: string) => {
      const point = /^x/i.test(code) ? parseInt(code.slice(1), 16) : Number(code);
      return point <= 0x10ffff ? String.fromCodePoint(point) : match;
    })
    .replace(/&(amp|lt|gt|quot|apos);/gi, (_, name: string) => entities[name.toLowerCase()]!)
    .normalize('NFC');
}

/** Account texts that share a first word. */
interface TextGroup {
  /** From the first word on, folded and sorted. */
  rests: string[];
  /** For each rest, the longest other one it starts with, or -1. */
  shorter: number[];
  /** What comes before the first word, for each rest. Longest first. */
  leads: string[][];
}

/**
 * Finds account text inside longer strings. The run's own text is matched too,
 * so nothing inside it is replaced.
 *
 * A seller can return thousands of accounts with names of any length, so texts
 * are sorted by first word and the longest match is found by binary search. A
 * seller that still makes the search expensive gets its text left out.
 */
class AccountTextIndex {
  private readonly hidden = new Set<string>();
  /** Lower case. A single ordinary word only counts in its own spelling: an account can be called "Reach". */
  private readonly hiddenInAnyCase = new Set<string>();
  private readonly shown: ReadonlySet<string>;
  private readonly ids: ReadonlySet<string>;
  private readonly groups = new Map<string, TextGroup>();
  /** Characters that may still be compared. */
  private budget = 100_000_000;

  constructor(text: AccountText) {
    this.ids = text.ids;
    for (const value of text.hidden) {
      // A short number is also a count or a price, and one letter is part of anything.
      if (value.length < 2 || (value.length < 4 && /^\d+$/.test(value))) continue;
      const plain = plainText(value).trim();
      // Half a surrogate pair can't be URL-encoded.
      const encoded = encodeURIComponent(Buffer.from(plain).toString());
      for (const form of new Set([plain, encoded, encoded.replaceAll('%20', '+')])) {
        this.hidden.add(form);
        if (!/^\p{L}+$/u.test(form)) this.hiddenInAnyCase.add(fold(form));
      }
    }
    this.shown = new Set(this.hidden.size > 0 ? [...text.shown].map(value => plainText(value).trim()) : []);
    const leads = new Map<string, Map<string, Set<string>>>();
    for (const value of [...this.hidden, ...this.shown]) {
      const tokens = [...value.matchAll(TOKENS)].filter(([token]) => !/^%./.test(token));
      const first = tokens.find(([token]) => STARTS_WORD.test(token)) ?? tokens[0];
      if (!first) continue;
      const word = fold(first[0]);
      const rests = leads.get(word) ?? new Map<string, Set<string>>();
      leads.set(word, rests);
      const rest = fold(value.slice(first.index));
      rests.set(rest, (rests.get(rest) ?? new Set()).add(value.slice(0, first.index)));
    }
    for (const [word, byRest] of leads) {
      const rests = [...byRest.keys()].sort();
      const open: number[] = [];
      const shorter = rests.map((rest, index) => {
        while (open.length > 0 && !rest.startsWith(rests[open.at(-1)!]!)) open.pop();
        const found = open.at(-1) ?? -1;
        open.push(index);
        return found;
      });
      this.groups.set(word, {
        rests,
        shorter,
        leads: rests.map(rest => [...byRest.get(rest)!].sort((a, b) => b.length - a.length)),
      });
    }
  }

  /** `value` without account text, or undefined when that took too long to find out. */
  replace(value: string): string | undefined {
    if (this.hidden.size === 0) return value;
    const text = plainText(value);
    const folded = fold(text);
    let result = '';
    let done = 0;
    for (const { 0: token, index } of text.matchAll(TOKENS)) {
      const group = index < done ? undefined : this.groups.get(fold(token));
      const found = group && this.longest(group, text, folded, index, done);
      if (this.budget < 0) return undefined;
      if (!found) continue;
      const { start, end } = found;
      const match = text.slice(start, end);
      result += text.slice(done, start) + (this.shown.has(match) ? match : '[omitted]');
      done = end;
    }
    return result.includes('[omitted]') ? result + text.slice(done) : value;
  }

  private longest(
    { rests, shorter, leads }: TextGroup,
    text: string,
    folded: string,
    index: number,
    done: number
  ): { start: number; end: number } | undefined {
    const common = (rest: string): number => {
      const limit = Math.min(rest.length, folded.length - index);
      let length = 0;
      while (length < limit && rest.charCodeAt(length) === folded.charCodeAt(index + length)) length++;
      this.budget -= length + 1;
      return length;
    };
    let [low, high] = [0, rests.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      const rest = rests[middle]!;
      const length = common(rest);
      // NaN past the end of the text, so a longer rest sorts after it.
      const before = length === rest.length || rest.charCodeAt(length) < folded.charCodeAt(index + length);
      if (before) low = middle + 1;
      else high = middle;
    }
    if (low === 0) return undefined;
    const matched = common(rests[low - 1]!);
    // Every text that starts here is the last one sorted before it, or one that one starts with.
    for (let at = low - 1; at >= 0; at = shorter[at]!) {
      this.budget--;
      const end = index + rests[at]!.length;
      if (rests[at]!.length > matched) continue;
      for (const lead of leads[at]!) {
        const start = index - lead.length;
        this.budget -= end - start;
        if (start < done) continue;
        const match = text.slice(start, end);
        const known = this.shown.has(match) || this.hidden.has(match) || this.hiddenInAnyCase.has(fold(match));
        if (known && this.isWhole(text, start, match)) return { start, end };
      }
    }
    return undefined;
  }

  /** `acct_live_9` also shows up as `gam_acct_live_9_usd`, but `acct_live_95` is another account. */
  private isWhole(value: string, start: number, found: string): boolean {
    const generatedId = found.length >= 6 && /\d/.test(found);
    // A name inside `gam_Zephyr Motors_usd` is still that name. A lower-case word like `display` has to stand alone,
    // and so does a domain: `acme-outdoor.example` is not `outdoor.example`. An ID can look like one: `live_9.prod`.
    const isDomain = !this.ids.has(found) && /^[^\s@]+\.[a-z]{2,}$/i.test(found);
    const isName = /[\s.@]/.test(found) || (/^\p{Lu}/u.test(found) && this.hidden.has(found));
    const joins = generatedId || isName || isDomain ? ALPHANUMERIC : WORD_CHARACTER;
    const before = value.slice(Math.max(0, start - 3), start);
    if (isDomain && before.endsWith('-')) return false;
    const startsInWord = joins.test(found.charAt(0)) && joins.test(before.slice(-1)) && !/%[0-9a-f]{2}$/i.test(before);
    return !startsInWord && !(joins.test(found.slice(-1)) && joins.test(value.charAt(start + found.length)));
  }
}

/** Copies only what it changes: the runner keys some state by object identity. */
class EvidenceRedactor {
  private readonly foreignText: AccountText;
  private readonly index: AccountTextIndex;
  private readonly foreignNumbers: ReadonlySet<unknown>;
  private readonly keyOmissions = new Map<string, string | undefined>();
  /** Records the current step's response lost. `tree` is built when a validation first asks about them. */
  private lost: { omissions: Omission[]; tree?: OmissionNode } = { omissions: [] };
  /** Set where a value copied from another account can appear outside its record. */
  private maskNumbers = false;
  private maskedNumber = false;
  private depth = 0;

  constructor(private readonly guard: SandboxAccountGuard) {
    this.foreignText = guard.accountText();
    this.index = new AccountTextIndex(this.foreignText);
    this.foreignNumbers = new Set([...guard.foreignCaptures()].filter(value => typeof value === 'number'));
  }

  /**
   * Redact a result the runner built. Its fields and fixed words decide how the
   * run is graded, so they stay whatever a seller calls its accounts.
   */
  own(value: unknown, key = ''): unknown {
    if (typeof value === 'string') return RUNNER_WORDS.has(key) ? value : this.text(value, key);
    if (key === 'extraction') return value;
    if (Array.isArray(value)) {
      const kept = value.map(item => this.own(item, key));
      return kept.every((item, index) => item === value[index]) ? value : kept;
    }
    if (!isRecord(value) || this.omission(value) || this.isReducedAt(value, key)) return this.value(value, key);
    const entries = Object.entries(value).map(([name, item]) => {
      const sellers = SELLER_FIELDS.has(name) && !isWireRecord(item);
      return [name, sellers ? this.value(item, name) : this.own(item, name)] as const;
    });
    return entries.every(([name, item]) => item === value[name]) ? value : Object.fromEntries(entries);
  }

  /** `at` is the position in a response, given only where omissions decide what a validation may show. */
  value(value: unknown, key?: string, at?: string[]): unknown {
    if (typeof value === 'string') return this.text(value, key);
    if (typeof value === 'number') return this.number(value, key);
    if (Array.isArray(value)) return this.nested(() => this.items(value, key ?? '', at).kept);
    return isRecord(value) ? this.nested(() => this.record(value, key, at)) : value;
  }

  private nested(redact: () => unknown): unknown {
    if (this.depth >= MAX_DEPTH) return '[omitted: nested too deeply]';
    this.depth++;
    try {
      return redact();
    } finally {
      this.depth--;
    }
  }

  private number(value: number, key = ''): unknown {
    if (this.maskNumbers && this.foreignNumbers.has(value)) {
      this.maskedNumber = true;
      return OMITTED;
    }
    // A seller can use numbers as account IDs. A short one is also a count or a price.
    const isId = (value >= 1_000_000 || /account/i.test(key)) && this.guard.isForeign(String(value));
    return isId ? OMITTED : value;
  }

  private record(value: Record<string, unknown>, key: string | undefined, at: string[] | undefined): unknown {
    const own = this.omission(value);
    if (own) {
      if (at) this.lost.omissions.push({ at, reduced: false });
      return { omitted: { [own]: 1 } };
    }
    if (this.isReducedAt(value, key)) {
      if (at) this.lost.omissions.push({ at, reduced: true });
      return this.reduced(value);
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
        if (inside) this.lost.omissions.push({ at: inside, reduced: false });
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
    if (!this.keyOmissions.has(name)) this.keyOmissions.set(name, this.findKeyOmission(name));
    return this.keyOmissions.get(name);
  }

  private findKeyOmission(name: string): string | undefined {
    if (this.guard.isAuthored(name)) return undefined;
    if (this.guard.isForeign(name)) return this.guard.exclusionReason(name);
    // A field name can also be a word in somebody's account name, and "US" a key in any map.
    const fieldName = /^[a-z][a-zA-Z_]*$/.test(name) || (name.length < 4 && /^[a-z]+$/i.test(name));
    return !fieldName && this.index.replace(name) !== name ? 'not_confirmed' : undefined;
  }

  private isReducedAt(record: Record<string, unknown>, key: string | undefined): boolean {
    return (key === 'accounts' || key === 'account') && this.isReduced(record);
  }

  /** Its status and error codes are the seller's text, which can name another account. */
  private reduced(account: Record<string, unknown>): Record<string, unknown> {
    const { account_id: id, ...rest } = reduceAccount(account);
    return { ...(id !== undefined && { account_id: id }), ...(this.value(rest) as Record<string, unknown>) };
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
      if (inside) this.lost.omissions.push({ at: inside, reduced: false });
      return [];
    });
    const same = kept.length === list.length && kept.every((entry, index) => entry === list[index]);
    return { kept: same ? list : kept, omitted };
  }

  private itemOmission(entry: unknown, name: string): string | undefined {
    if (typeof entry === 'string' || (typeof entry === 'number' && name === 'account_ids')) {
      const id = String(entry);
      return this.guard.isForeign(id) && !isSharedWord(id, name) ? this.guard.exclusionReason(id) : undefined;
    }
    return isRecord(entry) ? (this.omission(entry) ?? this.unnamedAccount(entry, name)) : undefined;
  }

  /** Why a record can't be reported, or undefined when it can. */
  private omission(record: Record<string, unknown>): string | undefined {
    const account = isRecord(record.account) ? record.account : undefined;
    const ids = accountIdsOf(record.account_id ?? account?.account_id);
    const foreign = ids.find(id => this.guard.isForeign(id));
    if (foreign !== undefined) return this.guard.exclusionReason(foreign);
    return !account || ids.length > 0 || this.guard.isOwnReference(account) ? undefined : 'no_account_id';
  }

  /** An `accounts` row without an ID is reported only when its brand is one the storyboard names. */
  private unnamedAccount(entry: Record<string, unknown>, name: string): string | undefined {
    if (name !== 'accounts' || accountIdOf(entry.account_id) !== undefined || isRecord(entry.account)) return undefined;
    const ours = isRecord(entry.brand) ? this.guard.isAuthored(entry.brand.domain) : entry.action !== undefined;
    return ours && (entry.sandbox === true || entry.action !== undefined) ? undefined : 'no_account_id';
  }

  private text(value: string, key = ''): string {
    // Step titles, IDs and other text the storyboard wrote.
    if (this.guard.isAuthored(value)) return value;
    if (this.foreignText.hidden.has(value)) return isSharedWord(value, key) ? value : OMITTED;
    if (this.holdsUnnamedAccount(value)) return OMITTED;
    const redacted = this.index.replace(value);
    // A serialized response can hold the whole account, so drop all of it.
    if (redacted === undefined || (redacted !== value && value.includes('{'))) return OMITTED;
    if (redacted !== value || !/[\\&]/.test(value)) return redacted;
    const plain = unescaped(value);
    return this.index.replace(plain) === plain ? value : OMITTED;
  }

  /** Whether text holds a serialized account the guard can't look for: one without an ID, or cut off. */
  private holdsUnnamedAccount(value: string): boolean {
    if (this.guard.quotesAccountWord(value)) return true;
    if (!/accounts?\\*["']\s*:\s*[[{]/i.test(value)) return false;
    const parsed = embeddedJson(value);
    if (parsed !== undefined) return this.value(parsed) !== parsed;
    // The text can end inside a name or an ID, which then matches nothing.
    const ids = serializedAccountIds(value);
    return ids.length === 0 || ids.some(id => this.guard.evidenceFor(id) !== 'full');
  }

  /** Whether `pointer` reads from an omitted record, or from something that contained one. */
  private readsOmitted(pointer: string | null | undefined): boolean {
    const path = segmentsOf(pointer ?? '');
    const { omissions } = this.lost;
    if (omissions.length === 0) return false;
    // Nothing is graded from these, so they don't make a verdict on the whole response unsafe.
    if (path.length === 0) return omissions.some(({ at }) => at[0] !== 'context' && at[0] !== 'ext');
    const tree = (this.lost.tree ??= omissionTree(omissions));
    return [path, withoutPrefix(path)].some(segments => readsFrom(tree, segments));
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
      ...(this.own(rest) as ValidationResult),
      ...this.withCopies(() => ({
        ...(expected !== undefined && { expected: this.value(expected) }),
        ...(request && { request: this.own(request) as typeof request }),
        ...(actual !== undefined && { actual: this.value(actual) }),
      })),
      ...(validation.strict?.issues && {
        strict: this.own({
          ...validation.strict,
          issues: this.schemaErrors(validation.strict.issues),
        }) as ValidationResult['strict'],
      }),
    };
    const generic = redacted.error !== undefined && { error: 'schema or value mismatch' };
    if (this.maskedNumber) return { ...redacted, ...generic };
    if (validation.passed || this.lost.omissions.length === 0 || GUARD_CHECKS.has(validation.check)) return redacted;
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
    this.lost = { omissions: [] };
    return {
      ...(this.own(rest) as T),
      ...(response !== undefined && { response: this.value(response, undefined, []) }),
      ...(record && {
        response_record: {
          ...(this.own({ ...record, payload: undefined }) as typeof record),
          payload: this.value(record.payload, undefined, []),
        },
      }),
      ...this.withCopies(() => ({
        ...(request && { request: this.own(request) as typeof request }),
        ...(next && { next: this.own(next) as typeof next }),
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
  return new EvidenceRedactor(guard).own(value) as T;
}

/** Remove other advertisers' accounts from everything a run reports. */
export function redactRunAccounts(result: StoryboardResult, guard: SandboxAccountGuard): StoryboardResult {
  const redactor = new EvidenceRedactor(guard);
  const phases = (list: StoryboardResult['phases']) =>
    list.map(phase => ({ ...phase, steps: phase.steps.map(step => redactor.step(step)) }));
  const { phases: runPhases, passes, context, ...rest } = result;
  return {
    ...(redactor.own(rest) as StoryboardResult),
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
