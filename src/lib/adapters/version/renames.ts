/**
 * Declarative field renames between two AdCP releases.
 *
 * A rename moves a value from the path a newer release uses to the path an
 * older release uses, or back. The translation chain applies the renames of a
 * step before the schema projection on the way down, and before the
 * hand-written upward adapter on the way up, so a renamed field reaches the
 * older release under its own name instead of being removed as undeclared.
 *
 * AdCP 4.0 renames and removes fields that 3.x defines. The SDK ships the
 * `4.0` to `3.3` renames (`release-renames-4-0.ts`) until the spec publishes a
 * machine-readable map, which can replace them through
 * {@link registerReleaseRenameMap}. Every other cross-major difference is
 * handled by the schema projection, which removes and reports what the older
 * release cannot express.
 */

import { adcpMinorLine } from './negotiate';

/** One field rename between a newer and an older release. */
export interface ReleaseFieldRename {
  /** AdCP tool whose payload carries the field (snake_case, e.g. `get_products`), or `*` for every tool. */
  tool: string;
  /** Which payload the field is in. */
  direction: 'request' | 'response';
  /**
   * Path in the newer release, dot-separated. `[]` walks every item of an
   * array (`packages[].bid_price`). A leading `**` matches at any depth
   * (`**.postings[].occurred_date`), outside the buyer-owned `context` and `ext`.
   */
  newer: string;
  /** Path in the older release, in the same form. */
  older: string;
}

/** One enum value renamed between a newer and an older release. */
export interface ReleaseValueRename {
  /** AdCP tool whose payload carries the value, or `*` for every tool. */
  tool: string;
  direction: 'request' | 'response';
  /** Path of the string, in the form of {@link ReleaseFieldRename.newer}. `[]` may end it. */
  path: string;
  /** Value in the newer release. */
  newer: string;
  /** Value in the older release. */
  older: string;
  /** The older release accepts the newer value too, so it is not renamed on the way down. */
  olderAcceptsNewer?: boolean;
}

/** The renames between two consecutive AdCP lines. */
export interface ReleaseRenameMap {
  /** Newer `MAJOR.MINOR` line, e.g. `'4.0'`. */
  newer: string;
  /** Older `MAJOR.MINOR` line, e.g. `'3.3'`. */
  older: string;
  renames: readonly ReleaseFieldRename[];
  /** Enum values renamed between the two lines, applied after the field renames. */
  values?: readonly ReleaseValueRename[];
}

interface CompiledRename {
  tool: string;
  direction: 'request' | 'response';
  newer: string;
  older: string;
  /** Segments both paths share, `[]` included. */
  shared: string[];
  /** The newer path's segments after the shared prefix. */
  newerTail: string[];
  /** The older path's segments after the shared prefix. */
  olderTail: string[];
}

interface CompiledValueRename extends Omit<ReleaseValueRename, 'path'> {
  path: string;
  segments: string[];
}

const REGISTRY = new Map<string, { fields: CompiledRename[]; values: CompiledValueRename[] }>();

const ANY_DEPTH = '**';
const OPAQUE_KEYS = new Set(['context', 'ext']);

function stepKey(newer: string, older: string): string {
  return `${newer}>${older}`;
}

function parsePath(path: string, field: string): string[] {
  if (typeof path !== 'string' || path.length === 0) {
    throw new TypeError(`${field} must be a non-empty dot path`);
  }
  const segments = path.replace(/\[\]/g, '.[]').split('.');
  for (const [index, segment] of segments.entries()) {
    if (segment === ANY_DEPTH && index === 0 && segments.length > 1) continue;
    if (segment.length === 0 || (segment !== '[]' && !/^[A-Za-z0-9_$-]+$/.test(segment))) {
      throw new TypeError(`${field} ${JSON.stringify(path)} is not a dot path of field names and [] array steps`);
    }
  }
  if (segments[0] === '[]') throw new TypeError(`${field} ${JSON.stringify(path)} must start with a field name`);
  return segments;
}

