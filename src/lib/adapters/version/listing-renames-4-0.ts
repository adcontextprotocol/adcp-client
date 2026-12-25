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
 * - the wire carries the names of the release the payload declares: legacy
 *   names to a 3.x peer, 4.0 names to a 4.x peer.
 *
 * {@link LISTING_RENAMES_4_0} is the single data table. The bridge functions
 * below read it, and {@link listingReleaseRenameMap} derives the per-tool
 * field moves `renames.ts` registers, so moving the pin to 4.0 turns this
 * table into the `4.0` -> `3.3` rename map without rewriting it.
 */

import { parseAdcpMajorVersion } from '../../version';
import type { ReleaseFieldRename, ReleaseRenameMap } from './renames';

/**
 * The AdCP 4.0 word for the mode the 3.x line calls `wholesale`.
 *
 * The name is pending a spec ruling (`listed` or `off_the_shelf`). Every use
 * in the SDK reads this one constant.
 */
export const LISTED_BUYING_MODE = 'listed' as const;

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
 * stay with {@link renameListingVocabulary}.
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

/**
 * The vocabulary a release speaks: the 4.0 names from AdCP 4 on, the legacy
 * names before. An unknown or unparseable release gets the legacy names, the
 * 3.x-compatible choice.
 */
export function listingVocabularyForRelease(release: string | undefined): ListingVocabulary {
  if (typeof release !== 'string') return 'legacy';
  const major = parseAdcpMajorVersion(release);
  return Number.isFinite(major) && major >= 4 ? 'listed' : 'legacy';
}

/** Whether a release is on AdCP 4 or later. */
export function isAdcp4OrLater(release: string | undefined): boolean {
  return listingVocabularyForRelease(release) === 'listed';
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

/**
 * Map an array's items, read through property descriptors so no getter or
 * custom iterator runs (payloads are untrusted). An array with an accessor or
 * a missing element is returned as is.
 */
function mapArrayItems(value: unknown[], mapItem: (item: unknown) => unknown): unknown[] {
  const items: unknown[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !('value' in descriptor)) return value;
    items.push(descriptor.value);
  }
  let changed = false;
  const out = items.map(item => {
    const next = mapItem(item);
    if (next !== item) changed = true;
    return next;
  });
  return changed ? out : value;
}

/**
 * Map a record's own enumerable entries, read through descriptors. Accessor
 * properties are carried over as accessors, never invoked. `mapEntry` returns
 * the entry's key and value, or `undefined` to drop it.
 */
function mapRecordEntries(
  value: Record<string, unknown>,
  mapEntry: (key: string, entry: unknown) => [string, unknown] | undefined
): Record<string, unknown> {
  let changed = false;
  const entries: Array<[string, PropertyDescriptor]> = [];
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!('value' in descriptor)) {
      entries.push([key, descriptor]);
      continue;
    }
    const mapped = mapEntry(key, descriptor.value);
    if (mapped === undefined) {
      changed = true;
      continue;
    }
    if (mapped[0] !== key || mapped[1] !== descriptor.value) changed = true;
    entries.push([mapped[0], { value: mapped[1], enumerable: true, configurable: true, writable: true }]);
  }
  if (!changed) return value;
  const out: Record<string, unknown> = {};
  for (const [key, descriptor] of entries) Object.defineProperty(out, key, { ...descriptor, enumerable: true });
  return out;
}

function renameValue(value: string, field: string | undefined, vocabulary: CompiledVocabulary): string {
  for (const rename of vocabulary.values) {
    if (value !== rename.from) continue;
    if (rename.fields && (field === undefined || !rename.fields.has(field))) continue;
    return rename.to;
  }
  return value;
}

function walk(
  value: unknown,
  field: string | undefined,
  vocabulary: CompiledVocabulary,
  ancestors: Ancestors
): unknown {
  if (typeof value === 'string') return renameValue(value, field, vocabulary);
  if (value === null || typeof value !== 'object' || ancestors.has(value)) return value;
  if (!Array.isArray(value) && !isPlainRecord(value)) return value;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return mapArrayItems(value, item => walk(item, field, vocabulary, ancestors));
    const record = value;
    return mapRecordEntries(record, (key, entry) => {
      const target = vocabulary.fields.get(key);
      // When both names are present the target name wins and the source is dropped.
      if (target !== undefined && Object.hasOwn(record, target)) return undefined;
      return [target ?? key, OPAQUE_KEYS.has(key) ? entry : walk(entry, key, vocabulary, ancestors)];
    });
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Rewrite a payload into one vocabulary: `'listed'` for an AdCP 4 peer,
 * `'legacy'` for an AdCP 3 peer or the SDK's own 3.3 types. Renamed fields
 * are moved (the target name wins when both are present), renamed values are
 * rewritten on the fields that carry them, and `context` / `ext` are left
 * alone. Copy-on-write: the input is never mutated, and the same reference is
 * returned when nothing changes.
 */
export function renameListingVocabulary<T>(payload: T, to: ListingVocabulary): T {
  return walk(payload, undefined, VOCABULARIES[to], new WeakSet()) as T;
}

/** {@link renameListingVocabulary} to the names `release` speaks. */
export function renameListingVocabularyForRelease<T>(payload: T, release: string | undefined): T {
  return renameListingVocabulary(payload, listingVocabularyForRelease(release));
}

/**
 * Wrap each single-object asset slot of a creative manifest in an array.
 *
 * AdCP 4.0 carries every manifest slot as an array of assets; AdCP 3.x accepts
 * either form. Applied to requests for AdCP 4 peers. An `assets` value is
 * treated as a manifest when it is an object whose slots are asset objects
 * (they carry `asset_type`); format definitions, whose `assets` is already an
 * array, are left alone. Copy-on-write, like {@link renameListingVocabulary}.
 */
export function toArrayAssetSlots<T>(payload: T): T {
  return wrapAssets(payload, new WeakSet()) as T;
}

function wrapAssets(value: unknown, ancestors: Ancestors): unknown {
  if (value === null || typeof value !== 'object' || ancestors.has(value)) return value;
  if (!Array.isArray(value) && !isPlainRecord(value)) return value;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return mapArrayItems(value, item => wrapAssets(item, ancestors));
    return mapRecordEntries(value, (key, entry) => {
      if (OPAQUE_KEYS.has(key)) return [key, entry];
      return [key, key === 'assets' && isPlainRecord(entry) ? wrapManifestSlots(entry) : wrapAssets(entry, ancestors)];
    });
  } finally {
    ancestors.delete(value);
  }
}

function wrapManifestSlots(assets: Record<string, unknown>): Record<string, unknown> {
  return mapRecordEntries(assets, (key, slot) => [
    key,
    isPlainRecord(slot) && typeof Object.getOwnPropertyDescriptor(slot, 'asset_type')?.value === 'string'
      ? [slot]
      : slot,
  ]);
}
