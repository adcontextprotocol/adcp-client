/**
 * Values AdCP 4.0 writes in one form where 3.x allowed another, at any depth of
 * any tool's payload.
 *
 * On the way up every one becomes the 4.0 form, so a 4.0 client or handler
 * reads one shape. Nothing is needed on the way down: 3.2 and 3.3 accept the
 * 4.0 forms, and older releases don't define the fields. Fields and values with
 * a new name are in `release-renames-4-0.ts`; creative asset slots are wrapped
 * by `toArrayAssetSlots`; forms one tool has are adapters in `3.3/index.ts`.
 */

import { atAnyDepth, isRecord } from './renames';
import { mapPayloadStrings } from './schema-projection';
import type { Direction } from '../../validation/schema-loader';
import type { VersionDrift } from './types';

type Move = { from: string; to: string };

/** A lone audience value, `demographics: true` and a lone re-quote field become lists and objects. */
export function expandShorthands<T>(payload: T): { value: T; moved: Move[] } {
  const moved = new Map<string, Move>();
  const report = (from: string, to: string): void => void moved.set(from, { from, to });
  const value = atAnyDepth(payload, node => {
    if (!isRecord(node)) return node;
    let next = node;
    // `core/audience-characteristic.json`, the audience of an evidence record.
    const audience = node.audience;
    if (isRecord(audience) && typeof audience.dimension === 'string' && isScalar(audience.value)) {
      next = { ...next, audience: { ...audience, value: [audience.value] } };
      report('**.audience.value', '**.audience.value[0]');
    }
    // `true` was the 3.2 shorthand for `{ age: true }`, in overlay support and requirements.
    if (node.demographics === true) {
      next = { ...next, demographics: { age: true } };
      report('**.demographics=true', '**.demographics.age=true');
    }
    const { code, details } = node;
    if (code === 'REQUOTE_REQUIRED' && isRecord(details) && typeof details.envelope_field === 'string') {
      next = { ...next, details: { ...details, envelope_field: [details.envelope_field] } };
      report('**.details.envelope_field', '**.details.envelope_field[0]');
    }
    return next;
  }) as T;
  return { value, moved: [...moved.values()] };
}

function isScalar(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

/**
 * `RATE_LIMITED` with `scope: 'global'` became `'all'` in 3.3, which accepts
 * both; 4.0 accepts only `'all'` and 3.2 only `'global'`.
 */
export function renameRateLimitScope<T>(payload: T, to: 'all' | 'global'): { value: T; moved: Move[] } {
  const from = to === 'all' ? 'global' : 'all';
  let renamed = false;
  const value = atAnyDepth(payload, node => {
    if (!isRecord(node) || node.code !== 'RATE_LIMITED' || !isRecord(node.details) || node.details.scope !== from) {
      return node;
    }
    renamed = true;
    return { ...node, details: { ...node.details, scope: to } };
  }) as T;
  return { value, moved: renamed ? [{ from: `**.details.scope=${from}`, to: `**.details.scope=${to}` }] : [] };
}

/**
 * Write timestamps in UTC, as 4.0 requires (`core/timestamp.json`); 3.x also
 * allows a numeric offset. The instant doesn't change. Objects that carry a
 * digest of themselves stay as sent, unless the payload is only for validation:
 * rewriting them would break the digest.
 */
export function timestampsInUtc<T>(
  toolName: string,
  direction: Direction,
  payload: T,
  version: string,
  options: { forValidation?: boolean }
): { value: T; drift?: VersionDrift } {
  const moved: Move[] = [];
  const value = payloadTimestamps(toolName, direction, payload, version, options, (path, sent) => {
    const utc = timestampInUtc(sent);
    if (utc !== sent) moved.push({ from: `${path}=${sent}`, to: `${path}=${utc}` });
    return utc;
  });
  if (moved.length === 0) return { value: payload };
  return {
    value,
    drift: {
      type: 'timestamps_in_utc',
      message: `${toolName}: AdCP 4.0 timestamps are in UTC; ${moved.length} with a numeric offset were converted.`,
      movedFields: moved,
    },
  };
}

/** RFC 3339 date-time as AdCP 3.x accepts it: any case, any offset. */
const DATE_TIME = /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2}:\d{2})(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
/** The form AdCP 4.0 requires. */
const UTC_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** `core/timestamp.json` in every release that has it. */
const TIMESTAMP_PATTERN = '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$';

/** Members whose bytes a digest elsewhere in the payload covers. */
const DIGESTED_MEMBERS: ReadonlySet<string> = new Set([
  'commercial_terms',
  'embedded_credential',
  'runtime_attestation_evaluations',
]);
/** Members that hold a digest of the object they are in. */
const OWN_DIGESTS = ['content_digest', 'statement_digest', 'revision_content_digest'];

/**
 * The same instant as `YYYY-MM-DDTHH:MM:SS[.fraction]Z`, every fraction digit
 * kept. A string that isn't a real date-time is returned as is.
 */
export function timestampInUtc(value: string): string {
  if (UTC_DATE_TIME.test(value)) return value;
  const match = DATE_TIME.exec(value);
  if (!match) return value;
  const [, date, time, fraction = '', zone] = match;
  const local = new Date(`${date}T${time}Z`);
  // A leap second, or a day the month doesn't have, has no exact Date.
  if (Number.isNaN(local.getTime()) || local.toISOString() !== `${date}T${time}.000Z`) return value;
  const offset = /^[Zz]$/.test(zone!) ? 0 : minutes(zone!);
  const utc = new Date(local.getTime() - offset * 60_000);
  if (Number.isNaN(utc.getTime()) || utc.getUTCFullYear() < 0 || utc.getUTCFullYear() > 9999) return value;
  return `${utc.toISOString().slice(0, 19)}${fraction}Z`;
}

function minutes(zone: string): number {
  const sign = zone.startsWith('-') ? -1 : 1;
  return sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6)));
}

/** Copy-on-write: pass every timestamp the `version` schema declares through `map`. */
function payloadTimestamps<T>(
  toolName: string,
  direction: Direction,
  payload: T,
  version: string,
  options: { forValidation?: boolean },
  map: (path: string, value: string) => string
): T {
  return mapPayloadStrings(toolName, direction, payload, version, {
    matches: value => !UTC_DATE_TIME.test(value) && DATE_TIME.test(value),
    declared: schema => schema.pattern === TIMESTAMP_PATTERN,
    skip: options.forValidation
      ? undefined
      : (key, value) => DIGESTED_MEMBERS.has(key) || OWN_DIGESTS.some(digest => typeof value[digest] === 'string'),
    map,
  });
}
