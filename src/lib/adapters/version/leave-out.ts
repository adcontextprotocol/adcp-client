/**
 * What has to go with a part that is left out of an answer, so that the rest
 * still has the shape the release requires: the nearest thing around the part
 * that is optional, and the members the release allows only together with it.
 */

import type { ErrorObject, ValidateFunction } from 'ajv';
import { Edits, REMOVED, jsonPointer, type PayloadPath } from './payload-paths';

export interface LeftOut {
  /** For each part, what goes: the part itself or something around it. Undefined when the answer needs the part. */
  gone: ReadonlyMap<PayloadPath, PayloadPath | undefined>;
  /** Members that go too, because the release allows them only beside what went. */
  linked: PayloadPath[];
}

/**
 * Take all of `parts` out, let the release say what the rest now lacks, and
 * widen what is taken out until it lacks nothing. Each round checks the whole
 * payload once, so the cost depends on how deep the parts are and not on how
 * many there are.
 */
export function leaveOut(
  payload: unknown,
  parts: readonly PayloadPath[],
  validate: ValidateFunction | undefined
): LeftOut {
  const gone = new Map<PayloadPath, PayloadPath | undefined>(parts.map(part => [part, part]));
  // A linked member, and the member of the same object it goes with.
  const linked = new Map<string, { path: PayloadPath; because: string }>();
  for (;;) {
    const edits = new Edits();
    const taken = new Map<string, PayloadPath>();
    for (const path of [...gone.values(), ...[...linked.values()].map(entry => entry.path)]) {
      if (!path) continue;
      edits.set(path, REMOVED);
      taken.set(jsonPointer(path), path);
    }
    const holders = new Map<string, PayloadPath>();
    const rest = edits.apply(payload, (to, from) => holders.set(jsonPointer(to), from));
    if (!validate || validate(rest)) break;

    const needed = new Set<string>();
    let changed = false;
    for (const error of validate.errors ?? []) {
      const holder = holders.get(error.instancePath);
      if (!holder) continue;
      const missing = [...holder, String(error.params.missingProperty)];
      const dependent = [...holder, String(error.params.property)];
      if (error.keyword === 'minItems') {
        for (const path of taken.values()) if (isDirectlyIn(path, holder)) needed.add(jsonPointer(path));
      } else if (!taken.has(jsonPointer(missing))) {
        continue;
      } else if (error.keyword === 'required') {
        // What a linked member goes with cannot go when the member is needed.
        for (let at: string | undefined = jsonPointer(missing); at !== undefined; at = linked.get(at)?.because) {
          needed.add(at);
        }
      } else if (isDependency(error) && !taken.has(jsonPointer(dependent))) {
        linked.set(jsonPointer(dependent), { path: dependent, because: jsonPointer(missing) });
        changed = true;
      }
    }
    for (const [part, path] of gone) {
      if (!path || !needed.has(jsonPointer(path))) continue;
      gone.set(part, path.length > 1 ? path.slice(0, -1) : undefined);
      changed = true;
    }
    for (const [at, entry] of linked) {
      if (needed.has(at) || needed.has(entry.because)) linked.delete(at);
    }
    if (!changed) break;
  }
  return { gone, linked: [...linked.values()].map(entry => entry.path) };
}

function isDirectlyIn(path: PayloadPath, holder: PayloadPath): boolean {
  return path.length === holder.length + 1 && jsonPointer(path.slice(0, -1)) === jsonPointer(holder);
}

function isDependency(error: ErrorObject): boolean {
  return error.keyword === 'dependencies' || error.keyword === 'dependentRequired';
}
