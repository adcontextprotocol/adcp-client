/**
 * AdCP 4.0 listing rename bridge (adcontextprotocol/adcp#9543).
 *
 * AdCP 4.0 renames the "wholesale" vocabulary: `buying_mode: 'wholesale'`
 * becomes `'listed'`, `wholesale_feed_version` becomes `listing_version`, and
 * so on. This SDK line is generated from AdCP 3.3.0, and SDK releases are
 * generated only from signed AdCP bundles, so the 4.0 names are bridged by
 * hand until the pin moves to a signed 4.0 prerelease:
 *
 * - every SDK entry point accepts both names;
 * - the SDK speaks its own release internally (3.3, the legacy names);
 * - the wire carries the names of the release the payload declares: the names
 *   that release's schemas define when the SDK has them, else the 4.0 names
 *   from {@link LISTED_VOCABULARY_SINCE} on and the legacy names before it.
 *
 * {@link LISTING_RENAMES_4_0} is the single data table. The bridge functions
 * below read it, and {@link listingReleaseRenameMap} derives the per-tool
 * field moves `renames.ts` registers, so moving the pin to 4.0 turns this
 * table into the `4.0` -> `3.3` rename map without rewriting it.
 */

import { isAdcpVersionAtLeast } from '../../utils/adcp-version-config';
import { firstDeclaredProperty } from '../../validation/schema-loader';
import { parseAdcpMajorVersion } from '../../version';
import type { ReleaseFieldRename, ReleaseRenameMap } from './renames';

/**
 * The AdCP 4.0 word for the mode the 3.x line calls `wholesale`.
 *
 * The name is pending a spec ruling (`listed` or `off_the_shelf`). Every use
 * in the SDK reads this one constant.
 */
export const LISTED_BUYING_MODE = 'listed' as const;

/**
 * The first AdCP release that defines the listing names, for releases the SDK
 * has no schemas for. 4.0.0-beta.1 was signed without them;
 * adcontextprotocol/adcp#9543 is expected in 4.0.0-beta.2, and this moves with
 * it if it lands in a later release.
 */
export const LISTED_VOCABULARY_SINCE = '4.0.0-beta.2' as const;

/** The AdCP 3.x name of {@link LISTED_BUYING_MODE}. */
export const LEGACY_LISTED_BUYING_MODE = 'wholesale' as const;

/** Stem AdCP 4.0 uses for the renamed fields (`listing_version`, `listing_webhooks`, ...). */
export const LISTING_FIELD_STEM = 'listing' as const;

/** The AdCP 4.0 listed mode value. */
export type ListedBuyingMode = typeof LISTED_BUYING_MODE;

/** The AdCP 3.x name of the listed mode. */
export type LegacyListedBuyingMode = typeof LEGACY_LISTED_BUYING_MODE;

/** `get_products` `buying_mode`, accepting both the 3.x and the 4.0 name of the listed mode. */
export type ListingBuyingMode = 'brief' | 'refine' | LegacyListedBuyingMode | ListedBuyingMode;

/** `get_signals` `discovery_mode`, accepting both the 3.x and the 4.0 name of the listed mode. */
export type ListingDiscoveryMode = 'brief' | LegacyListedBuyingMode | ListedBuyingMode;

/** Which release's names a payload carries. */
export type ListingVocabulary = 'legacy' | 'listed';

/**
 * The names the SDK's generated types use. Server handlers are compiled
 * against those types, so they see these names whatever schema root a host
 * registers for the release. `src/type-tests/listing-rename-bridge.type-test.ts`
 * fails when the types move to the other names; change it here then.
 */
export const GENERATED_LISTING_VOCABULARY: ListingVocabulary = 'legacy';

/** A field renamed between AdCP 3.3 and 4.0. */
export interface ListingFieldRename {
  readonly legacy: string;
  readonly listed: string;
  /** Tools whose top-level request or response carries the field. */
  readonly sites: ReadonlyArray<{ readonly tool: string; readonly direction: 'request' | 'response' }>;
}

