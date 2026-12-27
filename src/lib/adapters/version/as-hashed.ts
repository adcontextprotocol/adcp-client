/**
 * What a digest covers reaches an older AdCP 3.x peer as it was hashed, or not
 * at all.
 *
 * Converting a payload down removes what the older release does not define. In
 * terms or rights that travel with a digest that leaves a copy the digest no
 * longer matches, and hides a restriction from the peer. So for each part a
 * digest covers (`digests.ts`), when the peer's release has that digest:
 *
 * - the older release accepts the part as written: it is sent as written, with
 *   the fields that release does not define;
 * - it does not (a closed object, a value or a form added since): the part is
 *   withheld, and the peer is told which one and which release can read it.
 *
 * Two kinds of call that change something differ in the second case, because
 * their older answer has no form without the part (adcontextprotocol/adcp-client#4111):
 *
 * - a commitment (`COMMITMENT_TOOLS`, a finalized `refine_proposals` result) is
 *   the record of what was agreed, so its terms are sent as written all the
 *   same. A peer that validates strictly sees an error there, with the ids of
 *   what it bought beside it;
 * - a draft proposal (`DRAFT_TOOLS`) is left out and named. An answer with no
 *   draft left becomes an error that names them all.
 *
 * Only something a newer release added withholds a part. A member no release
 * defines is sent on as it always was, and so is a part that is invalid in the
 * sender's own release.
 */

import type { ValidateFunction } from 'ajv';
import { getValidator, type Direction } from '../../validation/schema-loader';
import { coveredParts, mapData, type CoveredPart } from './digests';
import { adcpMinorLine } from './negotiate';
import {
  fewestItemsAt,
  projectAnswer,
  propertyNamesOf,
  withoutForeignMembers,
  type PayloadPath,
} from './schema-projection';
import type { VersionDrift } from './types';

/** One part left out of an answer, in the form an `errors[]` item takes. */
export interface WithheldNotice {
  code: 'VERSION_UNSUPPORTED';
  message: string;
  /** Where the part would have been, or the list it was an entry of. */
  field: string;
  /** The identifiers of what it belongs to, and the release that can read it. */
  details: Record<string, string | string[]>;
}

export interface HashedStep {
  toolName: string;
  direction: Direction;
  /** The payload in the step's newer release, except for covered parts, which are as their author wrote them. */
  payload: unknown;
  /** The payload as its author wrote it, in the release `authoredIn`. */
  authored: unknown;
  authoredIn: string;
  upper: string;
  lower: string;
  /** Whether the call changed something, so that only an answer without any readable draft may become an error. */
  mutating: boolean;
}

export interface HashedPlan {
  /** The payload to convert: covered parts that are sent as written, and those withheld, are placeholders. */
  payload: unknown;
  /** Covered parts the older release does not accept as written. */
  unsendable: CoveredPart[];
  /** Put the parts back after the conversion, and leave out the withheld ones. */
  finish(converted: unknown): {
    data: unknown;
    withheld: WithheldNotice[];
    /** Whether the answer cannot do without what is withheld, so that `withheld` is all there is to say. */
    incomplete: boolean;
    /** Where the parts are that were sent as written although the older release does not accept them. */
    unaccepted: PayloadPath[];
    drifts: VersionDrift[];
  };
}

/** Calls that agree or deliver something. What a digest covers in their answer is always sent. */
export const COMMITMENT_TOOLS: ReadonlySet<string> = new Set([
  'accept_proposal',
  'acquire_rights',
  'build_creative',
  'buy_products',
  'update_rights',
]);
/** Calls that draft proposals. A draft the older release cannot carry is left out. */
export const DRAFT_TOOLS: ReadonlySet<string> = new Set(['request_proposals', 'refine_proposals']);

const IDENTIFIERS = [
  'media_buy_id',
  'package_id',
  'proposal_id',
  'rights_id',
  'creative_id',
  'product_id',
  'standards_id',
  'policy_id',
  'plan_id',
  'profile_id',
];

