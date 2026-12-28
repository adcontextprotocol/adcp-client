/**
 * Places in a JSON payload: how they are written, looked up and edited.
 *
 * Everything here works by path rather than by object, because a handler may
 * use one object in several places of its answer.
 */

import { mapData } from './digests';

/** One member name or list position after another, from the root of a payload. */
export type PayloadPath = ReadonlyArray<string | number>;

/** What goes over the wire for `value`: no undefined members, and no object that is in two places. */
export function asSerialized<T>(value: T): T {
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    // It cannot be sent either; that error is the transport's to report.
    return value;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The RFC 6901 form, as Ajv writes it. */
export function jsonPointer(path: PayloadPath): string {
  return path.map(segment => `/${String(segment).replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');
}

/** The form AdCP's `error.field` takes: `packages[0].targeting`. */
export function jsonPath(path: PayloadPath): string {
  return path.reduce<string>(
    (text, segment) => (typeof segment === 'number' ? `${text}[${segment}]` : text ? `${text}.${segment}` : segment),
    ''
  );
}

export function valueAt(payload: unknown, path: PayloadPath): unknown {
  return path.reduce<unknown>(
    (value, segment) =>
      value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[segment] : undefined,
    payload
  );
}

/** Where each of `wanted` is in `payload`. */
export function locate(payload: unknown, wanted: ReadonlySet<object>): Map<object, PayloadPath> {
  const found = new Map<object, PayloadPath>();
  const visit = (value: unknown, path: PayloadPath): void => {
    if (value === null || typeof value !== 'object') return;
    if (wanted.has(value)) found.set(value, path);
    mapData(value, (key, entry) => {
      visit(entry, [...path, Array.isArray(value) ? Number(key) : key]);
      return entry;
    });
  };
  visit(payload, []);
  return found;
}

/** Finds which of a set of places a written path is in or at. */
export function enclosing<T extends { path: PayloadPath }>(
  entries: Iterable<T>,
  write: typeof jsonPointer | typeof jsonPath
): (path: string) => T | undefined {
  const byPath = new Map([...entries].map(entry => [write(entry.path), entry]));
  const separators = write === jsonPointer ? '/' : '.[';
  return path => {
    for (let end = path.length; end >= 0; end--) {
      if (end < path.length && !separators.includes(path[end]!)) continue;
      const entry = byPath.get(path.slice(0, end));
      if (entry) return entry;
    }
    return undefined;
  };
}

export const REMOVED = Symbol('removed');

/** Replacements by place. One at a place hides those inside it. */
export class Edits {
  private readonly root: EditNode = {};

  set(path: PayloadPath, replacement: unknown): void {
    let node = this.root;
    for (const segment of path) {
      if (node.leaf) return;
      node.children ??= new Map();
      const next = node.children.get(String(segment)) ?? {};
      node.children.set(String(segment), next);
      node = next;
    }
    node.leaf ??= { replacement };
  }

  /**
   * A copy of `payload` with the replacements, sharing what they do not touch.
   * `moved` learns where each list or object that lost something is in the copy.
   */
  apply(payload: unknown, moved?: (to: PayloadPath, from: PayloadPath) => void): unknown {
    const visit = (value: unknown, node: EditNode, from: PayloadPath, to: PayloadPath): unknown => {
      if (node.leaf) return node.leaf.replacement;
      if (!node.children || value === null || typeof value !== 'object') return value;
      if ([...node.children.values()].some(child => child.leaf?.replacement === REMOVED)) moved?.(to, from);
      const list = Array.isArray(value);
      const entries: Array<[string, unknown]> = [];
      for (const [key, entry] of Object.entries(value)) {
        const child = node.children.get(key);
        const at = list ? entries.length : key;
        const next = child ? visit(entry, child, [...from, list ? Number(key) : key], [...to, at]) : entry;
        if (next !== REMOVED) entries.push([key, next]);
      }
      return list ? entries.map(([, entry]) => entry) : Object.fromEntries(entries);
    };
    return visit(payload, this.root, [], []);
  }
}

interface EditNode {
  leaf?: { replacement: unknown };
  children?: Map<string, EditNode>;
}