/** An enum value renamed between AdCP 3.3 and 4.0. */
export interface ListingValueRename {
  readonly legacy: string;
  readonly listed: string;
  /**
   * Fields whose string value, or string-array items, carry the value. Omitted
   * when the value is distinctive enough to rename wherever it appears.
   */
  readonly fields?: readonly string[];
}

/** The AdCP 4.0 listing renames, as data. */
export const LISTING_RENAMES_4_0 = {
  newer: '4.0',
  older: '3.3',
  fields: [
    {
      legacy: 'wholesale_feed_version',
      listed: `${LISTING_FIELD_STEM}_version`,
      sites: [
        { tool: 'get_products', direction: 'response' },
        { tool: 'get_signals', direction: 'response' },
      ],
    },
    {
      legacy: 'if_wholesale_feed_version',
      listed: `if_${LISTING_FIELD_STEM}_version`,
      sites: [
        { tool: 'get_products', direction: 'request' },
        { tool: 'get_signals', direction: 'request' },
      ],
    },
    { legacy: 'previous_wholesale_feed_version', listed: `previous_${LISTING_FIELD_STEM}_version`, sites: [] },
    {
      legacy: 'wholesale_feed_versioning',
      listed: `${LISTING_FIELD_STEM}_versioning`,
      sites: [{ tool: 'get_adcp_capabilities', direction: 'response' }],
    },
    {
      legacy: 'wholesale_feed_webhooks',
      listed: `${LISTING_FIELD_STEM}_webhooks`,
      sites: [{ tool: 'get_adcp_capabilities', direction: 'response' }],
    },
  ],
  values: [
    {
      legacy: LEGACY_LISTED_BUYING_MODE,
      listed: LISTED_BUYING_MODE,
      fields: ['buying_mode', 'discovery_mode', 'buying_modes', 'discovery_modes'],
    },
    { legacy: 'wholesale_feed.bulk_change', listed: `${LISTING_FIELD_STEM}.bulk_change` },
    { legacy: 'wholesale_feed', listed: LISTING_FIELD_STEM, fields: ['scope'] },
    { legacy: 'wholesale_resync', listed: `${LISTING_FIELD_STEM}_resync`, fields: ['recommendation'] },
  ],
  /** Schema documents renamed in 4.0. */
  schemaRefs: [
    { legacy: 'core/wholesale-feed-event.json', listed: `core/${LISTING_FIELD_STEM}-event.json` },
    { legacy: 'core/wholesale-feed-webhook.json', listed: `core/${LISTING_FIELD_STEM}-webhook.json` },
  ],
  /** Schema annotation keys renamed in 4.0 (`x-adcp-validation`, not wire fields). */
  annotations: [{ legacy: 'required_for_wholesale_request', listed: `required_for_${LISTED_BUYING_MODE}_request` }],
} as const satisfies {
  newer: string;
  older: string;
  fields: readonly ListingFieldRename[];
  values: readonly ListingValueRename[];
  schemaRefs: ReadonlyArray<{ legacy: string; listed: string }>;
  annotations: ReadonlyArray<{ legacy: string; listed: string }>;
};

/**
 * The per-tool field moves of {@link LISTING_RENAMES_4_0}, in the form
 * `registerReleaseRenameMap` takes. Value renames have no path form there and
 * stay with {@link renameListingVocabulary}. The map is keyed by minor line, so
 * register it only when the SDK's own 4.0 release is
 * {@link LISTED_VOCABULARY_SINCE} or later.
 */
export function listingReleaseRenameMap(): ReleaseRenameMap {
  const renames: ReleaseFieldRename[] = LISTING_RENAMES_4_0.fields.flatMap((field: ListingFieldRename) =>
    field.sites.map(site => ({ tool: site.tool, direction: site.direction, newer: field.listed, older: field.legacy }))
  );
  return { newer: LISTING_RENAMES_4_0.newer, older: LISTING_RENAMES_4_0.older, renames };
}

/** Whether `mode` is the listed mode under either name. */
export function isListedMode(mode: unknown): mode is LegacyListedBuyingMode | ListedBuyingMode {
  return mode === LEGACY_LISTED_BUYING_MODE || mode === LISTED_BUYING_MODE;
}

