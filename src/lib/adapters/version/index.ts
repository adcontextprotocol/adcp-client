/**
 * Registry of per-version adapters, keyed by the older AdCP release of each
 * consecutive minor pair (`'3.1'` holds the 3.2 ↔ 3.1 adapters, `'3.0'` the
 * 3.1 ↔ 3.0 adapters).
 *
 * `negotiateAdcpRelease` picks the wire release for a seller.
 * `convertRequest` / `convertResponse` then chain the adapters and the
 * schema projection across every step between the client's release and the
 * wire release. `resolveAdapterKey` remains for sellers whose release cannot
 * be negotiated (synthetic capabilities), where only the 3.0 adapters apply.
 *
 * Add a new version transition by:
 *   1. Create a `version/<target>/` directory with per-tool adapter modules
 *      for renames and moves. Pure additions need no adapter: the schema
 *      projection removes and reports them.
 *   2. Collect them in `version/<target>/index.ts` as a `ReadonlyArray<VersionAdapter>`.
 *   3. Register below.
 *   4. Add tests to the conformance suite.
 */

import { shouldOmit31Fields } from '../../utils/adcp-version-config';
import { ADCP_FINAL_MINOR_BY_MAJOR, ADCP_VERSION } from '../../version';
import { compareAdcpMinorLines, parseAdcpRelease } from './negotiate';
import { hasSchemaBundle } from '../../validation/schema-loader';
import { isMutatingTask } from '../../utils/idempotency';
import type { VersionAdapter } from './types';
import { v30Adapters } from './3.0/index';
import { v31Adapters } from './3.1/index';
import { v32Adapters } from './3.2/index';
import { v33Adapters } from './3.3/index';
import { isAdcp4OrLater } from './listing-renames-4-0';
import { RELEASE_RENAMES_4_0 } from './release-renames-4-0';
import { registerReleaseRenameMap } from './renames';
import {
  convertErrorFromRelease,
  convertRequestFromRelease,
  convertRequestToRelease,
  convertResponseFromRelease,
  convertResponseToRelease,
  type AccountIdentityDowngrade,
  type RequestTranslation,
  type ResponseTranslation,
  type ServedResponse,
} from './translate';

export type { VersionAdapter, VersionDrift } from './types';
export type { AccountIdentityDowngrade, RequestTranslation, ResponseTranslation, TranslationStep } from './translate';
export { translationSteps } from './translate';
export {
  advertisesExactAdcpRelease,
  capabilityDiscoveryEnvelope,
  negotiateAdcpRelease,
  negotiateDefaultAdcpRelease,
  isNegotiationFailure,
  parseAdcpRelease,
  adcpMinorLine,
  compareAdcpMinorLines,
} from './negotiate';
export type { NegotiatedAdcpRelease, AdcpNegotiationFailure, AdcpNegotiationSource } from './negotiate';
export { projectToolPayload, releaseDefinesTool } from './schema-projection';
export { withStandIns } from './as-hashed';
export type { ServedResponse } from './translate';
export { applyReleaseRenames, registerReleaseRenameMap, unregisterReleaseRenameMap } from './renames';
export {
  LISTED_BUYING_MODE,
  LISTED_VOCABULARY_SINCE,
  LEGACY_LISTED_BUYING_MODE,
  LISTING_FIELD_STEM,
  LISTING_RENAMES_4_0,
  createListingRenameReport,
  isAdcp4OrLater,
  isListedMode,
  listingReleaseRenameMap,
  listingRenameDrift,
  listingVocabularyForRelease,
  renameListingVocabulary,
  renameListingVocabularyForRelease,
  toArrayAssetSlots,
  toLegacyListedMode,
} from './listing-renames-4-0';
export type {
  LegacyListedBuyingMode,
  ListedBuyingMode,
  ListingBuyingMode,
  ListingDiscoveryMode,
  ListingFieldRename,
  ListingRenameEntry,
  ListingRenameReport,
  ListingValueRename,
  ListingVocabulary,
  ListingVocabularyOptions,
} from './listing-renames-4-0';
export type { ReleaseFieldRename, ReleaseRenameMap, ReleaseValueRename } from './renames';
export { RELEASE_RENAMES_4_0 } from './release-renames-4-0';
export type { ProjectionDrop, ProjectionResult } from './schema-projection';

const REGISTRY = new Map<string, ReadonlyMap<string, VersionAdapter>>();

function register(version: string, adapters: ReadonlyArray<VersionAdapter>): void {
  REGISTRY.set(version, new Map(adapters.map(a => [a.toolName, a])));
}

register('3.0', v30Adapters);
register('3.1', v31Adapters);
register('3.2', v32Adapters);
register('3.3', v33Adapters);
registerReleaseRenameMap(RELEASE_RENAMES_4_0);

/**
 * Look up the version adapter for a given (adapterKey, toolName) pair.
 * Returns `undefined` when no adapter is registered — caller passes through.
 */
export function getVersionAdapter(adapterKey: string, toolName: string): VersionAdapter | undefined {
  return REGISTRY.get(adapterKey)?.get(toolName);
}

/**
 * Resolve the adapter key for the current (clientVersion, sellerCaps) pair.
 * Returns `undefined` when no adaptation is needed (both sides speak the same
 * or a compatible version). Returns `'3.0'` when either the client is pinned
 * below 3.1 or the seller does not advertise 3.1 support.
 */
