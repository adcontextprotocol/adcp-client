/** What a peer is told about terms it does not get because its release cannot carry them as they were hashed. */

import type { CoveredPart } from './digests';
import { adcpMinorLine } from './negotiate';
import type { Readers } from './readers';

/** One part left out of an answer, in the form an `errors[]` item takes. */
export interface WithheldNotice {
  code: 'VERSION_UNSUPPORTED';
  message: string;
  /** `correctable` when another release this seller serves can carry the part. */
  recovery: 'correctable' | 'terminal';
  /** Where the part would have been, or the list it was an entry of. */
  field: string;
  /** The identifiers of what it belongs to, and the releases that can carry it. */
  details: Record<string, string | string[]>;
}

const LISTED = 5;

/** Names what is meant, up to a handful of it. */
export function listed(names: readonly string[]): string {
  return names.length <= LISTED + 1
    ? names.join(', ')
    : `${names.slice(0, LISTED).join(', ')} and ${names.length - LISTED} more`;
}

/** What the errors about `parts` have in common: how to get them, if any release this seller serves carries them. */
export function readableIn(
  readers: Readers,
  parts: readonly CoveredPart[],
  pronoun: 'it' | 'them'
): { said: string; recovery: WithheldNotice['recovery']; details: WithheldNotice['details'] } {
  const releases = readers.of(parts);
  const [release] = releases;
  if (!release) {
    return { said: `No AdCP release this seller serves can carry ${pronoun}.`, recovery: 'terminal', details: {} };
  }
  return {
    said: `AdCP ${release} is needed to read ${pronoun}.`,
    recovery: 'correctable',
    details: { readable_in: release, ...(readers.known && { supported_versions: releases }) },
  };
}

export function lineOf(release: string): string {
  return adcpMinorLine(release) ?? release;
}