/** `mode` under its AdCP 3.x name; any other value is returned as is. */
export function toLegacyListedMode<T>(mode: T): T | LegacyListedBuyingMode {
  return mode === LISTED_BUYING_MODE ? LEGACY_LISTED_BUYING_MODE : mode;
}

/** Responses that carry the feed version, and its two names, the newer first. */
const VERSIONED_LISTING_RESPONSES = ['signals/get-signals-response.json', 'media-buy/get-products-response.json'];
const LISTING_VERSION_NAMES = [LISTING_RENAMES_4_0.fields[0].listed, LISTING_RENAMES_4_0.fields[0].legacy];

/** Options for {@link listingVocabularyForRelease}. */
export interface ListingVocabularyOptions {
  /**
   * Schema directory that holds `release`, for a caller that has not registered
   * one with the SDK. Read once per path. Ignored for a 3.x release.
   */
  schemaRoot?: string;
}

/**
 * The vocabulary a release speaks. Every 3.x release speaks the legacy names.
 * From AdCP 4 on:
 *
 * 1. When the SDK has the release's schemas, the names those schemas define:
 *    `options.schemaRoot` when given, else the external root scoped or
 *    registered for the release (`registerExternalSchemaRoot`), else the
 *    packaged bundle. The version alone cannot tell: an unreleased build of the
 *    spec keeps the last release's version while its names change.
 * 2. Otherwise the 4.0 names from {@link LISTED_VOCABULARY_SINCE} on, the
 *    legacy names before it.
 *
 * Accepts full semver and the release-precision wire form (`4.0-beta.1`); a
 * bare `4.0` is the GA release. An unknown or unparseable release gets the
 * legacy names, the 3.x-compatible choice.
 *
 * This decides names only. Wire shapes every AdCP 4 release shares (array asset
 * slots, no `adcp_major_version`) follow {@link isAdcp4OrLater}.
 */
export function listingVocabularyForRelease(
  release: string | undefined,
  options?: ListingVocabularyOptions
): ListingVocabulary {
  if (!isAdcp4OrLater(release)) return 'legacy';
  const declared = firstDeclaredProperty(
    release,
    VERSIONED_LISTING_RESPONSES,
    LISTING_VERSION_NAMES,
    options?.schemaRoot
  );
  if (declared !== undefined) return declared === LISTING_VERSION_NAMES[0] ? 'listed' : 'legacy';
  return isAdcpVersionAtLeast(release, LISTED_VOCABULARY_SINCE) ? 'listed' : 'legacy';
}

/** Whether a release is on AdCP 4 or later, prereleases included. */
export function isAdcp4OrLater(release: string | undefined): release is string {
  return typeof release === 'string' && parseAdcpMajorVersion(release) >= 4;
}

interface CompiledValueRename {
  from: string;
  to: string;
  fields?: ReadonlySet<string>;
}

interface CompiledVocabulary {
  fields: ReadonlyMap<string, string>;
  values: readonly CompiledValueRename[];
}

function compile(to: ListingVocabulary): CompiledVocabulary {
  const fields = new Map<string, string>();
  for (const field of LISTING_RENAMES_4_0.fields) {
    if (to === 'listed') fields.set(field.legacy, field.listed);
    else fields.set(field.listed, field.legacy);
  }
  const values = LISTING_RENAMES_4_0.values.map((value: ListingValueRename) => ({
    from: to === 'listed' ? value.legacy : value.listed,
    to: to === 'listed' ? value.listed : value.legacy,
    ...(value.fields && { fields: new Set(value.fields) }),
  }));
  return { fields, values };
}

const VOCABULARIES: Record<ListingVocabulary, CompiledVocabulary> = {
  legacy: compile('legacy'),
  listed: compile('listed'),
};

/**
 * Buyer-owned opaque blocks the bridge never rewrites: `context` is echoed
 * back verbatim and `ext` belongs to the extension's owner.
 */
