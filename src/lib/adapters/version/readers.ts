/**
 * Which releases can carry what a digest covers exactly as it was hashed.
 */

import { toReleasePrecisionVersion } from '../../version';
import { getValidator, type Direction } from '../../validation/schema-loader';
import type { CoveredPart } from './digests';
import { adcpMinorLine, compareAdcpMinorLines, parseAdcpRelease } from './negotiate';
import { enclosing, jsonPointer, locate, type PayloadPath } from './payload-paths';
import { withoutForeignMembers } from './schema-projection';

/** A payload in one release. */
export interface PayloadForm {
  release: string;
  payload: unknown;
}

/** What a release holds against a part, as `path keyword` relative to it. */
type Objections = ReadonlySet<string>;

export class Readers {
  /** The releases above the peer's that a caller can ask for, oldest first. */
  private readonly candidates: ReadonlyArray<{ version: string; form: PayloadForm }>;
  private readonly found = new Map<PayloadForm, ReadonlyMap<object, Objections>>();

  /**
   * `forms` holds the payload in each release it was converted through, its
   * author's own first; the covered parts are the same objects in all of them.
   * `served` lists the releases the seller serves, when that is known.
   */
  constructor(
    private readonly toolName: string,
    private readonly direction: Direction,
    private readonly forms: readonly PayloadForm[],
    private readonly parts: readonly CoveredPart[],
    private readonly served?: readonly string[]
  ) {
    const inLine = (version: string) => forms.find(form => adcpMinorLine(form.release) === adcpMinorLine(version));
    this.candidates = (served ?? forms.map(form => form.release))
      .flatMap(version => {
        const form = inLine(version);
        return form ? [{ version: toReleasePrecisionVersion(version), form }] : [];
      })
      .sort(
        (a, b) =>
          compareAdcpMinorLines(a.version, b.version) ||
          Number(isPrerelease(a.version)) - Number(isPrerelease(b.version))
      );
  }

  /** Whether the seller's releases are known, so that it can be told what to ask this seller for. */
  get known(): boolean {
    return this.served !== undefined;
  }

  /** Whether the part follows the schema of the release its author wrote it in, or of the one it is converted from. */
  isValid(part: CoveredPart): boolean {
    return [this.forms[0]!, this.forms.at(-1)!].some(form => this.objections(form).get(part.value)?.size === 0);
  }

  /** The releases that carry all of `parts`, oldest first, written as a caller asks for them. */
  of(parts: readonly CoveredPart[]): string[] {
    return this.candidates
      .filter(({ form }) => parts.every(part => this.accepts(form, part)))
      .map(entry => entry.version);
  }

  /** The release that carries the most of `groups` whole, and which ones. */
  best(groups: ReadonlyArray<readonly CoveredPart[]>): { release: string; carried: number[] } | undefined {
    let best: { release: string; carried: number[] } | undefined;
    for (const { version, form } of this.candidates) {
      const carried = groups.flatMap((group, index) => (group.every(part => this.accepts(form, part)) ? [index] : []));
      if (carried.length > (best?.carried.length ?? 0)) best = { release: version, carried };
    }
    return best;
  }

  /** A part that no release accepts still reaches one that holds no more against it than its author's own does. */
  private accepts(form: PayloadForm, part: CoveredPart): boolean {
    const objections = [...(this.objections(form).get(part.value) ?? [])];
    if (objections.length === 0) return true;
    const own = this.objections(this.forms[0]!).get(part.value);
    return !this.isValid(part) && objections.every(objection => own?.has(objection));
  }

  private objections(form: PayloadForm): ReadonlyMap<object, Objections> {
    const cached = this.found.get(form);
    if (cached) return cached;
    const places = locate(form.payload, new Set(this.parts.map(part => part.value)));
    const payload =
      form === this.forms[0]
        ? form.payload
        : withoutForeignMembers(this.toolName, this.direction, form.payload, [this.forms[0]!.release], form.release);
    const found = objectionsTo(
      this.toolName,
      this.direction,
      { release: form.release, payload },
      [...places].map(([value, path]) => ({ value, path }))
    );
    this.found.set(form, found);
    return found;
  }
}

/** What the form's release rejects inside each of `parts`. */
export function objectionsTo(
  toolName: string,
  direction: Direction,
  form: PayloadForm,
  parts: ReadonlyArray<{ value: object; path: PayloadPath }>
): Map<object, Set<string>> {
  const found = new Map(parts.map(part => [part.value, new Set<string>()]));
  const validate = getValidator(toolName, direction, form.release);
  if (!validate || validate(form.payload)) return found;
  const around = enclosing(parts, jsonPointer);
  for (const { instancePath, keyword } of validate.errors ?? []) {
    const part = around(instancePath);
    if (part) found.get(part.value)!.add(`${instancePath.slice(jsonPointer(part.path).length)} ${keyword}`);
  }
  return found;
}

function isPrerelease(version: string): boolean {
  return parseAdcpRelease(version)?.prerelease !== undefined;
}