/** Decide each covered part of a payload for the step into the release the peer reads. */
export function planHashedStep(step: HashedStep): HashedPlan | undefined {
  const { toolName, direction, payload, lower } = step;
  const declared = propertyNamesOf(toolName, direction, lower);
  const parts = coveredParts(toolName, direction === 'request' ? 'request' : 'response', payload, field =>
    declared.has(field)
  );
  if (parts.length === 0) return undefined;
  const { unsendable, valid } = unsendableParts(step, parts);
  const removals = new Removals(step);
  const drafts = new Drafts(step);
  const withheld: CoveredPart[] = [];
  const sentAnyway: CoveredPart[] = [];
  let incomplete = false;
  for (const part of unsendable) {
    if (isCommitted(step, part.path)) sentAnyway.push(part);
    else if (drafts.leaveOut(part.path) || removals.add(part.path)) withheld.push(part);
    else if (step.mutating) sentAnyway.push(part);
    else {
      withheld.push(part);
      incomplete = true;
    }
  }
  const marks = removals.marks;
  const kept = new Map<symbol, unknown>();
  const unaccepted: symbol[] = [];
  for (const part of parts) {
    if (withheld.includes(part)) continue;
    const placeholder = Symbol('as-hashed');
    kept.set(placeholder, part.value);
    if (sentAnyway.includes(part) && valid.has(part)) unaccepted.push(placeholder);
    mark(marks, payload, part.path, placeholder);
  }
  const readable = drafts.without();
  return {
    payload: marks.size === 0 ? readable : replaceMarked(readable, marks),
    unsendable,
    finish: converted => {
      const places = new Map<symbol, PayloadPath>();
      const data = settle(converted, kept, removals.placeholders, places, []);
      const refusal = drafts.refusal();
      return {
        data,
        withheld: refusal
          ? [refusal]
          : withheld.flatMap(part => {
              const draft = drafts.notice(part.path);
              if (draft) return [draft];
              const placeholder = removals.placeholderFor(part.path);
              const place = placeholder ? places.get(placeholder) : part.path;
              return place ? [notice(step, part, jsonPath(place), removals.isListEntry(part.path))] : [];
            }),
        incomplete: incomplete || refusal !== undefined,
        unaccepted: unaccepted.map(placeholder => places.get(placeholder)).filter(place => place !== undefined),
        drifts: hashedDrifts(step, parts, unsendable, withheld, sentAnyway),
      };
    },
  };
}

/** Whether the part records something agreed, which is sent as written whatever the older release accepts. */
function isCommitted(step: HashedStep, path: PayloadPath): boolean {
  if (step.direction === 'request') return false;
  // A finalized result holds its one committed proposal as `proposal`; drafts are in `proposals`.
  return (
    COMMITMENT_TOOLS.has(step.toolName) ||
    (step.toolName === 'refine_proposals' && path[0] === 'results' && path[2] === 'proposal')
  );
}

// ---------------------------------------------------------------- the decision

/**
 * Parts the peer's release rejects for something its author's release defines,
 * and which of them are valid in their author's release.
 */
function unsendableParts(
  step: HashedStep,
  parts: CoveredPart[]
): { unsendable: CoveredPart[]; valid: ReadonlySet<CoveredPart> } {
  const { toolName, direction, payload, authored, authoredIn, upper, lower } = step;
  const readable = withoutForeignMembers(toolName, direction, payload, [authoredIn, upper], lower);
  const rejected = violations(getValidator(toolName, direction, lower), readable);
  const suspects = parts.filter(part => rejected.some(within(part.path)));
  const valid = new Set<CoveredPart>();
  if (suspects.length === 0) return { unsendable: [], valid };
  const invalidAnyway = violations(getValidator(toolName, direction, authoredIn), authored);
  let conversion: ReturnType<typeof projectAnswer> | undefined;
  const unsendable = suspects.filter(part => {
    const origin = pathOf(authored, part.value);
    if (origin && !invalidAnyway.some(within(origin))) {
      valid.add(part);
      return true;
    }
    // The part breaks its own release's schema, so the older release's verdict
    // proves nothing. What the conversion would have to take out does.
    conversion ??= projectAnswer(toolName, direction, payload, upper, lower);
    const at = jsonPath(part.path);
    return conversion.dropped.some(
      drop => (drop.path.startsWith(`${at}.`) || drop.path.startsWith(`${at}[`)) && !conversion!.open.has(drop.path)
    );
  });
  return { unsendable, valid };
}