const OPAQUE_KEYS = new Set(['context', 'ext']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Containers on the current path. A payload that refers back to an ancestor
 * (a circular object graph) is left as is at the repeat instead of recursing.
 */
type Ancestors = WeakSet<object>;

/** One field or value {@link renameListingVocabulary} rewrote, by dot path (`[]` marks array items). */
export interface ListingRenameEntry {
  /** The name on the input, e.g. `listing_version` or `media_buy.buying_modes[]=listed`. */
  from: string;
  /** The name it was read or sent as, e.g. `wholesale_feed_version`. */
  to: string;
}

/** What one {@link renameListingVocabulary} call rewrote. Only filled when something changed. */
export interface ListingRenameReport {
  /** Fields moved and values rewritten, deduplicated, in first-seen order. */
  moved: ListingRenameEntry[];
  /** Fields dropped because the payload carried both names and the target name won. */
  dropped: string[];
}

interface WalkState {
  vocabulary: CompiledVocabulary;
  ancestors: Ancestors;
  /** Present only when the caller asked for a report; paths are built only then. */
  report?: ListingRenameReport;
}

function childPath(parent: string | undefined, key: string): string {
  return parent ? `${parent}.${key}` : key;
}

/**
 * Map an array's items, read through property descriptors so no getter or
 * custom iterator runs (payloads are untrusted). The copy is made only at the
 * first item that changes. An array with an accessor or a missing element is
 * returned as is, and anything its items reported is withdrawn.
 */
function mapArrayItems(
  value: unknown[],
  report: ListingRenameReport | undefined,
  mapItem: (item: unknown) => unknown
): unknown[] {
  const movedMark = report?.moved.length ?? 0;
  const droppedMark = report?.dropped.length ?? 0;
  let out: unknown[] | undefined;
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !('value' in descriptor)) {
      if (report) {
        report.moved.length = movedMark;
        report.dropped.length = droppedMark;
      }
      return value;
    }
    const item: unknown = descriptor.value;
    const next = mapItem(item);
    if (out) out.push(next);
    else if (next !== item) {
      out = new Array<unknown>();
      for (let earlier = 0; earlier < index; earlier++) {
        out.push((Object.getOwnPropertyDescriptor(value, earlier) as PropertyDescriptor).value);
      }
      out.push(next);
    }
  }
  return out ?? value;
}

/**
 * Map a record's own enumerable entries, read through descriptors. Accessor
 * properties are carried over as accessors, never invoked. `mapEntry` returns
 * the entry's key and value, or `undefined` to drop it. The copy is made only
 * at the first entry that changes.
 */
function mapRecordEntries(
  value: Record<string, unknown>,
  mapEntry: (key: string, entry: unknown) => [string, unknown] | undefined
): Record<string, unknown> {
  const keys = Object.keys(value);
  let out: Record<string, unknown> | undefined;
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!('value' in descriptor)) {
      if (out) Object.defineProperty(out, key, { ...descriptor, enumerable: true });
      continue;
    }
    const mapped = mapEntry(key, descriptor.value);
    const unchanged = mapped !== undefined && mapped[0] === key && mapped[1] === descriptor.value;
    if (!out) {
      if (unchanged) continue;
      out = {};
      for (let earlier = 0; earlier < index; earlier++) {
        const earlierKey = keys[earlier]!;
        const earlierDescriptor = Object.getOwnPropertyDescriptor(value, earlierKey)!;
        Object.defineProperty(out, earlierKey, { ...earlierDescriptor, enumerable: true });
      }
    }
    if (mapped === undefined) continue;
    Object.defineProperty(out, mapped[0], { value: mapped[1], enumerable: true, configurable: true, writable: true });
  }
  return out ?? value;
}

function renameValue(value: string, field: string | undefined, vocabulary: CompiledVocabulary): string {
  for (const rename of vocabulary.values) {
    if (value !== rename.from) continue;
    if (rename.fields && (field === undefined || !rename.fields.has(field))) continue;
    return rename.to;
  }
  return value;
}