function compile(rename: ReleaseFieldRename): CompiledRename {
  if (rename === null || typeof rename !== 'object') throw new TypeError('a rename must be an object');
  if (typeof rename.tool !== 'string' || rename.tool.length === 0) throw new TypeError('rename tool must be set');
  if (rename.direction !== 'request' && rename.direction !== 'response') {
    throw new TypeError(`rename direction must be request or response; received ${String(rename.direction)}`);
  }
  const newer = parsePath(rename.newer, 'rename newer path');
  const older = parsePath(rename.older, 'rename older path');
  let shared = 0;
  while (shared < newer.length - 1 && shared < older.length - 1 && newer[shared] === older[shared]) shared++;
  const newerTail = newer.slice(shared);
  const olderTail = older.slice(shared);
  if (newerTail.includes('[]') || olderTail.includes('[]')) {
    throw new TypeError(
      `rename ${rename.newer} -> ${rename.older} changes array nesting; only moves within the same array items are supported`
    );
  }
  if (newerTail.join('.') === olderTail.join('.')) {
    throw new TypeError(`rename ${rename.newer} -> ${rename.older} does not change the path`);
  }
  return {
    tool: rename.tool,
    direction: rename.direction,
    newer: rename.newer,
    older: rename.older,
    shared: newer.slice(0, shared),
    newerTail,
    olderTail,
  };
}

function compileValue(rename: ReleaseValueRename): CompiledValueRename {
  if (rename === null || typeof rename !== 'object') throw new TypeError('a value rename must be an object');
  if (typeof rename.tool !== 'string' || rename.tool.length === 0) throw new TypeError('rename tool must be set');
  if (rename.direction !== 'request' && rename.direction !== 'response') {
    throw new TypeError(`rename direction must be request or response; received ${String(rename.direction)}`);
  }
  for (const side of ['newer', 'older'] as const) {
    if (typeof rename[side] !== 'string' || rename[side].length === 0)
      throw new TypeError(`rename ${side} must be set`);
  }
  if (rename.newer === rename.older) throw new TypeError(`value rename at ${rename.path} does not change the value`);
  return { ...rename, segments: parsePath(rename.path, 'value rename path') };
}

function requireLine(value: string, field: string): string {
  const line = typeof value === 'string' ? adcpMinorLine(value) : undefined;
  if (!line || line !== value) throw new TypeError(`${field} must be a MAJOR.MINOR line such as '4.0'`);
  return line;
}

/**
 * Register the renames between two consecutive AdCP lines, replacing any map
 * already registered for that pair. Paths are validated when registered.
 *
 * @experimental The spec's rename map format is not final; this hook loads it
 * once published.
 */
export function registerReleaseRenameMap(map: ReleaseRenameMap): void {
  const newer = requireLine(map.newer, 'newer');
  const older = requireLine(map.older, 'older');
  if (!Array.isArray(map.renames)) throw new TypeError('renames must be an array');
  if (map.values !== undefined && !Array.isArray(map.values)) throw new TypeError('values must be an array');
  REGISTRY.set(stepKey(newer, older), {
    fields: map.renames.map(compile),
    values: (map.values ?? []).map(compileValue),
  });
}

/** Remove the renames registered between two lines. */
export function unregisterReleaseRenameMap(newer: string, older: string): void {
  REGISTRY.delete(stepKey(newer, older));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getPath(value: Record<string, unknown>, path: string[]): { found: boolean; value?: unknown } {
  let current: unknown = value;
  for (const segment of path) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return { found: false };
    current = current[segment];
  }
  return { found: true, value: current };
}

/** Copy-on-write: delete `path` from `value`, returning a new object along the path. */
function withoutPath(value: Record<string, unknown>, path: string[]): Record<string, unknown> {
  const [head, ...rest] = path;
  const out = { ...value };
  if (rest.length === 0) {
    delete out[head!];
    return out;
  }
  const child = out[head!];
  if (isRecord(child)) out[head!] = withoutPath(child, rest);
  return out;
}

/** Copy-on-write: set `path` on `value`, creating objects along the way. */
function withPath(value: Record<string, unknown>, path: string[], entry: unknown): Record<string, unknown> {
  const [head, ...rest] = path;
  const out = { ...value };
  if (rest.length === 0) {
    out[head!] = entry;
    return out;
  }
  const child = out[head!];
  out[head!] = withPath(isRecord(child) ? child : {}, rest, entry);
  return out;
}

/**
 * Copy-on-write `map`, read through property descriptors so no getter or custom
 * iterator runs. An array with an accessor or a missing element is left as is.
 */
function mapItems(value: unknown[], mapItem: (item: unknown) => unknown): unknown[] {
  const items: unknown[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !('value' in descriptor)) return value;
    items.push(descriptor.value);
  }
  const out = items.map(mapItem);
  return out.some((item, index) => item !== items[index]) ? out : value;
}

/**
 * Copy-on-write: apply `edit` to every object of `value`, outermost first.
 * Payloads are untrusted: a value that refers back to an ancestor is left as is
 * at the repeat, and accessor properties are never read.
 */