export function resolveAdapterKey(
  clientVersion: string | undefined,
  caps: { supportedVersions?: string[]; buildVersion?: string; _raw?: Record<string, unknown> } | undefined
): string | undefined {
  if (shouldOmit31Fields(clientVersion, caps)) return '3.0';
  return undefined;
}

/**
 * Names of tools registered for a given adapter key.
 * Used by the conformance test suite as the authoritative list.
 */
export function listVersionAdapterTools(adapterKey: string): string[] {
  return [...(REGISTRY.get(adapterKey)?.keys() ?? [])];
}

/**
 * Convert a request built for `fromVersion` (the client's release) down to
 * the negotiated wire release `toVersion`.
 */
export function convertRequest<T>(
  toolName: string,
  params: T,
  options: {
    fromVersion: string;
    toVersion: string;
    accountIdentity?: AccountIdentityDowngrade;
    /** Defaults to `isMutatingTask(toolName)`. */
    mutating?: boolean;
    /** Rename and reshape only: keep the fields the older release doesn't declare. */
    keepUndeclared?: boolean;
  }
): RequestTranslation<T> {
  return convertRequestToRelease(toolName, params, {
    fromVersion: options.fromVersion,
    toVersion: options.toVersion,
    accountIdentity: options.accountIdentity ?? 'refuse',
    mutating: options.mutating ?? isMutatingTask(toolName),
    ...(options.keepUndeclared !== undefined && { keepUndeclared: options.keepUndeclared }),
    adapters: getVersionAdapter,
  });
}

/**
 * Convert a response served at the wire release `fromVersion` up to the
 * client's release `toVersion`. `forValidation` marks a copy that is only shown
 * to a schema: it may rewrite values a digest covers, which a result may not.
 */
export function convertResponse<T>(
  toolName: string,
  data: T,
  options: { fromVersion: string; toVersion: string; forValidation?: boolean }
): ResponseTranslation<T> {
  return convertResponseFromRelease(toolName, data, { ...options, adapters: getVersionAdapter });
}

/** Convert an error a seller sent at the wire release `fromVersion` up to the client's release `toVersion`. */
export function convertError<T>(
  toolName: string,
  error: T,
  options: { fromVersion: string; toVersion: string }
): ResponseTranslation<T> {
  return convertErrorFromRelease(toolName, error, options);
}

/**
 * Server side: convert an older buyer's request from the served release
 * `fromVersion` up to the server's release `toVersion`.
 */
export function upgradeRequest<T>(
  toolName: string,
  params: T,
  options: { fromVersion: string; toVersion: string; forValidation?: boolean }
): { params: T; drifts: import('./types').VersionDrift[] } {
  return convertRequestFromRelease(toolName, params, { ...options, adapters: getVersionAdapter });
}

/**
 * Server side: convert a handler's response from the server's release
 * `fromVersion` down to the served release `toVersion`.
 */
export function downgradeResponse<T>(
  toolName: string,
  data: T,
  options: { fromVersion: string; toVersion: string }
): ServedResponse<T> {
  return convertResponseToRelease(toolName, data, {
    ...options,
    adapters: getVersionAdapter,
    mutating: isMutatingTask(toolName),
  });
}

/**
 * Server side: a handler's response in the release it is served at. The handler
 * may answer in the names and forms of the server's release or, on AdCP 4, in
 * those of the last AdCP 3 release: an older caller needs the first converted
 * down, and an AdCP 4 caller the second converted up.
 */
export function responseInServedRelease<T>(
  toolName: string,
  data: T,
  options: { serverVersion: string; servedVersion: string }
): ServedResponse<T> & { fromVersion: string } {
  const { serverVersion, servedVersion } = options;
  if (!isAdcp4OrLater(servedVersion)) {
    const range = { fromVersion: serverVersion, toVersion: servedVersion };
    return { ...downgradeResponse(toolName, data, range), fromVersion: serverVersion };
  }
  const fromVersion = `3.${ADCP_FINAL_MINOR_BY_MAJOR[3]}`;
  return { ...convertResponse(toolName, data, { fromVersion, toVersion: servedVersion }), fromVersion };
}

/**
 * Project a seller-owned webhook result with the same per-release conversion
 * as framework responses. Pass the originating request's `ctx.servedAdcpVersion`;
 * when the server uses another source release, pass it as `fromVersion`.
 * Envelope construction, credential stripping and webhook signing remain the
 * emitter's responsibility. The input is never mutated.
 * Use `downgradeResponse` when translation diagnostics are also needed.
 */
export function projectResponseForRelease<T>(
  toolName: string,
  payload: T,
  servedAdcpVersion: string,
  fromVersion: string = ADCP_VERSION
): T {
  const source = typeof fromVersion === 'string' ? parseAdcpRelease(fromVersion) : undefined;
  const target = typeof servedAdcpVersion === 'string' ? parseAdcpRelease(servedAdcpVersion) : undefined;
  if (
    !source ||
    !target ||
    source.major < 3 ||
    target.major < 3 ||
    compareAdcpMinorLines(servedAdcpVersion, fromVersion) > 0 ||
    (compareAdcpMinorLines(servedAdcpVersion, fromVersion) === 0 && source.prerelease !== target.prerelease) ||
    !hasSchemaBundle(fromVersion) ||
    !hasSchemaBundle(servedAdcpVersion)
  )
    throw new TypeError(
      'projectResponseForRelease requires valid AdCP 3 or later schema bundles, with the served line on or below the source (across majors too) and matching same-line previews'
    );
  return downgradeResponse(toolName, payload, { fromVersion, toVersion: servedAdcpVersion }).data;
}