function walk(value: unknown, field: string | undefined, path: string | undefined, state: WalkState): unknown {
  if (typeof value === 'string') {
    const renamed = renameValue(value, field, state.vocabulary);
    if (renamed !== value && state.report) {
      state.report.moved.push({ from: `${path ?? ''}=${value}`, to: `${path ?? ''}=${renamed}` });
    }
    return renamed;
  }
  if (value === null || typeof value !== 'object' || state.ancestors.has(value)) return value;
  if (!Array.isArray(value) && !isPlainRecord(value)) return value;
  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const itemPath = state.report ? `${path ?? ''}[]` : undefined;
      return mapArrayItems(value, state.report, item => walk(item, field, itemPath, state));
    }
    const record = value;
    return mapRecordEntries(record, (key, entry) => {
      const target = state.vocabulary.fields.get(key);
      // When both names are present the target name wins and the source is dropped.
      if (target !== undefined && Object.hasOwn(record, target)) {
        state.report?.dropped.push(childPath(path, key));
        return undefined;
      }
      if (target !== undefined && state.report) {
        state.report.moved.push({ from: childPath(path, key), to: childPath(path, target) });
      }
      if (OPAQUE_KEYS.has(key)) return [target ?? key, entry];
      const next = walk(entry, key, state.report ? childPath(path, target ?? key) : undefined, state);
      return [target ?? key, next];
    });
  } finally {
    state.ancestors.delete(value);
  }
}