export function atAnyDepth(
  value: unknown,
  edit: (node: unknown) => unknown,
  ancestors = new WeakSet<object>()
): unknown {
  if (value === null || typeof value !== 'object' || ancestors.has(value)) return value;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return mapItems(value, item => atAnyDepth(item, edit, ancestors));
    let current = edit(value) as Record<string, unknown>;
    for (const key of Object.keys(current)) {
      if (OPAQUE_KEYS.has(key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(current, key)!;
      if (!('value' in descriptor)) continue;
      const next = atAnyDepth(descriptor.value, edit, ancestors);
      if (next !== descriptor.value) current = { ...current, [key]: next };
    }
    return current;
  } finally {
    ancestors.delete(value);
  }
}

/** Copy-on-write: replace the string `from` with `to` where `path` ends. */
function replaceValue(value: unknown, path: string[], from: string, to: string, moved: { count: number }): unknown {
  const [head, ...rest] = path;
  if (head === undefined) {
    if (value !== from) return value;
    moved.count++;
    return to;
  }
  if (head === ANY_DEPTH) return atAnyDepth(value, node => replaceValue(node, rest, from, to, moved));
  if (head === '[]') {
    if (!Array.isArray(value)) return value;
    const items = mapItems(value, item => replaceValue(item, rest, from, to, moved));
    // A list that held both names of one value now holds it twice.
    return items === value || rest.length > 0 ? items : items.filter((item, index) => items.indexOf(item) === index);
  }
  if (!isRecord(value) || !Object.hasOwn(value, head)) return value;
  const next = replaceValue(value[head], rest, from, to, moved);
  return next === value[head] ? value : { ...value, [head]: next };
}

/**
 * Move `from` to `to` inside `value`, below `shared`. A value is moved only
 * when the source exists and the target does not, so a payload that already
 * carries the target name is never overwritten.
 */
function move(value: unknown, shared: string[], from: string[], to: string[], moved: { count: number }): unknown {
  if (shared.length > 0) {
    const [head, ...rest] = shared;
    if (head === ANY_DEPTH) return atAnyDepth(value, node => move(node, rest, from, to, moved));
    if (head === '[]') {
      return Array.isArray(value) ? mapItems(value, item => move(item, rest, from, to, moved)) : value;
    }
    if (!isRecord(value) || !Object.hasOwn(value, head!)) return value;
    const next = move(value[head!], rest, from, to, moved);
    return next === value[head!] ? value : { ...value, [head!]: next };
  }
  if (!isRecord(value)) return value;
  const source = getPath(value, from);
  if (!source.found || getPath(value, to).found) return value;
  moved.count++;
  return withPath(withoutPath(value, from), to, source.value);
}

/**
 * Apply the renames registered for the step between `upper` and `lower` to a
 * payload. `'down'` moves newer paths to older ones; `'up'` moves them back.
 * Returns the original reference when nothing moves.
 */
export function applyReleaseRenames<T>(
  toolName: string,
  direction: 'request' | 'response',
  payload: T,
  step: { upper: string; lower: string },
  mode: 'down' | 'up'
): { value: T; moved: Array<{ from: string; to: string }> } {
  const upper = adcpMinorLine(step.upper);
  const lower = adcpMinorLine(step.lower);
  const renames = upper && lower ? REGISTRY.get(stepKey(upper, lower)) : undefined;
  const moved: Array<{ from: string; to: string }> = [];
  if (!renames || renames.fields.length + renames.values.length === 0) return { value: payload, moved };
  const applies = (rename: { tool: string; direction: 'request' | 'response' }): boolean =>
    (rename.tool === toolName || rename.tool === '*') && rename.direction === direction;
  let current: unknown = payload;
  for (const rename of renames.fields) {
    if (!applies(rename)) continue;
    const counter = { count: 0 };
    const [from, to] = mode === 'down' ? [rename.newerTail, rename.olderTail] : [rename.olderTail, rename.newerTail];
    current = move(current, rename.shared, from, to, counter);
    if (counter.count > 0) {
      moved.push(mode === 'down' ? { from: rename.newer, to: rename.older } : { from: rename.older, to: rename.newer });
    }
  }
  for (const rename of renames.values) {
    if (!applies(rename) || (mode === 'down' && rename.olderAcceptsNewer)) continue;
    const counter = { count: 0 };
    const [from, to] = mode === 'down' ? [rename.newer, rename.older] : [rename.older, rename.newer];
    current = replaceValue(current, rename.segments, from, to, counter);
    if (counter.count > 0) moved.push({ from: `${rename.path}=${from}`, to: `${rename.path}=${to}` });
  }
  return { value: current as T, moved };
}
