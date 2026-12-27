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
  details: Record<string, string>;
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
  /** Whether the call changed something, so that its answer must not become an error. */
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
    /** Whether a read's answer cannot do without what is withheld. */
    incomplete: boolean;
    drifts: VersionDrift[];
  };
}

/**
 * State-changing calls whose older answer shapes require the part that cannot
 * be sent. How each is answered is pending on adcontextprotocol/adcp-client#4111;
 * until then these two groups, and any other state-changing answer that cannot
 * do without the part (`build_creative` and its manifest), are converted as before.
 */
export const COMMITMENT_TOOLS: ReadonlySet<string> = new Set([
  'accept_proposal',
  'acquire_rights',
  'buy_products',
  'update_rights',
]);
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
  const unsendable = unsendableParts(step, parts);
  const removals = new Removals(step);
  const pending = COMMITMENT_TOOLS.has(toolName) || DRAFT_TOOLS.has(toolName);
  const removable = pending ? [] : unsendable.filter(part => removals.add(part.path));
  const incomplete = !step.mutating && removable.length < unsendable.length;
  const withheld = step.mutating ? removable : unsendable;
  const marks = removals.marks;
  const kept = new Map<symbol, unknown>();
  for (const part of parts) {
    if (unsendable.includes(part)) continue;
    const placeholder = Symbol('as-hashed');
    kept.set(placeholder, part.value);
    mark(marks, payload, part.path, placeholder);
  }
  return {
    payload: marks.size === 0 ? payload : replaceMarked(payload, marks),
    unsendable,
    finish: converted => {
      const fields = new Map<symbol, string>();
      const data = settle(converted, kept, removals.placeholders, fields, '');
      return {
        data,
        withheld: withheld.flatMap(part => {
          const placeholder = removals.placeholderFor(part.path);
          const field = placeholder ? fields.get(placeholder) : jsonPath(part.path);
          return field === undefined ? [] : [notice(step, part, field, removals.isListEntry(part.path))];
        }),
        incomplete,
        drifts: hashedDrifts(step, parts, unsendable, withheld),
      };
    },
  };
}

// ---------------------------------------------------------------- the decision

/** Parts the peer's release rejects for something its author's release defines. */
function unsendableParts(step: HashedStep, parts: CoveredPart[]): CoveredPart[] {
  const { toolName, direction, payload, authored, authoredIn, upper, lower } = step;
  const readable = withoutForeignMembers(toolName, direction, payload, [authoredIn, upper], lower);
  const rejected = violations(getValidator(toolName, direction, lower), readable);
  const suspects = parts.filter(part => rejected.some(within(part.path)));
  if (suspects.length === 0) return [];
  const invalidAnyway = violations(getValidator(toolName, direction, authoredIn), authored);
  let conversion: ReturnType<typeof projectAnswer> | undefined;
  return suspects.filter(part => {
    const origin = pathOf(authored, part.value);
    if (origin && !invalidAnyway.some(within(origin))) return true;
    // The part breaks its own release's schema, so the older release's verdict
    // proves nothing. What the conversion would have to take out does.
    conversion ??= projectAnswer(toolName, direction, payload, upper, lower);
    const at = jsonPath(part.path);
    return conversion.dropped.some(
      drop => (drop.path.startsWith(`${at}.`) || drop.path.startsWith(`${at}[`)) && !conversion!.open.has(drop.path)
    );
  });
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

/** Put kept parts back, drop withheld ones, and note where each withheld one was. */
function settle(
  value: unknown,
  kept: ReadonlyMap<symbol, unknown>,
  withheld: ReadonlySet<symbol>,
  fields: Map<symbol, string>,
  path: string
): unknown {
  if (typeof value === 'symbol') return kept.has(value) ? kept.get(value) : value;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    let changed = false;
    for (const item of value) {
      if (withheld.has(item)) {
        fields.set(item, path);
        changed = true;
        continue;
      }
      const next = settle(item, kept, withheld, fields, `${path}[${items.length}]`);
      if (next !== item) changed = true;
      items.push(next);
    }
    return changed ? items : value;
  }
  const gone: string[] = [];
  const settled = mapData(value, (key, entry) => {
    const at = path ? `${path}.${key}` : key;
    if (typeof entry === 'symbol' && withheld.has(entry)) {
      fields.set(entry, at);
      gone.push(key);
      return entry;
    }
    return settle(entry, kept, withheld, fields, at);
  });
  if (gone.length === 0) return settled;
  const rest: Record<string, unknown> = { ...(settled as Record<string, unknown>) };
  for (const key of gone) delete rest[key];
  return rest;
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
  withheld: CoveredPart[]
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
  return drifts;
}
