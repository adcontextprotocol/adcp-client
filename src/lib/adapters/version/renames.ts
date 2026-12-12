/**
 * Declarative field renames between two AdCP releases.
 *
 * A rename moves a value from the path a newer release uses to the path an
 * older release uses, or back. The translation chain applies the renames of a
 * step before the schema projection on the way down, and before the
 * hand-written upward adapter on the way up, so a renamed field reaches the
 * older release under its own name instead of being removed as undeclared.
 *
 * AdCP 4.0 renames and removes fields that 3.x defines, and the spec plans a
 * machine-readable rename map for them. The SDK registers no renames of its
 * own: a map is registered here once the spec publishes it, one per step
 * between consecutive lines (`4.0` to `3.3`, say). Until then every
 * cross-major difference is handled by the schema projection, which removes
 * and reports what the older release cannot express.
 */

import { adcpMinorLine } from './negotiate';

/** One field rename between a newer and an older release. */
export interface ReleaseFieldRename {
  /** AdCP tool whose payload carries the field (snake_case, e.g. `get_products`). */
  tool: string;
  /** Which payload the field is in. */
  direction: 'request' | 'response';
  /**
   * Path in the newer release, dot-separated. `[]` walks every item of an
   * array (`packages[].bid_price`).
   */
  newer: string;
  /** Path in the older release, in the same form. */
  older: string;
}

/** The renames between two consecutive AdCP lines. */
export interface ReleaseRenameMap {
  /** Newer `MAJOR.MINOR` line, e.g. `'4.0'`. */
  newer: string;
  /** Older `MAJOR.MINOR` line, e.g. `'3.3'`. */
  older: string;
  renames: readonly ReleaseFieldRename[];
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

const REGISTRY = new Map<string, CompiledRename[]>();

function stepKey(newer: string, older: string): string {
  return `${newer}>${older}`;
}

function parsePath(path: string, field: string): string[] {
  if (typeof path !== 'string' || path.length === 0) {
    throw new TypeError(`${field} must be a non-empty dot path`);
  }
  const segments = path.replace(/\[\]/g, '.[]').split('.');
  for (const segment of segments) {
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
  REGISTRY.set(stepKey(newer, older), map.renames.map(compile));
}

/** Remove the renames registered between two lines. */
export function unregisterReleaseRenameMap(newer: string, older: string): void {
  REGISTRY.delete(stepKey(newer, older));
}

function isRecord(value: unknown): value is Record<string, unknown> {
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
 * Move `from` to `to` inside `value`, below `shared`. A value is moved only
 * when the source exists and the target does not, so a payload that already
 * carries the target name is never overwritten.
 */
function move(value: unknown, shared: string[], from: string[], to: string[], moved: { count: number }): unknown {
  if (shared.length > 0) {
    const [head, ...rest] = shared;
    if (head === '[]') {
      if (!Array.isArray(value)) return value;
      let changed = false;
      const out = value.map(item => {
        const next = move(item, rest, from, to, moved);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? out : value;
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
  if (!renames?.length) return { value: payload, moved };
  let current: unknown = payload;
  for (const rename of renames) {
    if (rename.tool !== toolName || rename.direction !== direction) continue;
    const counter = { count: 0 };
    const [from, to] = mode === 'down' ? [rename.newerTail, rename.olderTail] : [rename.olderTail, rename.newerTail];
    current = move(current, rename.shared, from, to, counter);
    if (counter.count > 0) {
      moved.push(mode === 'down' ? { from: rename.newer, to: rename.older } : { from: rename.older, to: rename.newer });
    }
  }
  return { value: current as T, moved };
}