function violations(validate: ValidateFunction | undefined, payload: unknown): string[] {
  if (!validate || validate(payload)) return [];
  return (validate.errors ?? []).map(error => error.instancePath);
}

function within(path: PayloadPath): (pointer: string) => boolean {
  const root = pointer(path);
  return pointer => pointer === root || pointer.startsWith(`${root}/`);
}

/** Where `wanted` itself is in `payload`. */
function pathOf(payload: unknown, wanted: object): PayloadPath | undefined {
  const seen = new WeakSet<object>();
  const visit = (value: unknown, path: PayloadPath): PayloadPath | undefined => {
    if (value === wanted) return path;
    if (value === null || typeof value !== 'object' || seen.has(value)) return undefined;
    seen.add(value);
    let found: PayloadPath | undefined;
    mapData(value, (key, entry) => {
      found ??= visit(entry, [...path, Array.isArray(value) ? Number(key) : key]);
      return entry;
    });
    return found;
  };
  return visit(payload, []);
}

// ---------------------------------------------------------------- leaving parts out

type Marks = Map<object, Map<string, symbol>>;

function valueAt(payload: unknown, path: PayloadPath): unknown {
  return path.reduce<unknown>(
    (value, segment) =>
      value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[segment] : undefined,
    payload
  );
}

/** A copy of `payload` whose object at `path` lacks `names`. */
function withoutMembers(payload: unknown, path: PayloadPath, names: ReadonlySet<string>): unknown {
  const [segment, ...rest] = path;
  if (segment === undefined) {
    return Object.fromEntries(Object.entries(payload as object).filter(([name]) => !names.has(name)));
  }
  const copy = Array.isArray(payload) ? [...payload] : { ...(payload as object) };
  const members = copy as Record<string | number, unknown>;
  members[segment] = withoutMembers(members[segment], rest, names);
  return copy;
}

function mark(marks: Marks, payload: unknown, path: PayloadPath, placeholder: symbol): void {
  const holder = valueAt(payload, path.slice(0, -1)) as object;
  const members = marks.get(holder) ?? new Map<string, symbol>();
  if (!members.has(String(path.at(-1)))) members.set(String(path.at(-1)), placeholder);
  marks.set(holder, members);
}

/** What has to go so that the rest of the payload still has the shape the older release requires. */
class Removals {
  readonly marks: Marks = new Map();
  readonly placeholders = new Set<symbol>();
  private readonly removed: Array<{ path: PayloadPath; placeholder: symbol }> = [];

  constructor(private readonly step: HashedStep) {}

  /** Leave out the part at `path`, or the nearest thing around it that is optional. False when nothing is. */
  add(path: PayloadPath): boolean {
    if (this.placeholderFor(path)) return true;
    const { toolName, direction, lower, payload } = this.step;
    let at = path;
    while (at.length > 0) {
      const holderPath = at.slice(0, -1);
      const holder = valueAt(payload, holderPath);
      if (Array.isArray(holder)) {
        const gone = this.removed.filter(
          entry => entry.path.length === at.length && within(holderPath)(pointer(entry.path))
        ).length;
        const fewest = fewestItemsAt(toolName, direction, lower, payload, holderPath);
        if (holder.length - gone - 1 >= fewest) return this.remove(at);
      } else {
        const linked = this.linkedMembers(holderPath, String(at.at(-1)));
        if (linked) {
          this.remove(at);
          for (const member of linked) this.remove([...holderPath, member]);
          return true;
        }
      }
      at = holderPath;
    }
    return false;
  }