function dedupeReport(report: ListingRenameReport): void {
  const seen = new Set<string>();
  report.moved = report.moved.filter(entry => {
    const key = `${entry.from}\u0000${entry.to}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  report.dropped = [...new Set(report.dropped)];
}

/**
 * Rewrite a payload into one vocabulary: `'listed'` for an AdCP 4 peer,
 * `'legacy'` for an AdCP 3 peer or the SDK's own 3.3 types. Renamed fields
 * are moved (the target name wins when both are present), renamed values are
 * rewritten on the fields that carry them, and `context` / `ext` are left
 * alone. Copy-on-write: the input is never mutated, and the same reference is
 * returned, with nothing allocated, when nothing changes. Getters and custom
 * iterators never run, and circular references are left as is.
 *
 * Pass `report` to learn what was rewritten (DR-0032: a translation reports
 * every field it moves); it is filled only when something changed.
 */
export function renameListingVocabulary<T>(payload: T, to: ListingVocabulary, report?: ListingRenameReport): T {
  const state: WalkState = { vocabulary: VOCABULARIES[to], ancestors: new WeakSet(), ...(report && { report }) };
  const out = walk(payload, undefined, undefined, state) as T;
  if (report) dedupeReport(report);
  return out;
}

/** An empty {@link ListingRenameReport}. */
export function createListingRenameReport(): ListingRenameReport {
  return { moved: [], dropped: [] };
}

/**
 * A `debug_logs` / version-translation drift entry describing a listing
 * rename, in the shape of the other version drifts. `undefined` when the
 * report is empty, so payloads already in the target names add nothing.
 */
export function listingRenameDrift(
  report: ListingRenameReport,
  to: ListingVocabulary
):
  | {
      type: 'listing_vocabulary_renamed';
      message: string;
      movedFields: ListingRenameEntry[];
      strippedFields?: string[];
      fromVersion: string;
      toVersion: string;
    }
  | undefined {
  if (report.moved.length === 0 && report.dropped.length === 0) return undefined;
  const [fromVersion, toVersion] =
    to === 'legacy'
      ? [LISTING_RENAMES_4_0.newer, LISTING_RENAMES_4_0.older]
      : [LISTING_RENAMES_4_0.older, LISTING_RENAMES_4_0.newer];
  return {
    type: 'listing_vocabulary_renamed',
    message:
      to === 'legacy'
        ? `Read AdCP ${fromVersion} listing names as their AdCP ${toVersion} names (adcontextprotocol/adcp#9543).`
        : `Sent AdCP ${fromVersion} listing names as their AdCP ${toVersion} names (adcontextprotocol/adcp#9543).`,
    movedFields: report.moved,
    ...(report.dropped.length > 0 && { strippedFields: report.dropped }),
    fromVersion,
    toVersion,
  };
}

/** {@link renameListingVocabulary} to the names `release` speaks. */
export function renameListingVocabularyForRelease<T>(payload: T, release: string | undefined): T {
  return renameListingVocabulary(payload, listingVocabularyForRelease(release));
}

/**
 * Wrap each single-object asset slot of a creative manifest in an array.
 *
 * AdCP 4.0 carries every manifest slot as an array of assets; AdCP 3.x accepts
 * either form. Applied to requests for every AdCP 4 peer, whichever listing
 * names it speaks (see {@link isAdcp4OrLater}). An `assets` value is
 * treated as a manifest when it is an object whose slots are asset objects
 * (they carry `asset_type`); format definitions, whose `assets` is already an
 * array, are left alone. Copy-on-write, like {@link renameListingVocabulary}.
 *
 * `keepSubmittedCreatives` leaves the `assets` of the items of a `creatives`
 * array as they are: AdCP 4.0 still accepts a lone asset in a creative a buyer
 * submits.
 */
export function toArrayAssetSlots<T>(payload: T, options?: { keepSubmittedCreatives?: boolean }): T {
  return mapAssetSlots(payload, new WeakSet(), wrapSlot, options?.keepSubmittedCreatives === true) as T;
}

/**
 * The reverse of {@link toArrayAssetSlots}, for AdCP 3.0, where a slot holds
 * exactly one asset: a list of one becomes that asset. A longer list, or an
 * asset 3.0 doesn't define, has no 3.0 form and is left for validation to report.
 */
export function toSingleAssetSlots<T>(payload: T): T {
  return mapAssetSlots(payload, new WeakSet(), unwrapSlot, false) as T;
}

type SlotMapping = (slot: unknown) => unknown;

const isAsset = (value: unknown): boolean =>
  isPlainRecord(value) && typeof Object.getOwnPropertyDescriptor(value, 'asset_type')?.value === 'string';

const wrapSlot: SlotMapping = slot => (isAsset(slot) ? [slot] : slot);

const unwrapSlot: SlotMapping = slot => {
  if (!Array.isArray(slot) || slot.length !== 1) return slot;
  const only: unknown = Object.getOwnPropertyDescriptor(slot, 0)?.value;
  return isAsset(only) && ASSET_TYPES_3_0.has((only as { asset_type: string }).asset_type) ? only : slot;
};

/** `core/assets/asset-union.json` in the final 3.0 release. */
const ASSET_TYPES_3_0: ReadonlySet<string> = new Set([
  'image',
  'video',
  'audio',
  'vast',
  'text',
  'url',
  'html',
  'javascript',
  'webhook',
  'css',
  'daast',
  'markdown',
  'brief',
  'catalog',
]);

function mapAssetSlots(
  value: unknown,
  ancestors: Ancestors,
  mapSlot: SlotMapping,
  keepSubmitted: boolean,
  submitted = false
): unknown {
  if (value === null || typeof value !== 'object' || ancestors.has(value)) return value;
  if (!Array.isArray(value) && !isPlainRecord(value)) return value;
  const mapSlots = (slots: Record<string, unknown>) => mapRecordEntries(slots, (key, slot) => [key, mapSlot(slot)]);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return mapArrayItems(value, undefined, item => mapAssetSlots(item, ancestors, mapSlot, keepSubmitted, submitted));
    }
    return mapRecordEntries(value, (key, entry) => {
      if (OPAQUE_KEYS.has(key) || (key === 'assets' && submitted)) return [key, entry];
      if (key === 'assets' && isPlainRecord(entry)) return [key, mapSlots(entry)];
      // `component_assets` holds one set of slots per component.
      if (key === 'component_assets' && isPlainRecord(entry)) {
        return [key, mapRecordEntries(entry, (name, slots) => [name, isPlainRecord(slots) ? mapSlots(slots) : slots])];
      }
      return [key, mapAssetSlots(entry, ancestors, mapSlot, keepSubmitted, keepSubmitted && key === 'creatives')];
    });
  } finally {
    ancestors.delete(value);
  }
}