  /**
   * The members the older release allows only together with `member`, so that
   * they go with it. Undefined when it requires `member`, or one of those.
   */
  private linkedMembers(holderPath: PayloadPath, member: string): string[] | undefined {
    const { toolName, direction, lower, payload } = this.step;
    const validate = getValidator(toolName, direction, lower);
    const gone = new Set([member]);
    // Each pass finds the members that depended on the last ones taken out.
    for (;;) {
      const attempt = withoutMembers(payload, holderPath, gone);
      if (!validate || validate(attempt)) break;
      const at = pointer(holderPath);
      const missing = (validate.errors ?? []).filter(
        error => error.instancePath === at && gone.has(String(error.params.missingProperty))
      );
      if (missing.some(error => error.keyword === 'required')) return undefined;
      const dependents = missing.filter(error => error.keyword === 'dependencies').map(error => error.params.property);
      const found = dependents.filter((name): name is string => typeof name === 'string' && !gone.has(name));
      if (found.length === 0) break;
      for (const name of found) gone.add(name);
    }
    gone.delete(member);
    return [...gone];
  }

  /** The placeholder that stands for `path`: its own, or that of something around it. */
  placeholderFor(path: PayloadPath): symbol | undefined {
    return this.removed.find(entry => within(entry.path)(pointer(path)))?.placeholder;
  }

  /** Whether what was left out for `path` is one entry of a list that stays. */
  isListEntry(path: PayloadPath): boolean {
    return typeof this.removed.find(entry => within(entry.path)(pointer(path)))?.path.at(-1) === 'number';
  }

  private remove(path: PayloadPath): true {
    const placeholder = Symbol('withheld');
    this.placeholders.add(placeholder);
    this.removed.push({ path, placeholder });
    mark(this.marks, this.step.payload, path, placeholder);
    return true;
  }
}

function pointer(path: PayloadPath): string {
  return path.map(segment => `/${String(segment).replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');
}

function replaceMarked(value: unknown, marks: Marks): unknown {
  if (value === null || typeof value !== 'object') return value;
  const members = marks.get(value);
  return mapData(value, (key, entry) => members?.get(key) ?? replaceMarked(entry, marks));
}

/** Put kept parts back, drop withheld ones, and note where each one is or was. */
function settle(
  value: unknown,
  kept: ReadonlyMap<symbol, unknown>,
  withheld: ReadonlySet<symbol>,
  places: Map<symbol, PayloadPath>,
  path: PayloadPath
): unknown {
  if (typeof value === 'symbol') {
    if (!kept.has(value)) return value;
    places.set(value, path);
    return kept.get(value);
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    let changed = false;
    for (const item of value) {
      if (withheld.has(item)) {
        places.set(item, path);
        changed = true;
        continue;
      }
      const next = settle(item, kept, withheld, places, [...path, items.length]);
      if (next !== item) changed = true;
      items.push(next);
    }
    return changed ? items : value;
  }
  const gone: string[] = [];
  const settled = mapData(value, (key, entry) => {
    const at = [...path, key];
    if (typeof entry === 'symbol' && withheld.has(entry)) {
      places.set(entry, at);
      gone.push(key);
      return entry;
    }
    return settle(entry, kept, withheld, places, at);
  });
  if (gone.length === 0) return settled;
  const rest: Record<string, unknown> = { ...(settled as Record<string, unknown>) };
  for (const key of gone) delete rest[key];
  return rest;
}

// ---------------------------------------------------------------- draft proposals

/** The draft proposals of an answer that the peer's release cannot carry. */
class Drafts {
  /** Index of each draft left out, by the list it was in. */
  private readonly gone = new Map<string, { list: PayloadPath; indexes: Set<number> }>();
  private readonly here: string;
  private readonly readableIn: string;

  constructor(private readonly step: HashedStep) {
    this.here = adcpMinorLine(step.lower) ?? step.lower;
    this.readableIn = adcpMinorLine(step.upper) ?? step.upper;
  }

  /** Leave out the draft that holds the part at `path`. False when no draft does. */
  leaveOut(path: PayloadPath): boolean {
    const draft = this.draftAround(path);
    if (!draft) return false;
    const { list, index } = draft;
    const entry = this.gone.get(pointer(list)) ?? { list, indexes: new Set<number>() };
    entry.indexes.add(index);
    this.gone.set(pointer(list), entry);
    return true;
  }

  private draftAround(path: PayloadPath): { list: PayloadPath; index: number } | undefined {
    const { toolName, direction } = this.step;
    if (direction === 'request' || !DRAFT_TOOLS.has(toolName)) return undefined;
    const depth = toolName === 'request_proposals' ? 0 : 2;
    const index = path[depth + 1];
    if (depth === 2 && path[0] !== 'results') return undefined;
    if (path[depth] !== 'proposals' || typeof index !== 'number') return undefined;
    return { list: path.slice(0, depth + 1), index };
  }

  /** The payload without them, in the form the peer's release has for what is left. */
  without(): unknown {
    const { payload } = this.step;
    if (this.gone.size === 0) return payload;
    const root = this.gone.get(pointer(['proposals']));
    return mapData(payload as object, (key, entry) => {
      if (key === 'proposals' && root) return this.remaining(root);
      if (key !== 'results' || !Array.isArray(entry)) return entry;
      return mapData(entry, (index, result) => {
        const list = this.gone.get(pointer(['results', Number(index), 'proposals']));
        return list ? this.refined(result as Record<string, unknown>, list) : result;
      });
    });
  }

  private remaining({ list, indexes }: { list: PayloadPath; indexes: ReadonlySet<number> }): unknown[] {
    return (valueAt(this.step.payload, list) as unknown[]).filter((_, index) => !indexes.has(index));
  }

  /**
   * One source's result without the drafts that cannot be read. `revised`
   * promises as many drafts as were asked for, so fewer make it `partial`, and
   * none `unable`. A constraint the seller did not meet stays the reason.
   */
  private refined(
    result: Record<string, unknown>,
    gone: { list: PayloadPath; indexes: ReadonlySet<number> }
  ): Record<string, unknown> {
    const { proposals: _drafts, reason_code, reason, ...rest } = result;
    const proposals = this.remaining(gone);
    const ids = this.idsOf(gone);
    const count = gone.indexes.size === 1 ? 'a draft' : `${gone.indexes.size} drafts`;
    const why =
      `The seller did revise this proposal, but ${count} (${ids.join(', ')}) ${gone.indexes.size === 1 ? 'has' : 'have'} ` +
      `terms AdCP ${this.here} cannot carry. AdCP ${this.readableIn} is needed to read ${gone.indexes.size === 1 ? 'it' : 'them'}.`;
    const told = typeof reason === 'string' && reason ? `${reason} ${why}` : why;
    if (proposals.length > 0) {
      return {
        ...rest,
        outcome: 'partial',
        proposals,
        reason_code: reason_code ?? 'alternatives_unavailable',
        reason: told,
      };
    }
    const unmet =
      reason_code === 'constraint_unsatisfiable' &&
      (rest.unsatisfied_constraints !== undefined || rest.unsatisfied_product_changes !== undefined);
    return { ...rest, outcome: 'unable', reason_code: unmet ? reason_code : 'unsupported_dimension', reason: told };
  }

  /** The error the answer becomes when it holds no result the peer can read. */
  refusal(): WithheldNotice | undefined {
    const { payload, toolName } = this.step;
    const lists = [...this.gone.values()];
    if (lists.length === 0 || lists.some(list => this.remaining(list).length > 0)) return undefined;
    const results = valueAt(payload, ['results']);
    // A result the seller itself could not revise is one the peer can read.
    if (toolName === 'refine_proposals' && Array.isArray(results) && results.length > lists.length) return undefined;
    const ids = lists.flatMap(list => this.idsOf(list));
    const named = ids.length > 10 ? `${ids.slice(0, 10).join(', ')} and ${ids.length - 10} more` : ids.join(', ');
    return {
      code: 'VERSION_UNSUPPORTED',
      message:
        `The seller made ${ids.length === 1 ? 'a draft proposal' : `${ids.length} draft proposals`} (${named}), but AdCP ` +
        `${this.here} cannot carry ${ids.length === 1 ? 'its' : 'their'} terms as they were hashed. ` +
        `Retry at AdCP ${this.readableIn} with a new idempotency_key.`,
      field: toolName === 'refine_proposals' ? 'results' : 'proposals',
      details: { proposal_ids: ids, readable_in: this.readableIn },
    };
  }

  private idsOf({ list, indexes }: { list: PayloadPath; indexes: ReadonlySet<number> }): string[] {
    return [...indexes].map(index => {
      const id = valueAt(this.step.payload, [...list, index, 'proposal_id']);
      return typeof id === 'string' ? id : jsonPath([...list, index]);
    });
  }

  /** What the peer is told about the draft that holds the part at `path`. */
  notice(path: PayloadPath): WithheldNotice | undefined {
    const draft = this.draftAround(path);
    if (!draft) return undefined;
    const field = jsonPath(draft.list);
    const [id] = this.idsOf({ list: draft.list, indexes: new Set([draft.index]) });
    return {
      code: 'VERSION_UNSUPPORTED',
      message:
        `Draft proposal ${id} was left out of ${field}. Its terms are covered by a digest and use something AdCP ` +
        `${this.here} does not define, so they cannot be sent as they were hashed. ` +
        `AdCP ${this.readableIn} is needed to read it.`,
      field,
      details: { proposal_id: id!, readable_in: this.readableIn },
    };
  }
}

// ---------------------------------------------------------------- checking the rest of the answer

const STAND_IN_TERMS = {
  brand: { domain: 'example.com' },
  purchases: [
    {
      product_id: 'product',
      pricing_option_id: 'price',
      pricing: { pricing_option_id: 'price', pricing_model: 'cpm', currency: 'USD', fixed_price: 1 },
      start_time: '2026-01-01T00:00:00Z',
      end_time: '2026-01-02T00:00:00Z',
    },
  ],
  start_time: '2026-01-01T00:00:00Z',
  end_time: '2026-01-02T00:00:00Z',
  // Required in the terms of a cancellation, and allowed in all others.
  cancellation_terms: { effective_at: '2026-01-01T00:00:00Z' },
};
const STAND_IN_DIGEST = `sha256:${'0'.repeat(64)}`;
const STAND_IN_GRANT = {
  rights_id: 'rights',
  rights_agent: { url: 'https://example.com/', id: 'agent' },
  uses: ['likeness'],
  // The answers to `acquire_rights` and `update_rights` require the rest.
  rights_holder: { domain: 'example.com' },
  valid_from: '2026-01-01T00:00:00Z',
  valid_until: '2026-01-02T00:00:00Z',
  approval_status: 'approved',
  grant_status: 'active',
  content_digest: STAND_IN_DIGEST,
  attestation_refs: [
    {
      issuer: { type: 'brand', brand: { domain: 'example.com' } },
      claim_type: 'https://adcontextprotocol.org/claims/rights/grant',
      subject: {
        type: 'resource',
        resource_type: 'https://adcontextprotocol.org/claims/subjects/rights-grant',
        namespace: 'https://example.com',
        id: 'rights',
        content_digest: STAND_IN_DIGEST,
      },
      locator: { type: 'credential_uri', credential_uri: 'https://example.com/credential' },
    },
  ],
};
const STAND_IN_MANIFEST = { format_kind: 'image', assets: {} };

/** An object every release with digests accepts, by the member that holds the part. */
const STAND_INS: Readonly<Record<string, object>> = {
  commercial_terms: STAND_IN_TERMS,
  rights_constraint: STAND_IN_GRANT,
  rights: STAND_IN_GRANT,
  creative_manifest: STAND_IN_MANIFEST,
  creative_manifests: STAND_IN_MANIFEST,
};

/**
 * The answer as a strict check against its release should see it: at each of
 * `paths`, and nowhere else, what was sent although the release does not accept
 * it is replaced by an object the release accepts. The check then still covers
 * every other member, and the shape around those parts.
 */
export function withStandIns(answer: unknown, paths: readonly PayloadPath[]): unknown {
  return paths.reduce((copy, path) => {
    const standIn = STAND_INS[String(path.filter(segment => typeof segment === 'string').at(-1))];
    const part = valueAt(answer, path);
    return standIn && part !== null && typeof part === 'object' ? replaceAt(copy, path, standIn) : copy;
  }, answer);
}

function replaceAt(value: unknown, [segment, ...rest]: PayloadPath, replacement: object): unknown {
  if (segment === undefined) return replacement;
  return mapData(value as object, (key, entry) =>
    key === String(segment) ? replaceAt(entry, rest, replacement) : entry
  );
}

// ---------------------------------------------------------------- telling the peer and the seller

export function jsonPath(path: PayloadPath): string {
  return path.reduce<string>(
    (text, segment) => (typeof segment === 'number' ? `${text}[${segment}]` : text ? `${text}.${segment}` : segment),
    ''
  );
}

function notice(step: HashedStep, part: CoveredPart, field: string, entry: boolean): WithheldNotice {
  const details: Record<string, string> = {};
  for (let depth = 0; depth <= part.path.length; depth++) {
    const around = valueAt(step.payload, part.path.slice(0, depth)) as Record<string, unknown>;
    for (const name of Array.isArray(around) ? [] : IDENTIFIERS) {
      if (typeof around[name] === 'string') details[name] = around[name];
    }
  }
  const readableIn = adcpMinorLine(step.upper) ?? step.upper;
  return {
    code: 'VERSION_UNSUPPORTED',
    message:
      `${entry ? `An entry of ${field}` : field} was left out. It is covered by a digest and uses something AdCP ` +
      `${adcpMinorLine(step.lower) ?? step.lower} does not define, so it cannot be sent as it was hashed. ` +
      `Read it at AdCP ${readableIn}.`,
    field,
    details: { ...details, readable_in: readableIn },
  };
}

function hashedDrifts(
  step: HashedStep,
  parts: CoveredPart[],
  unsendable: CoveredPart[],
  withheld: CoveredPart[],
  sentAnyway: CoveredPart[]
): VersionDrift[] {
  const { toolName, direction, payload, upper, lower } = step;
  const drifts: VersionDrift[] = [];
  const release = adcpMinorLine(lower) ?? lower;
  const conversion = projectAnswer(toolName, direction, payload, upper, lower);
  const asWritten = parts.filter(part => !unsendable.includes(part));
  const undeclared = [...conversion.dropped.map(drop => drop.path), ...conversion.kept].filter(path =>
    asWritten.some(part => path.startsWith(`${jsonPath(part.path)}.`) || path.startsWith(`${jsonPath(part.path)}[`))
  );
  if (undeclared.length > 0) {
    drifts.push({
      type: 'version_undeclared_fields_sent',
      message:
        `${toolName}: sent ${undeclared.length} field(s) AdCP ${release} does not define, because a digest covers ` +
        `them: ${undeclared.join(', ')}.`,
      undeclaredFields: undeclared,
      fromVersion: upper,
      toVersion: lower,
    });
  }
  if (withheld.length > 0) {
    const paths = withheld.map(part => jsonPath(part.path));
    drifts.push({
      type: 'version_hashed_terms_withheld',
      message:
        `${toolName}: withheld ${paths.join(', ')}. A digest covers what is there, and AdCP ${release} cannot carry ` +
        `it as it was hashed. The caller was told to read it at AdCP ${adcpMinorLine(upper) ?? upper}.`,
      strippedFields: paths,
      fromVersion: upper,
      toVersion: lower,
    });
  }
  if (sentAnyway.length > 0) {
    const paths = sentAnyway.map(part => jsonPath(part.path));
    drifts.push({
      type: 'version_hashed_terms_sent_unaccepted',
      message:
        `${toolName}: sent ${paths.join(', ')} as it was hashed although AdCP ${release} does not accept it, because ` +
        `the call changed something and its answer has no form without it. A caller that validates against AdCP ` +
        `${release} sees an error there.`,
      undeclaredFields: paths,
      fromVersion: upper,
      toVersion: lower,
    });
  }
  return drifts;
}
