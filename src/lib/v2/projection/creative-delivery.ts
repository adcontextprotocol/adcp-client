import type {
  CreativeAsset,
  CreateMediaBuyRequest,
  CreateMediaBuyResponse,
  FormatOptionReference,
  GetProductsResponse,
  GetCreativeDeliveryResponse,
  GetMediaBuyDeliveryResponse,
  GetMediaBuysResponse,
  CreativeFilters,
  ListCreativesResponse,
  ListCreativesRequest,
  PackageRequest,
  PackageUpdate,
  Package,
  Placement,
  PreviewCreativeRequest,
  PreviewCreativeResponse,
  Product,
  SyncCreativesRequest,
  SyncCreativesResponse,
  UpdateMediaBuyRequest,
  UpdateMediaBuyResponse,
} from '../../types/tools.generated';
import {
  canonicalDeclarationFromBareId,
  migratedFormatOptionId,
  projectV1ProductToV2,
  resolveCanonicalFormatKind,
  withDualEmissionLegacyRefs,
} from './v1-to-v2';
import type { LegacyFormatConverter } from './v1-to-v2';
import { CanonicalFormatLegacyResolutionError, resolveCanonicalFormatLegacyRefs } from './v2-to-v1';
import type { CanonicalFormatLegacyResolver } from './v2-to-v1';
import type { CanonicalFormatKind, ProjectionDiagnostic, V1FormatId } from './types';
import {
  legacyFormatRefsForDeclaration,
  selectedFormatOptions,
  transferLegacyCreativeMetadata,
  structuredCloneWithLegacyCreativeMetadata,
  isSynthesizedFormatOption,
} from './legacy-metadata';
import type { CanonicalFormatDeclaration } from './legacy-metadata';
import type { UndeclaredFormatOptionSelector } from './legacy-routes';
import { canonicalize as canonicalizeJson } from '../../utils/jcs';
import { warnOnce } from '../../utils/deprecation';
import { lookupUniqueV1FormatById, lookupV1Format, type V1FormatDefinition } from './catalog';
import { canonicalizeAgentUrl } from '../../discovery/resolve-agent-properties';
import { isLikelyPrivateUrl } from '../../net/address-guards';
import {
  downgradePixelTracker,
  pixelTrackerDrift,
  rememberCreativeDeliveryDiagnostics,
  type LegacyPixelTracker,
} from './legacy-metadata';
import type { VersionDrift } from '../../adapters/version/types';
import { parseAdcpRelease } from '../../adapters/version/negotiate';
import {
  normalizeCreativeFitFacts,
  evaluateDeclaredCreativeFit,
  uniqueCreativeFitReasons,
  CREATIVE_FIT_ASPECT_RATIO_TOLERANCE,
  type CreativeFitVerdict,
  type CreativeFitReason,
  type CreativePrimaryAssetFacts,
  type CreativeVastInlineFacts,
  type NormalizedCreativeFitFacts,
  type DeclaredCreativeFit,
} from './canonical-properties';

export type {
  CreativeFitVerdict,
  CreativeFitReason,
  CreativePrimaryAssetFacts,
  CreativeVastInlineFacts,
} from './canonical-properties';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, Extract<keyof T, K>> : never;

/**
 * Primary SDK creative shape. Spell out the named fields rather than using
 * `Omit`: the generated 3.2 type intentionally has an extension index
 * signature, and `Omit` would collapse its named properties to `unknown`.
 * Legacy creative identity remains a wire-adapter concern.
 */
type CanonicalCreativeAssetFields = {
  creative_id: CreativeAsset['creative_id'];
  name: CreativeAsset['name'];
  format_kind: CanonicalFormatKind;
  format_option_ref?: CreativeAsset['format_option_ref'];
  format_id?: never;
  assets: CreativeAsset['assets'];
  inputs?: CreativeAsset['inputs'];
  tags?: CreativeAsset['tags'];
  status?: CreativeAsset['status'];
  weight?: CreativeAsset['weight'];
  placement_refs?: CreativeAsset['placement_refs'];
  placement_ids?: CreativeAsset['placement_ids'];
  industry_identifiers?: CreativeAsset['industry_identifiers'];
  provenance?: CreativeAsset['provenance'];
  rights?: CreativeAsset['rights'];
};

export type CanonicalCreativeAsset = CanonicalCreativeAssetFields & {
  [key: string]: unknown;
  /** Localization is accepted only by sync_creatives, never inline in packages. */
  localization?: never;
};

/** Canonical creative accepted by sync_creatives, including sync-only localization metadata. */
export type CanonicalSyncCreativeAsset = CanonicalCreativeAssetFields & {
  [key: string]: unknown;
  localization?: NonNullable<SyncCreativesRequest['creatives']>[number]['localization'];
};

/** Explicit compatibility-only creative shape used at a legacy wire boundary. */
export type LegacyCreativeAsset = Omit<CreativeAsset, 'format_id' | 'format_kind' | 'format_option_ref'> & {
  format_id: V1FormatId;
  format_kind?: never;
  format_option_ref?: never;
};

export type CanonicalPackageRequest = DistributiveOmit<
  CanonicalCreativeResponse<PackageRequest>,
  'creatives' | 'format_ids'
> & {
  creatives?: CanonicalCreativeAsset[];
  format_ids?: never;
};
export type NonEmptyCanonicalFormatDeclarations = [CanonicalFormatDeclaration, ...CanonicalFormatDeclaration[]];
export type CanonicalPlacement = Omit<CanonicalCreativeResponse<Placement>, 'format_ids' | 'format_options'> & {
  format_ids?: never;
  format_options?: NonEmptyCanonicalFormatDeclarations;
};
export type CanonicalProduct = Omit<
  CanonicalCreativeResponse<Product>,
  'format_ids' | 'format_options' | 'placements'
> &
  import('../../supply-path/products').ProductSupplyPathAnnotation & {
    product_id: string;
    format_ids?: never;
    format_options: NonEmptyCanonicalFormatDeclarations;
    placements?: CanonicalPlacement[];
  };
export type { CanonicalGetProductsRequest } from './types';
export type CanonicalGetProductsResponse = Omit<CanonicalCreativeResponse<GetProductsResponse>, 'products'> & {
  products: CanonicalProduct[];
  projection: { diagnostics: ProjectionDiagnostic[] };
};
export type CanonicalPackageUpdate = Omit<CanonicalCreativeResponse<PackageUpdate>, 'creatives'> & {
  creatives?: CanonicalCreativeAsset[];
};
export type CanonicalPackage = CanonicalCreativeResponse<Package>;
export type CanonicalCreateMediaBuyRequest = Omit<CanonicalCreativeResponse<CreateMediaBuyRequest>, 'packages'> & {
  packages?: CanonicalPackageRequest[];
};
type CanonicalReportingWebhook = NonNullable<CanonicalCreateMediaBuyRequest['reporting_webhook']>;
/**
 * Client-facing form of a wire reporting webhook `W`. Every field is optional:
 * the SDK can supply the callback `url`, `reporting_frequency` and the
 * `authentication` block from client configuration.
 *
 * `authentication` is optional even with a caller-supplied `url`. AdCP 3.3
 * makes it optional on the wire when the seller signs webhooks under its
 * profile (`webhook_signing.supported`), and the experimental 3.3 client sends
 * the registration without it once it has negotiated that. Below 3.3 the wire
 * still requires it: with `webhookUrlTemplate` configured the client throws
 * rather than send a caller URL without credentials (it never pairs its own
 * `webhookSecret` with a caller-controlled host), and request validation
 * reports the missing field otherwise.
 *
 * Derived from `W` rather than restating its fields, so it accepts every
 * reporting webhook the pinned schemas generate, whether they declare
 * `authentication` required (3.2) or optional (3.3).
 *
 * Exported for the type tests only; not re-exported from the package root.
 */
export type ClientReportingWebhookInputFor<W extends { url: string; reporting_frequency: unknown }> = Omit<
  W,
  'url' | 'authentication' | 'reporting_frequency'
> & {
  url?: W['url'];
  reporting_frequency?: W['reporting_frequency'];
  /** Atomic: `schemes` and `credentials` always come from the same source. */
  authentication?: W extends { authentication?: infer A } ? (unknown extends A ? never : A) : never;
};
type ClientReportingWebhookInput = ClientReportingWebhookInputFor<CanonicalReportingWebhook>;
/**
 * Client-facing create request. The SDK may supply the reporting callback URL
 * and its complete authentication block from client configuration; the wire
 * request remains a strict {@link CanonicalCreateMediaBuyRequest}.
 */
export type CanonicalCreateMediaBuyInput = Omit<CanonicalCreateMediaBuyRequest, 'reporting_webhook'> & {
  reporting_webhook?: ClientReportingWebhookInput & { signing_profile?: 'adcp/webhook-signing/v1' | 'web-bot-auth' };
};
export type CanonicalUpdateMediaBuyRequest = Omit<
  CanonicalCreativeResponse<UpdateMediaBuyRequest>,
  'packages' | 'new_packages'
> & {
  packages?: CanonicalPackageUpdate[];
  new_packages?: CanonicalPackageRequest[];
};
export type CanonicalSyncCreativesRequest = Omit<CanonicalCreativeResponse<SyncCreativesRequest>, 'creatives'> & {
  creatives: CanonicalSyncCreativeAsset[];
};
export type CanonicalListedCreative = Omit<
  CanonicalCreativeResponse<ListCreativesResponse['creatives'][number]>,
  'format_id' | 'format_kind' | 'format_option_ref'
> & {
  format_kind: CanonicalFormatKind;
  format_option_ref?: FormatOptionReference;
  format_id?: never;
};
export type CanonicalListCreativesResponse = Omit<CanonicalCreativeResponse<ListCreativesResponse>, 'creatives'> & {
  creatives: CanonicalListedCreative[];
};
export type CanonicalCreateMediaBuyResponse = CanonicalCreativeResponse<CreateMediaBuyResponse>;
export type CanonicalUpdateMediaBuyResponse = CanonicalCreativeResponse<UpdateMediaBuyResponse>;
export type CanonicalSyncCreativesResponse = CanonicalCreativeResponse<SyncCreativesResponse>;
export type CanonicalGetMediaBuysResponse = CanonicalCreativeResponse<GetMediaBuysResponse>;
export type CanonicalGetMediaBuyDeliveryResponse = CanonicalCreativeResponse<GetMediaBuyDeliveryResponse>;
export type CanonicalGetCreativeDeliveryResponse = CanonicalCreativeResponse<GetCreativeDeliveryResponse>;

type PreviewInput = NonNullable<PreviewCreativeRequest['inputs']>[number];
type PreviewBatchItem = NonNullable<PreviewCreativeRequest['requests']>[number];

type CanonicalPreviewRenderOptions = {
  inputs?: CanonicalCreativeResponse<PreviewInput>[];
  template_id?: PreviewCreativeRequest['template_id'];
  quality?: PreviewCreativeRequest['quality'];
  output_format?: PreviewCreativeRequest['output_format'];
  item_limit?: PreviewCreativeRequest['item_limit'];
};

type CanonicalPreviewSource =
  | {
      creative_manifest: CanonicalCreativeResponse<NonNullable<PreviewCreativeRequest['creative_manifest']>>;
      creative_id?: never;
    }
  | {
      creative_id: NonNullable<PreviewCreativeRequest['creative_id']>;
      creative_manifest?: never;
    };

type CanonicalPreviewBatchSource =
  | {
      creative_manifest: CanonicalCreativeResponse<NonNullable<PreviewBatchItem['creative_manifest']>>;
      creative_id?: never;
    }
  | {
      creative_id: NonNullable<PreviewBatchItem['creative_id']>;
      creative_manifest?: never;
    };

type CanonicalPreviewCreativeBatchItem = CanonicalPreviewRenderOptions &
  CanonicalPreviewBatchSource & {
    target_capability_id?: PreviewBatchItem['target_capability_id'];
    format_id?: never;
  };

type CanonicalPreviewRequestEnvelope = Pick<PreviewCreativeRequest, 'adcp_version' | 'adcp_major_version'> & {
  allow_async?: PreviewCreativeRequest['allow_async'];
  push_notification_config?: PreviewCreativeRequest['push_notification_config'];
  context?: PreviewCreativeRequest['context'];
  ext?: PreviewCreativeRequest['ext'];
  format_id?: never;
};

/** Primary preview request: a strict canonical union with no named-format identity at any depth. */
export type CanonicalPreviewCreativeRequest = CanonicalPreviewRequestEnvelope &
  (
    | (CanonicalPreviewRenderOptions &
        CanonicalPreviewSource & {
          request_type: 'single';
          target_capability_id?: PreviewCreativeRequest['target_capability_id'];
          requests?: never;
          variant_id?: never;
        })
    | (CanonicalPreviewRenderOptions & {
        request_type: 'batch';
        target_capability_id?: PreviewCreativeRequest['target_capability_id'];
        requests: CanonicalPreviewCreativeBatchItem[];
        creative_manifest?: never;
        creative_id?: never;
        variant_id?: never;
      })
    | {
        request_type: 'variant';
        variant_id: NonNullable<PreviewCreativeRequest['variant_id']>;
        creative_id?: PreviewCreativeRequest['creative_id'];
        creative_manifest?: never;
        target_capability_id?: never;
        requests?: never;
      }
  );
export type CanonicalPreviewCreativeResponse = CanonicalCreativeResponse<PreviewCreativeResponse>;

export type CanonicalCreativeFilters = Omit<CanonicalCreativeResponse<CreativeFilters>, 'format_ids'> & {
  format_ids?: never;
};

type CanonicalListCreativeField = Exclude<NonNullable<ListCreativesRequest['fields']>[number], 'format_id'>;

/** Primary list request: legacy named-format filters and response fields are migration-only. */
export type CanonicalListCreativesRequest = Omit<
  CanonicalCreativeResponse<ListCreativesRequest>,
  'filters' | 'fields'
> & {
  filters?: CanonicalCreativeFilters;
  fields?: CanonicalListCreativeField[];
};

type IsLegacyCreativeIdentityKey<K extends PropertyKey> = K extends string
  ? K extends '_message' | `${string}format_id${string}` | `${string}v1_format_ref${string}`
    ? true
    : false
  : false;

/** Recursively removes legacy creative routing identity from primary response types. */
export type CanonicalCreativeResponse<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends string | number | boolean | bigint | symbol | null | undefined
    ? T
    : T extends readonly unknown[]
      ? { [K in keyof T]: CanonicalCreativeResponse<T[K]> }
      : T extends object
        ? {
            [K in keyof T as IsLegacyCreativeIdentityKey<K> extends true ? never : K]: CanonicalCreativeResponse<T[K]>;
          }
        : T;

/** Runtime counterpart to {@link CanonicalCreativeResponse}. */
export function stripLegacyCreativeIdentity<T>(value: T): CanonicalCreativeResponse<T> {
  const legacyTokens = new Set<string>();
  const legacyUrlTokens = new Set<string>();
  const canonicalKinds = new Set<string>([
    'image',
    'html5',
    'display_tag',
    'image_carousel',
    'video_hosted',
    'video_vast',
    'audio_hosted',
    'audio_vast',
    'audio_daast',
    'sponsored_placement',
    'native_in_feed',
    'responsive_creative',
    'agent_placement',
    'seller_rendered_stateful_display',
    'coordinated_placements',
    'custom',
  ]);
  // `_message` is SDK-synthesized prose (the seller's text part) that may echo
  // a legacy identity, so it is dropped from canonical output like the
  // structured identity keys. It is NOT an identity source, though: its value
  // is a whole sentence, and tokenizing it would mask every diagnostic that
  // repeats the seller's text (e.g. `adcp_error.message`) — see #3060.
  const identityValueKey = (key: string): boolean => /(^|_)(?:format_ids?|v1_format_ref)($|_)/.test(key);
  const creativeIdentityKey = (key: string): boolean => key === '_message' || identityValueKey(key);
  const ownDataValue = (owner: Record<string, unknown>, key: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
  };
  const nonCreativeAgentContext = (key: string | undefined): boolean =>
    typeof key === 'string' &&
    !/(^|_)(?:creative|format|legacy)($|_)/.test(key) &&
    /(^|_)(?:agents?|agent_details|agent_info)($|_)/.test(key);
  const nonCreativeSignalContext = (owner: Record<string, unknown>, key: string | undefined): boolean =>
    ownDataValue(owner, 'source') === 'agent' && typeof key === 'string' && /(^|_)signal_ids?($|_)/.test(key);
  const nonCreativeListContext = (owner: Record<string, unknown>, key: string | undefined): boolean =>
    typeof ownDataValue(owner, 'list_id') === 'string' &&
    typeof key === 'string' &&
    /(^|_)(?:property_list|collection_list|list_ref)($|_)/.test(key);
  // A provenance verifier is a protocol agent identity, even when a seller
  // also uses that URL as a legacy creative-format provider.
  const nonCreativeVerifierContext = (key: string | undefined): boolean => key === 'accepted_verifiers';
  const explicitNonCreativeContextKey = (key: string | undefined): boolean =>
    nonCreativeAgentContext(key) ||
    nonCreativeVerifierContext(key) ||
    (typeof key === 'string' && /(^|_)(?:signal_ids?|property_list|collection_list|list_ref)($|_)/.test(key));
  const standaloneLegacyTuple = (owner: Record<string, unknown>, ownerKey?: string): boolean => {
    if (
      nonCreativeAgentContext(ownerKey) ||
      nonCreativeVerifierContext(ownerKey) ||
      nonCreativeSignalContext(owner, ownerKey) ||
      nonCreativeListContext(owner, ownerKey)
    ) {
      return false;
    }
    if (typeof ownDataValue(owner, 'agent_url') !== 'string' || typeof ownDataValue(owner, 'id') !== 'string') {
      return false;
    }
    return true;
  };
  const preservesNonCreativeAgentUrl = (key: string, owner: Record<string, unknown>, ownerKey?: string): boolean => {
    if (!/(^|_)agent_url($|_)/.test(key)) return false;
    if (key === 'agent_url') {
      return (
        nonCreativeAgentContext(ownerKey) ||
        nonCreativeVerifierContext(ownerKey) ||
        nonCreativeSignalContext(owner, ownerKey) ||
        nonCreativeListContext(owner, ownerKey) ||
        (typeof ownDataValue(owner, 'id') === 'string' && !standaloneLegacyTuple(owner, ownerKey))
      );
    }
    return !/(^|_)(?:creative|format|legacy|offending|target|input|output)($|_)/.test(key);
  };
  // A platform extension reference URI is based on its owning agent's URL by
  // contract, so it can share a prefix with a legacy agent_url. It is the
  // canonical schema location, not legacy routing identity (#3592).
  const platformExtensionContext = (key: string | undefined): boolean =>
    key === 'format_schema' || key === 'platform_extensions';
  const platformExtensionUri = (key: string, owner: Record<string, unknown>, ownerKey?: string): boolean =>
    key === 'uri' && platformExtensionContext(ownerKey) && typeof ownDataValue(owner, 'uri') === 'string';
  const legacyKey = (key: string, owner: Record<string, unknown>, ownerKey?: string): boolean => {
    if (creativeIdentityKey(key)) return true;
    if (!/(^|_)agent_url($|_)/.test(key)) return false;
    if (preservesNonCreativeAgentUrl(key, owner, ownerKey)) return false;
    const value = ownDataValue(owner, key);
    // Composite agent URL fields are used by several non-creative protocol
    // domains. Remove them only when their value is known to belong to a
    // legacy creative identity collected elsewhere in this payload.
    return typeof value === 'string' && legacyTokens.has(value);
  };
  const collectStrings = (current: unknown, seen = new WeakSet<object>(), ownerKey?: string): void => {
    if (typeof current === 'string') {
      if (current.length > 1) {
        legacyTokens.add(current);
        if (ownerKey === 'agent_url' || /^https?:\/\//i.test(current)) legacyUrlTokens.add(current);
      }
      return;
    }
    if (current === null || typeof current !== 'object' || seen.has(current)) return;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const child of current) collectStrings(child, seen, ownerKey);
      return;
    }
    for (const key of Reflect.ownKeys(current)) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (!descriptor || !('value' in descriptor)) continue;
      collectStrings(descriptor.value, seen, typeof key === 'string' ? key : ownerKey);
    }
  };
  const tokenSeenByContext = {
    default: new WeakSet<object>(),
    nonCreativeAgent: new WeakSet<object>(),
  };
  const collectLegacyTokens = (current: unknown, ownerKey?: string): void => {
    const seen = explicitNonCreativeContextKey(ownerKey)
      ? tokenSeenByContext.nonCreativeAgent
      : tokenSeenByContext.default;
    if (current === null || typeof current !== 'object' || seen.has(current)) return;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const child of current) collectLegacyTokens(child, ownerKey);
      return;
    }
    const owner = current as Record<string, unknown>;
    if (standaloneLegacyTuple(owner, ownerKey)) collectStrings(owner, new WeakSet<object>(), ownerKey);
    for (const key of Object.getOwnPropertyNames(owner)) {
      const descriptor = Object.getOwnPropertyDescriptor(owner, key);
      if (!descriptor || !('value' in descriptor)) continue;
      const child = descriptor.value;
      // `_message` falls through to the structural walk: a plain string yields
      // no tokens, while any nested identity field would still be collected.
      if (identityValueKey(key)) collectStrings(child);
      else collectLegacyTokens(child, key);
    }
  };
  collectLegacyTokens(value);

  const sanitizeText = (text: string, ownerKey?: string): string => {
    const mentionsLegacyIdentity =
      /\b(?:format_id|format_ids|target_format_ids|input_format_ids|output_format_ids|v1_format_ref|agent_url)\b/.test(
        text
      );
    let safe = text;
    if (mentionsLegacyIdentity) {
      // Diagnostics sometimes repeat only the flattened identity and omit the
      // structured field that supplied it. Fail closed for those orphan
      // values while leaving unrelated URLs in ordinary messages untouched.
      safe = safe.replace(/\bhttps?:\/\/[^\s"'`<>]+/g, '[legacy creative identity]');
      safe = safe.replace(
        /(\b(?:format_ids?|v1_format_ref|agent_url)\b(?:\s+(?:was|is|from))?\s*[:=]?\s*["'`]?)\b[a-zA-Z0-9][a-zA-Z0-9_.-]{1,}/g,
        '$1[legacy creative identity]'
      );
    }
    safe = safe.replace(
      /\b(?:format_id|format_ids|target_format_ids|input_format_ids|output_format_ids|v1_format_ref|agent_url)\b/g,
      'legacy creative identity'
    );
    for (const token of [...legacyUrlTokens].sort((left, right) => right.length - left.length)) {
      safe = safe.split(token).join('[legacy creative identity]');
    }
    const diagnosticContext =
      mentionsLegacyIdentity ||
      (typeof ownerKey === 'string' &&
        /(^|_)(?:message|question|prompt|error|reason|summary|context|stack|diagnostic)($|_)/.test(ownerKey));
    if (diagnosticContext) {
      for (const token of [...legacyTokens].sort((left, right) => right.length - left.length)) {
        if (legacyUrlTokens.has(token) || canonicalKinds.has(token)) continue;
        if (token.length < 8 && !/[_:/. -]/.test(token)) continue;
        safe = safe.split(token).join('[legacy creative identity]');
      }
    }
    return safe;
  };

  // The same object can appear once under an explicit agent field and once
  // under an ambiguous extension field. Cache by policy context so an allowed
  // agent or platform-reference occurrence cannot make a later diagnostic
  // occurrence fail open (or corrupt a canonical reference when visited last).
  const seenByContext = {
    default: new WeakMap<object, unknown>(),
    nonCreativeAgent: new WeakMap<object, unknown>(),
    platformExtension: new WeakMap<object, unknown>(),
  };
  const hasCustomToJSON = (candidate: object): boolean => {
    let cursor: object | null = candidate;
    while (cursor) {
      const descriptor = Object.getOwnPropertyDescriptor(cursor, 'toJSON');
      if (descriptor) return !('value' in descriptor) || typeof descriptor.value === 'function';
      cursor = Object.getPrototypeOf(cursor) as object | null;
    }
    return false;
  };
  const strip = (current: unknown, ownerKey?: string): unknown => {
    if (typeof current === 'string') return sanitizeText(current, ownerKey);
    if (current === null || typeof current !== 'object') return current;
    const seen = platformExtensionContext(ownerKey)
      ? seenByContext.platformExtension
      : explicitNonCreativeContextKey(ownerKey)
        ? seenByContext.nonCreativeAgent
        : seenByContext.default;
    const cached = seen.get(current);
    if (cached !== undefined) return cached;
    if (Array.isArray(current)) {
      const result: unknown[] = [];
      seen.set(current, result);
      const needsSafeToJSON = hasCustomToJSON(current);
      let changed = needsSafeToJSON || Object.getPrototypeOf(current) !== Array.prototype;
      for (const key of Reflect.ownKeys(current)) {
        if (key === 'length') continue;
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (!descriptor) continue;
        if (!('value' in descriptor)) {
          changed = true;
          continue;
        }
        if (key === 'toJSON' && typeof descriptor.value === 'function') {
          changed = true;
          continue;
        }
        if (typeof key === 'string' && legacyKey(key, current as unknown as Record<string, unknown>, ownerKey)) {
          changed = true;
          continue;
        }
        const safe = strip(descriptor.value, typeof key === 'string' && !/^\d+$/.test(key) ? key : ownerKey);
        if (safe !== descriptor.value) changed = true;
        Object.defineProperty(result, key, { ...descriptor, value: safe });
      }
      result.length = current.length;
      if (!changed) {
        seen.set(current, current);
        return current;
      }
      if (needsSafeToJSON) {
        Object.defineProperty(result, 'toJSON', {
          configurable: true,
          enumerable: false,
          value: () => Array.from(result),
        });
      }
      transferLegacyCreativeMetadata(current, result);
      return result;
    }
    const prototype = Object.getPrototypeOf(current);
    const plain = prototype === Object.prototype || prototype === null;
    const safePrototype =
      prototype === null ? null : Error.prototype.isPrototypeOf(current) ? Error.prototype : Object.prototype;
    // Never retain an adopter-controlled prototype. Inherited getters and
    // methods are behavior, not inspected data, and can reveal legacy identity
    // after this boundary has supposedly been sanitized.
    const result: Record<string | symbol, unknown> = Object.create(safePrototype);
    seen.set(current, result);
    const owner = current as Record<string, unknown>;
    if (standaloneLegacyTuple(owner, ownerKey)) {
      const empty = {};
      seen.set(current, empty);
      return empty;
    }
    const needsSafeToJSON = hasCustomToJSON(current);
    let changed = !plain || needsSafeToJSON;
    const keys: Array<string | symbol> = Reflect.ownKeys(current);
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (!descriptor) continue;
      if (!('value' in descriptor)) {
        // Never reflect accessors across the canonical boundary. Evaluating a
        // retained getter later could reveal a legacy identity that was not
        // present while this object was inspected (and may run adopter code).
        changed = true;
        continue;
      }
      const child = descriptor.value;
      if (typeof key === 'symbol') {
        const safe = strip(child);
        if (safe !== child) changed = true;
        if (!plain) Object.defineProperty(result, key, { ...descriptor, value: safe });
        continue;
      }
      if (key === 'toJSON' && typeof child === 'function') {
        changed = true;
        continue;
      }
      if (legacyKey(key, owner, ownerKey)) {
        changed = true;
        continue;
      }
      const safe =
        preservesNonCreativeAgentUrl(key, owner, ownerKey) || platformExtensionUri(key, owner, ownerKey)
          ? child
          : strip(child, key);
      if (safe !== child) changed = true;
      if (plain && typeof key === 'string' && descriptor.enumerable) result[key] = safe;
      else Object.defineProperty(result, key, { ...descriptor, value: safe });
    }
    if (!changed) {
      seen.set(current, current);
      return current;
    }
    if (needsSafeToJSON) {
      Object.defineProperty(result, 'toJSON', {
        configurable: true,
        enumerable: false,
        value: () => {
          const serialized: Record<string, unknown> = {};
          for (const key of Object.keys(result)) serialized[key] = result[key];
          return serialized;
        },
      });
    }
    transferLegacyCreativeMetadata(current, result);
    return result;
  };
  return strip(value) as CanonicalCreativeResponse<T>;
}

export type CanonicalProjectedCreative<T> = Omit<T, 'format_id' | 'format_kind'> & {
  format_kind: CanonicalFormatKind;
  format_id?: never;
};
export type LegacyProjectedCreative<T> = Omit<T, 'format_id' | 'format_kind' | 'format_option_ref'> & {
  format_id: V1FormatId;
  format_kind?: never;
  format_option_ref?: never;
};

type ProjectedCreativeArray<T, TMode extends 'canonical' | 'legacy'> =
  T extends ReadonlyArray<infer TCreative>
    ? Array<TMode extends 'canonical' ? CanonicalProjectedCreative<TCreative> : LegacyProjectedCreative<TCreative>>
    : T;
type ReplaceCreatives<T, TMode extends 'canonical' | 'legacy'> = T extends object
  ? 'creatives' extends keyof T
    ? Omit<T, 'creatives'> &
        (Record<never, never> extends Pick<T, 'creatives'>
          ? { creatives?: ProjectedCreativeArray<T['creatives'], TMode> }
          : { creatives: ProjectedCreativeArray<T['creatives'], TMode> })
    : T
  : T;
type ProjectedContainerArray<T, TMode extends 'canonical' | 'legacy'> =
  T extends ReadonlyArray<infer TContainer> ? Array<ReplaceCreatives<TContainer, TMode>> : T;
type ReplaceContainerKey<
  T,
  TKey extends 'packages' | 'new_packages',
  TMode extends 'canonical' | 'legacy',
> = TKey extends keyof T
  ? Record<never, never> extends Pick<T, TKey>
    ? { [K in TKey]?: ProjectedContainerArray<T[TKey], TMode> }
    : { [K in TKey]: ProjectedContainerArray<T[TKey], TMode> }
  : Record<never, never>;

export type ProjectedMediaBuyCreativeRequest<T, TMode extends 'canonical' | 'legacy'> = Omit<
  T,
  'packages' | 'new_packages'
> &
  ReplaceContainerKey<T, 'packages', TMode> &
  ReplaceContainerKey<T, 'new_packages', TMode>;
export type ProjectedSyncCreativeRequest<T, TMode extends 'canonical' | 'legacy'> = ReplaceCreatives<T, TMode>;

export type CreativeFormatWireMode = 'canonical' | 'legacy' | 'unknown';

export interface CreativeFormatSelectorContainer {
  package_id?: string;
  format_ids?: unknown[];
  formats?: unknown[];
  format_options?: unknown[];
  format_option_refs?: unknown[];
  format_kind?: unknown;
  params?: unknown;
  /** Internal composition seam used to preserve per-package selector constraints. */
  selector_containers?: ReadonlyArray<CreativeFormatSelectorContainer>;
  [key: string]: unknown;
}

/** Canonical package/product selectors accepted by the primary sync API. */
export interface CanonicalCreativeFormatSelectorContainer {
  package_id?: string;
  /** Target product, used to recover seller declarations after serializing selectors. */
  product_id?: string;
  format_options?: ReadonlyArray<CanonicalFormatDeclaration>;
  format_option_refs?: ReadonlyArray<FormatOptionReference>;
  format_kind?: CanonicalFormatKind;
  params?: CanonicalFormatDeclaration['params'];
  selector_containers?: ReadonlyArray<CanonicalCreativeFormatSelectorContainer>;
}

export interface SyncCreativeFormatProjection {
  selectorContainers: ReadonlyArray<CanonicalCreativeFormatSelectorContainer>;
  legacyFormatConverter?: LegacyFormatConverter;
  /** Seller-provided legacy slot contracts, matched by exact format owner and id. */
  legacyFormatDefinitions?: readonly V1FormatDefinition[];
  /** Measurements keyed by creative_id, shared with fitCreativeToPackages. */
  creativeFacts?: Readonly<
    Record<
      string,
      {
        primaryAssetFacts?: CreativePrimaryAssetFacts;
        vastInlineCreatives?: readonly CreativeVastInlineFacts[];
      }
    >
  >;
  /**
   * @deprecated Will be removed in 18.0.0; setting it logs a one-time
   * deprecation warning. Not needed: on the legacy wire the SDK
   * reconciles a creative's per-package refs by constraint satisfaction, so a
   * package that leaves the player size unstated accepts the size another
   * package states, and the shared ref omits size when no package states one.
   *
   * Until removal it is still accepted with its beta.5 meaning, for the one
   * case the declarations cannot settle: VAST packages that state *different*
   * player sizes. Setting it asserts the seller accepts a ref without
   * width/height, and the shared ref then omits the conflicting size.
   * Canonical delivery ignores it.
   *
   * Whether a stated VAST size is a hard requirement or a player hint is a
   * fact about the seller's format, so it belongs in the seller's format
   * definition or the AdCP format params, not in host policy. See
   * https://github.com/adcontextprotocol/adcp/issues/8583.
   */
  playerSizedRefs?: 'omit_unstated_size';
}

export class CreativeFormatProjectionError extends Error {
  readonly code = 'ADCP_CREATIVE_FORMAT_PROJECTION_FAILED';

  constructor(
    readonly operation: string,
    readonly creativeId: string,
    /** Why the creative was refused, without the operation and creative prefix of `message`. */
    readonly reason: string,
    readonly details?: {
      package_refs: ReadonlyArray<{
        package_id: string;
        ref?: V1FormatId;
        refs?: readonly V1FormatId[];
        reason?: string;
      }>;
      /**
       * Legacy wire only: constraints no single shared `format_id` could
       * satisfy across the assigned packages, with the packages stating each value.
       */
      conflicts?: ReadonlyArray<{
        constraint: 'format_id' | 'size' | 'duration';
        values: ReadonlyArray<{ value: string; package_ids: readonly string[] }>;
      }>;
      /**
       * Set when explicit assignments are refused because the creative does
       * not fit some assigned packages: the assigned packages not known to
       * refuse it (verdict `fits`, `fits_with_adaptation` or
       * `insufficient_facts`, which the seller still validates). Re-syncing
       * with only these assignments passes the fit check; on the legacy wire
       * they must still share one `format_id`. Both lists cover only assigned
       * packages the request supplied selector containers for: an assigned
       * package without one is in neither list.
       */
      fitting_package_ids?: readonly string[];
      /** Set with `fitting_package_ids`: the assigned packages whose fit verdict is `does_not_fit`. */
      non_fitting_package_ids?: readonly string[];
    }
  ) {
    super(`${operation}: cannot select a valid creative wire shape for ${creativeId}: ${reason}`);
    this.name = 'CreativeFormatProjectionError';
  }
}

export class CreativeFormatCapabilityError extends Error {
  readonly code = 'ADCP_CREATIVE_FORMAT_CAPABILITY_CONTRADICTION';

  constructor(message: string) {
    super(message);
    this.name = 'CreativeFormatCapabilityError';
  }
}

const CANONICAL_FORMAT_KINDS = new Set<CanonicalFormatKind>([
  'image',
  'html5',
  'display_tag',
  'image_carousel',
  'video_hosted',
  'video_vast',
  'audio_hosted',
  'audio_vast',
  'audio_daast',
  'sponsored_placement',
  'native_in_feed',
  'responsive_creative',
  'agent_placement',
  'seller_rendered_stateful_display',
  'coordinated_placements',
  'custom',
]);

type LegacyCandidate = {
  ref: V1FormatId;
  formatKind?: string;
  formatOptionRef?: FormatOptionReference;
  selectorParams?: unknown;
  canonicalOnly?: boolean;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function legacyRef(value: unknown): V1FormatId | undefined {
  const candidate = record(value);
  if (!candidate || typeof candidate.agent_url !== 'string' || typeof candidate.id !== 'string') return undefined;
  if (candidate.agent_url.length === 0 || candidate.id.length === 0) return undefined;
  return {
    agent_url: candidate.agent_url,
    id: candidate.id,
    ...(typeof candidate.width === 'number' ? { width: candidate.width } : {}),
    ...(typeof candidate.height === 'number' ? { height: candidate.height } : {}),
    ...(typeof candidate.duration_ms === 'number' ? { duration_ms: candidate.duration_ms } : {}),
  };
}

function refsFromValue(value: unknown): V1FormatId[] {
  if (Array.isArray(value)) return value.flatMap(item => refsFromValue(item));
  const ref = legacyRef(value);
  return ref ? [ref] : [];
}

type CanonicalFormatOptionReference = FormatOptionReference & { canonical_formats_only?: true };

function optionReference(value: unknown): CanonicalFormatOptionReference | undefined {
  const option = record(value);
  if (!option || typeof option.format_option_id !== 'string' || option.format_option_id.length === 0) return undefined;
  const canonicalOnly = option.canonical_formats_only === true ? { canonical_formats_only: true as const } : {};
  if (typeof option.publisher_domain === 'string') {
    return {
      scope: 'publisher',
      publisher_domain: option.publisher_domain,
      format_option_id: option.format_option_id,
      ...canonicalOnly,
    };
  }
  return { scope: 'product', format_option_id: option.format_option_id, ...canonicalOnly };
}

function sameOptionReference(left: FormatOptionReference, right: FormatOptionReference): boolean {
  return (
    left.scope === right.scope &&
    left.format_option_id === right.format_option_id &&
    (left.scope !== 'publisher' || (right.scope === 'publisher' && left.publisher_domain === right.publisher_domain))
  );
}

function selectedOptionReferences(container: CreativeFormatSelectorContainer): CanonicalFormatOptionReference[] {
  const direct = Array.isArray(container.format_option_refs)
    ? container.format_option_refs.flatMap(value => {
        const ref = optionReference(value);
        return ref ? [ref] : [];
      })
    : [];
  const nested = Array.isArray(container.selector_containers)
    ? container.selector_containers.flatMap(selectedOptionReferences)
    : [];
  return [...direct, ...nested];
}

function agentIdentity(value: string): string {
  try {
    // URL parsing normalizes the scheme/host (the case-insensitive pieces)
    // while preserving case-sensitive paths, queries, and fragments.
    return new URL(value).href;
  } catch {
    return value;
  }
}

function sameLegacyIdentity(left: V1FormatId, right: V1FormatId): boolean {
  return agentIdentity(left.agent_url) === agentIdentity(right.agent_url) && left.id === right.id;
}

function candidatesFromContainer(
  container: CreativeFormatSelectorContainer,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  operation = 'creative_delivery'
): LegacyCandidate[] {
  if (Array.isArray(container.selector_containers)) {
    return uniqueCandidates(
      container.selector_containers.flatMap(candidate =>
        candidatesFromContainer(candidate, canonicalFormatLegacyResolver, operation)
      )
    );
  }
  const candidates: LegacyCandidate[] = [];
  const nativeOptions = Array.isArray(container.format_options) ? container.format_options : [];
  const formatOptions = [...nativeOptions, ...selectedFormatOptions(container)];
  const resolvedOptions = formatOptions.map(optionValue => {
    const option = record(optionValue);
    if (!option) return optionValue;
    const formatKind = typeof option.format_kind === 'string' ? option.format_kind : undefined;
    const formatOptionRef = optionReference(option);
    let refs = [...legacyFormatRefsForDeclaration(option)];
    if (refs.length > 0) return optionValue;
    if (refs.length === 0 && option.canonical_formats_only !== true && formatKind) {
      try {
        refs =
          resolveCanonicalFormatLegacyRefs(canonicalFormatLegacyResolver, {
            source: 'product',
            declaration: option as unknown as import('./types').V2ProductFormatDeclaration,
            productId: typeof container.product_id === 'string' ? container.product_id : '<selector>',
            field: formatOptionRef?.format_option_id ?? '(format option)',
          }) ?? [];
      } catch (error) {
        if (!(error instanceof CanonicalFormatLegacyResolutionError)) throw error;
        throw new CreativeFormatProjectionError(
          operation,
          '(format option)',
          'canonical format legacy resolver returned an invalid product mapping'
        );
      }
    }
    return refs.length > 0 ? { ...option, v1_format_ref: refs } : optionValue;
  });
  // Explicit resolver routes (including restored sidecars) precede index
  // inference and can disprove the alignment for the whole product.
  const pairedOptions = [
    ...withDualEmissionLegacyRefs(resolvedOptions.slice(0, nativeOptions.length), container.format_ids),
    ...resolvedOptions.slice(nativeOptions.length),
  ];
  for (const optionValue of pairedOptions) {
    const option = record(optionValue);
    if (!option) continue;
    const formatKind = typeof option.format_kind === 'string' ? option.format_kind : undefined;
    const formatOptionRef = optionReference(option);
    for (const ref of legacyFormatRefsForDeclaration(option)) {
      candidates.push({
        ref,
        formatKind,
        formatOptionRef,
        selectorParams: option.params ?? container.params,
        canonicalOnly: option.canonical_formats_only === true,
      });
    }
  }
  const linkedRefs = new Set(candidates.map(candidate => candidateKey({ ref: candidate.ref })));
  const containerKind = typeof container.format_kind === 'string' ? container.format_kind : undefined;
  for (const key of ['format_ids', 'formats'] as const) {
    for (const ref of refsFromValue(container[key])) {
      // A linked option already represents this reference with richer selector
      // evidence. Adding a bare copy would make an unpinned creative ambiguous.
      if (linkedRefs.has(candidateKey({ ref }))) continue;
      candidates.push({
        ref,
        formatKind: resolveCanonicalFormatKind(ref.id) ?? containerKind,
        selectorParams: container.params,
      });
    }
  }
  return uniqueCandidates(candidates);
}

function containerOptsOutOfLegacy(
  container: CreativeFormatSelectorContainer,
  formatKind?: string,
  formatOptionRef?: FormatOptionReference
): boolean {
  if ((formatOptionRef as CanonicalFormatOptionReference | undefined)?.canonical_formats_only === true) return true;
  if (
    Array.isArray(container.selector_containers) &&
    container.selector_containers.some(candidate => containerOptsOutOfLegacy(candidate, formatKind, formatOptionRef))
  ) {
    return true;
  }
  const selectedRefs = selectedOptionReferences(container);
  if (
    selectedRefs.some(ref => {
      if (ref.canonical_formats_only !== true) return false;
      return formatOptionRef === undefined || sameOptionReference(ref, formatOptionRef);
    })
  ) {
    return true;
  }
  const formatOptions = [
    ...(Array.isArray(container.format_options) ? container.format_options : []),
    ...selectedFormatOptions(container),
  ];
  return formatOptions.some(value => {
    const option = record(value);
    if (!option || option.canonical_formats_only !== true) return false;
    if (formatKind && option.format_kind !== formatKind) return false;
    if (formatOptionRef) {
      const optionRef = optionReference(option);
      if (!optionRef || !sameOptionReference(optionRef, formatOptionRef)) return false;
    }
    return true;
  });
}

function candidateKey(candidate: LegacyCandidate): string {
  const ref = candidate.ref;
  return [
    agentIdentity(ref.agent_url),
    ref.id,
    ref.width ?? '',
    ref.height ?? '',
    ref.duration_ms ?? '',
    candidate.formatOptionRef?.scope ?? '',
    candidate.formatOptionRef?.format_option_id ?? '',
    candidate.formatOptionRef?.scope === 'publisher' ? candidate.formatOptionRef.publisher_domain : '',
  ].join('|');
}

function uniqueCandidates(candidates: LegacyCandidate[]): LegacyCandidate[] {
  return [...new Map(candidates.map(candidate => [candidateKey(candidate), candidate])).values()];
}

function refMatchesParams(ref: V1FormatId, paramsValue: unknown): boolean {
  const params = record(paramsValue);
  if (!params) return true;
  const sizes = Array.isArray(params.sizes) ? params.sizes.flatMap(size => (record(size) ? [record(size)!] : [])) : [];
  if (sizes.length === 1) {
    const size = sizes[0]!;
    if (typeof size.width === 'number' && ref.width !== size.width) return false;
    if (typeof size.height === 'number' && ref.height !== size.height) return false;
  }
  if (typeof params.width === 'number' && ref.width !== params.width) return false;
  if (typeof params.height === 'number' && ref.height !== params.height) return false;
  if (typeof params.duration_ms_exact === 'number' && ref.duration_ms !== params.duration_ms_exact) return false;
  return true;
}

interface CreativeFormatParameterConstraints {
  width?: number;
  height?: number;
  durationMs?: number;
}

/**
 * Asset types whose rendered size AdCP 3.3 carries on the asset itself
 * (`zip`, `html`, `display_tag`). Used only when the creative has no
 * `format_parameters`; one unambiguous size, or nothing.
 */
const SELF_SIZED_ASSET_TYPES = new Set(['zip', 'html', 'display_tag']);

/** Every typed asset object on a creative, flattening repeatable slots. */
function creativeAssetRecords(creative: Record<string, unknown>): Record<string, unknown>[] {
  return Object.values(record(creative.assets) ?? {}).flatMap(value =>
    (Array.isArray(value) ? value : [value]).flatMap(item => (record(item) ? [record(item)!] : []))
  );
}

function assetRenderedSizes(creative: Record<string, unknown>): CreativeFormatParameterConstraints[] {
  const sizes = new Set<string>();
  for (const asset of creativeAssetRecords(creative)) {
    if (!SELF_SIZED_ASSET_TYPES.has(String(asset.asset_type))) continue;
    if (typeof asset.width === 'number' && typeof asset.height === 'number')
      sizes.add(`${asset.width}x${asset.height}`);
    for (const entry of Array.isArray(asset.sizes) ? asset.sizes : []) {
      const size = record(entry);
      if (typeof size?.width === 'number' && typeof size.height === 'number') {
        sizes.add(`${size.width}x${size.height}`);
      }
    }
  }
  return [...sizes].map(size => {
    const [width, height] = size.split('x').map(Number);
    return { width, height };
  });
}

function assetRenderedSize(creative: Record<string, unknown>): CreativeFormatParameterConstraints | undefined {
  const sizes = assetRenderedSizes(creative);
  return sizes.length === 1 ? sizes[0] : undefined;
}

function creativeFormatParameterConstraints(
  creative: Record<string, unknown>
): CreativeFormatParameterConstraints | undefined {
  const params = record(creative.format_parameters);
  if (!params) return assetRenderedSize(creative);
  const width = typeof params.width === 'number' ? params.width : undefined;
  const height = typeof params.height === 'number' ? params.height : undefined;
  const durationMs =
    typeof params.duration_ms === 'number'
      ? params.duration_ms
      : typeof params.duration_ms_exact === 'number'
        ? params.duration_ms_exact
        : undefined;
  if (width === undefined && height === undefined && durationMs === undefined) return undefined;
  return { width, height, durationMs };
}

/** Read one media asset matching the creative kind, outside opaque metadata. */
function primaryMediaConstraints(creative: Record<string, unknown>): CreativeFormatParameterConstraints | undefined {
  const assetType =
    creative.format_kind === 'image'
      ? 'image'
      : creative.format_kind === 'video_hosted'
        ? 'video'
        : creative.format_kind === 'audio_hosted'
          ? 'audio'
          : undefined;
  if (!assetType) return undefined;
  const assets = Object.values(record(creative.assets) ?? {}).flatMap(value =>
    (Array.isArray(value) ? value : [value]).flatMap(item => {
      const asset = record(item);
      return asset?.asset_type === assetType ? [asset] : [];
    })
  );
  if (assets.length !== 1) return undefined;
  const asset = assets[0]!;
  const width = assetType === 'audio' ? undefined : positiveConstraint(asset.width);
  const height = assetType === 'audio' ? undefined : positiveConstraint(asset.height);
  const durationMs = assetType === 'image' ? undefined : positiveConstraint(asset.duration_ms);
  return width === undefined && height === undefined && durationMs === undefined
    ? undefined
    : { width, height, durationMs };
}

function positiveConstraint(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function legacyRefParameterConstraints(ref: V1FormatId, selectorParams?: unknown): CreativeFormatParameterConstraints {
  // Catalog and option facts fill missing constraints without changing the seller's wire reference.
  const params =
    typeof ref.width !== 'number' || typeof ref.height !== 'number'
      ? record(canonicalDeclarationFromBareId(ref.id, { agentUrl: ref.agent_url })?.params)
      : undefined;
  const selector = record(selectorParams);
  const sizes = Array.isArray(selector?.sizes) ? selector.sizes : [];
  const size = sizes.length === 1 ? record(sizes[0]) : undefined;
  return {
    width:
      typeof ref.width === 'number'
        ? ref.width
        : typeof params?.width === 'number'
          ? params.width
          : (positiveConstraint(selector?.width) ?? positiveConstraint(size?.width)),
    height:
      typeof ref.height === 'number'
        ? ref.height
        : typeof params?.height === 'number'
          ? params.height
          : (positiveConstraint(selector?.height) ?? positiveConstraint(size?.height)),
    durationMs:
      ref.duration_ms ?? positiveConstraint(selector?.duration_ms_exact) ?? positiveConstraint(selector?.duration_ms),
  };
}

function refContradictsConstraints(
  ref: V1FormatId,
  constraints: CreativeFormatParameterConstraints,
  selectorParams?: unknown
): boolean {
  const refConstraints = legacyRefParameterConstraints(ref, selectorParams);
  if (
    constraints.width !== undefined &&
    refConstraints.width !== undefined &&
    refConstraints.width !== constraints.width
  ) {
    return true;
  }
  if (
    constraints.height !== undefined &&
    refConstraints.height !== undefined &&
    refConstraints.height !== constraints.height
  ) {
    return true;
  }
  if (
    constraints.durationMs !== undefined &&
    typeof refConstraints.durationMs === 'number' &&
    refConstraints.durationMs !== constraints.durationMs
  ) {
    return true;
  }
  return false;
}

function refPinsConstraints(
  ref: V1FormatId,
  constraints: CreativeFormatParameterConstraints,
  selectorParams?: unknown
): boolean {
  const refConstraints = legacyRefParameterConstraints(ref, selectorParams);
  if (constraints.width !== undefined && refConstraints.width === undefined) return false;
  if (constraints.height !== undefined && refConstraints.height === undefined) return false;
  if (constraints.durationMs !== undefined && typeof refConstraints.durationMs !== 'number') return false;
  return true;
}

function legacyIdPinsDimensions(ref: V1FormatId): boolean | undefined {
  const declaration = canonicalDeclarationFromBareId(ref.id, { agentUrl: ref.agent_url });
  if (!declaration) return undefined;
  const params = record(declaration.params) ?? {};
  return (
    typeof params.width === 'number' ||
    typeof params.height === 'number' ||
    typeof params.duration_ms_exact === 'number' ||
    Array.isArray(params.sizes)
  );
}

function refConstraintKey(ref: V1FormatId, selectorParams?: unknown): string {
  const constraints = legacyRefParameterConstraints(ref, selectorParams);
  return [
    agentIdentity(ref.agent_url),
    constraints.width ?? '',
    constraints.height ?? '',
    constraints.durationMs ?? '',
  ].join('|');
}

/**
 * Delivery types a `display_tag` creative uses: a display-tag asset's
 * `delivery_type`, or `tag_url` for a backward-compatible ad-request `url`.
 */
function creativeDisplayTagDeliveryTypes(creative: Record<string, unknown>): Set<string> | undefined {
  if (creative.format_kind !== 'display_tag') return undefined;
  const types = new Set<string>();
  for (const asset of creativeAssetRecords(creative)) {
    if (asset.asset_type === 'display_tag' && typeof asset.delivery_type === 'string') types.add(asset.delivery_type);
    else if (asset.asset_type === 'url' && asset.url_type === 'ad_request') types.add('tag_url');
  }
  return types.size > 0 ? types : undefined;
}

/**
 * Delivery types a `display_tag` legacy candidate accepts: the seller's
 * declaration, else the catalog-backed declaration for the legacy id, else the
 * canonical's `tag_url` default.
 */
function candidateDeliveryTypes(candidate: LegacyCandidate): unknown[] {
  const declared = record(candidate.selectorParams)?.supported_delivery_types;
  if (Array.isArray(declared)) return declared;
  const catalog = record(
    canonicalDeclarationFromBareId(candidate.ref.id, { agentUrl: candidate.ref.agent_url })?.params
  )?.supported_delivery_types;
  return Array.isArray(catalog) ? catalog : ['tag_url'];
}

/**
 * Most-constrained-wins for a canonical creative facing several legacy refs of
 * its kind. A `display_tag` creative first drops refs that do not accept its
 * delivery type (an inline-markup tag never matches a URL-only `display_js`). Compare explicit dimensions or the catalog-backed ID's dimensions
 * with the creative's explicit parameters, or unambiguous primary media facts when
 * several refs remain. Seller option params fill facts absent from a ref and its
 * catalog entry. Drop contradictory refs,
 * prefer refs that pin them, and among refs imposing identical constraints (a
 * seller listing `display_html` at 300x250 next to `display_300x250_html`)
 * prefer the legacy id whose own declaration pins that size over a generic
 * parametrized id. No compatible ref, or refs that still differ in their
 * constraints, leave the caller failing closed.
 */
function preferMostConstrainedLegacyCandidates(
  candidates: LegacyCandidate[],
  creative: Record<string, unknown>
): LegacyCandidate[] {
  let remaining = candidates;
  const mediaKind = ['image', 'video_hosted', 'audio_hosted'].includes(String(creative.format_kind));
  const deliveryTypes = creativeDisplayTagDeliveryTypes(creative);
  if (deliveryTypes) {
    remaining = remaining.filter(candidate => {
      const accepted = candidateDeliveryTypes(candidate);
      return [...deliveryTypes].every(type => accepted.includes(type));
    });
  }
  if (!record(creative.format_parameters)) {
    const supportedSizes = assetRenderedSizes(creative);
    if (supportedSizes.length > 1)
      remaining = remaining.filter(candidate =>
        supportedSizes.some(
          size => !refContradictsConstraints(candidate.ref, size, mediaKind ? candidate.selectorParams : undefined)
        )
      );
  }
  // Intrinsic media facts choose among alternatives; a lone ref may rely on seller scaling.
  const constraints =
    creativeFormatParameterConstraints(creative) ??
    (remaining.length > 1 ? primaryMediaConstraints(creative) : undefined);
  if (constraints) {
    remaining = remaining.filter(
      candidate =>
        !refContradictsConstraints(candidate.ref, constraints, mediaKind ? candidate.selectorParams : undefined)
    );
    const pinned = remaining.filter(candidate =>
      refPinsConstraints(candidate.ref, constraints, mediaKind ? candidate.selectorParams : undefined)
    );
    if (pinned.length > 0) remaining = pinned;
  }
  if (remaining.length <= 1) return remaining;
  const constraintKeys = new Set(
    remaining.map(candidate => refConstraintKey(candidate.ref, mediaKind ? candidate.selectorParams : undefined))
  );
  if (constraintKeys.size !== 1) return remaining;
  const specific = remaining.filter(candidate => legacyIdPinsDimensions(candidate.ref) === true);
  return specific.length > 0 && specific.length < remaining.length ? specific : remaining;
}

function selectLegacyRef(
  creative: Record<string, unknown>,
  container: CreativeFormatSelectorContainer,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  operation = 'creative_delivery',
  candidates = candidatesFromContainer(container, canonicalFormatLegacyResolver, operation)
): V1FormatId | undefined {
  const creativeOptionRef = optionReference(creative.format_option_ref);
  const selectedOptionRefs = Array.isArray(container.format_option_refs)
    ? container.format_option_refs.flatMap(value => {
        const ref = optionReference(value);
        return ref ? [ref] : [];
      })
    : [];
  if (creativeOptionRef) {
    if (selectedOptionRefs.length > 0 && !selectedOptionRefs.some(ref => sameOptionReference(ref, creativeOptionRef))) {
      return undefined;
    }
    // A legacy-only container carries bare legacy refs whose synthetic option
    // ids were minted from the same tuple at discovery time, so a pin can still
    // be matched exactly by re-deriving that id.
    candidates = candidates.filter(candidate =>
      candidate.formatOptionRef
        ? sameOptionReference(candidate.formatOptionRef, creativeOptionRef)
        : migratedFormatOptionId(candidate.ref) === creativeOptionRef.format_option_id
    );
  } else if (selectedOptionRefs.length > 0) {
    candidates = candidates.filter(candidate =>
      selectedOptionRefs.some(ref =>
        candidate.formatOptionRef
          ? sameOptionReference(ref, candidate.formatOptionRef)
          : migratedFormatOptionId(candidate.ref) === ref.format_option_id
      )
    );
  }
  const existing = legacyRef(creative.format_id);
  if (existing) {
    const exact = candidates.filter(
      candidate =>
        sameLegacyIdentity(candidate.ref, existing) &&
        (existing.width === undefined || candidate.ref.width === existing.width) &&
        (existing.height === undefined || candidate.ref.height === existing.height) &&
        (existing.duration_ms === undefined || candidate.ref.duration_ms === existing.duration_ms)
    );
    if (exact.length === 1) return exact[0]!.ref;
    return candidates.length === 0 ? existing : undefined;
  }

  if (typeof creative.format_kind !== 'string') return undefined;
  let matching = candidates.filter(candidate => candidate.formatKind === creative.format_kind);
  const constrained = matching.filter(candidate => refMatchesParams(candidate.ref, candidate.selectorParams));
  if (constrained.length > 0) matching = constrained;
  matching = preferMostConstrainedLegacyCandidates(matching, creative);
  return matching.length === 1 ? matching[0]!.ref : undefined;
}

function legacyUrlTrackerSlotMatches(
  slot: NonNullable<V1FormatDefinition['assets']>[number],
  tracker: LegacyPixelTracker
): boolean {
  return (
    slot.asset_type === 'url' &&
    slot.requirements?.url_type === 'tracker_pixel' &&
    (slot.asset_id === tracker.assetId || slot.requirements.role === tracker.assetId)
  );
}

function projectLegacyAssetKeys(
  assetsValue: unknown,
  definition: V1FormatDefinition | undefined
): { assets: unknown; drifts: VersionDrift[] } {
  const unchanged = { assets: assetsValue, drifts: [] };
  const assets = record(assetsValue);
  if (!assets || !Array.isArray(definition?.assets)) return unchanged;
  const slots = definition.assets.filter(slot => record(slot) !== undefined);
  // Group membership needs its own mapping contract.
  if (slots.some(slot => slot.item_type !== undefined && slot.item_type !== 'individual')) return unchanged;
  const declaredIds = new Set(slots.map(slot => slot.asset_id));
  const availableSlots = slots.filter(
    slot => typeof slot.asset_id === 'string' && slot.asset_id.length > 0 && !Object.hasOwn(assets, slot.asset_id)
  );
  const targetBySource = new Map<string, string>();
  const sourcesByTarget = new Map<string, string[]>();
  const trackersBySource = new Map<string, LegacyPixelTracker[]>();
  for (const [key, value] of Object.entries(assets)) {
    const candidates = (Array.isArray(value) ? value : [value]).map(downgradePixelTracker);
    const trackers =
      candidates.length > 0 && candidates.every((tracker): tracker is LegacyPixelTracker => tracker !== undefined)
        ? candidates
        : undefined;
    const trackerSlotMatches = (slot: NonNullable<V1FormatDefinition['assets']>[number]): boolean =>
      trackers !== undefined && trackers.every(tracker => legacyUrlTrackerSlotMatches(slot, tracker));
    if (declaredIds.has(key)) {
      const slot = slots.find(slot => slot.asset_id === key);
      if (trackers && slot && trackerSlotMatches(slot)) trackersBySource.set(key, trackers);
      continue;
    }
    const asset = record(value);
    if (!trackers && (!asset || typeof asset.asset_type !== 'string')) continue;
    const matches = availableSlots.filter(slot => {
      if (trackerSlotMatches(slot)) return true;
      if (!asset || slot.asset_type !== asset.asset_type) return false;
      if (asset.asset_type === 'url') {
        return typeof asset.url_type === 'string' && asset.url_type === slot.requirements?.url_type;
      }
      if (asset.asset_type === 'pixel_tracker') {
        return (
          typeof asset.event === 'string' &&
          asset.event === slot.event &&
          (asset.event !== 'custom' ||
            (typeof asset.custom_event_name === 'string' && asset.custom_event_name === slot.custom_event_name))
        );
      }
      return true;
    });
    if (matches.length !== 1) continue;
    const slot = matches[0]!;
    const target = slot.asset_id!;
    targetBySource.set(key, target);
    if (trackers && trackerSlotMatches(slot)) trackersBySource.set(key, trackers);
    const sources = sourcesByTarget.get(target) ?? [];
    sources.push(key);
    sourcesByTarget.set(target, sources);
  }
  // Never choose a winner when several assets compete for one slot.
  for (const sources of sourcesByTarget.values()) {
    if (sources.length > 1) {
      for (const source of sources) {
        targetBySource.delete(source);
        trackersBySource.delete(source);
      }
    }
  }
  if (targetBySource.size === 0 && trackersBySource.size === 0) return unchanged;
  const drifts: VersionDrift[] = [];
  for (const [key, trackers] of trackersBySource) {
    trackers.forEach((tracker, index) => {
      const path = `assets.${key}${Array.isArray(assets[key]) ? `[${index}]` : ''}`;
      const drift = pixelTrackerDrift(path, tracker);
      if (drift) drifts.push(drift);
    });
  }
  return {
    assets: Object.fromEntries(
      Object.entries(assets).map(([key, value]) => {
        const trackers = trackersBySource.get(key);
        return [
          targetBySource.get(key) ?? key,
          trackers ? (Array.isArray(value) ? trackers.map(tracker => tracker.asset) : trackers[0]!.asset) : value,
        ];
      })
    ),
    drifts,
  };
}

/**
 * Rendered dimensions of a legacy `html` asset carried onto a canonical
 * `display_tag`. Only the read toward the canonical surface uses this; the
 * legacy projection below never emits them.
 */
function renderedSizeFields(asset: Record<string, unknown>): Record<string, unknown> {
  // The 3.3 schema makes fixed dimensions and responsive sizes exclusive.
  // Historical assets can carry both; explicit dimensions take precedence.
  if (asset.width !== undefined || asset.height !== undefined)
    return {
      ...(asset.width !== undefined && { width: asset.width }),
      ...(asset.height !== undefined && { height: asset.height }),
    };
  return asset.sizes !== undefined ? { sizes: asset.sizes } : {};
}

/**
 * Legacy HTML-markup formats (`display_html`, `display_WxH_html`) take markup
 * as an `html` asset; canonically it is a `display_tag` inline-markup asset
 * (adcontextprotocol/adcp#8339). Carry the bytes into the legacy `content`.
 * `delivery_type` and `markup_type` have no legacy field; declared macros must be refused.
 *
 * The asset's rendered `width`, `height` and `sizes` are AdCP 3.3 fields
 * (`x-added-in: 3.3.0` on `html-asset.json`), and the legacy wire never serves
 * a peer on 3.2 or later: `resolveCreativeFormatWireMode` and the server's
 * per-request wire mode put every 3.2+ release on the canonical wire, where a
 * 3.3 peer gets them on the `display_tag`. So they are dropped here rather
 * than copied. They still select the sized legacy ref, which is how a
 * pre-3.3 seller learns the size (adcontextprotocol/adcp-client#3436).
 */
function projectInlineMarkupToLegacyHtml(
  assetsValue: unknown,
  definition: V1FormatDefinition | undefined,
  operation: string,
  creativeId: string
): unknown {
  const assets = record(assetsValue);
  if (!assets || !Array.isArray(definition?.assets)) return assetsValue;
  const slots = definition.assets.filter(slot => record(slot) !== undefined);
  if (!slots.some(slot => slot.asset_type === 'html') || slots.some(slot => slot.asset_type === 'display_tag')) {
    return assetsValue;
  }
  let changed = false;
  const next = Object.fromEntries(
    Object.entries(assets).map(([key, value]) => {
      const projected = mapAssetSlot(value, item => {
        const asset = record(item);
        if (asset?.asset_type !== 'display_tag' || asset.delivery_type !== 'inline_markup') return item;
        if (typeof asset.markup !== 'string') return item;
        if (asset.macro_declarations !== undefined) {
          throw new CreativeFormatProjectionError(
            operation,
            creativeId,
            'legacy HTML cannot preserve macro_declarations; use canonical display_tag delivery for declared macros'
          );
        }
        return {
          asset_type: 'html',
          content: asset.markup,
          ...(asset.provenance !== undefined && { provenance: asset.provenance }),
        };
      });
      if (projected !== value) changed = true;
      return [key, projected];
    })
  );
  return changed ? next : assetsValue;
}

/**
 * Apply `project` to a manifest slot, which holds one asset or (AdCP 4.0, and
 * accepted by 3.x) an array of assets. The slot keeps its shape, and the same
 * reference is returned when no asset changes.
 */
function mapAssetSlot(value: unknown, project: (asset: unknown) => unknown): unknown {
  if (!Array.isArray(value)) return project(value);
  let changed = false;
  const out = value.map(item => {
    const next = project(item);
    if (next !== item) changed = true;
    return next;
  });
  return changed ? out : value;
}

/** Slot ids a declaration fills with inline-markup `display_tag` assets. */
function inlineMarkupSlotIds(paramsValue: unknown): Set<string> {
  const params = record(paramsValue);
  const types = Array.isArray(params?.supported_delivery_types) ? params.supported_delivery_types : [];
  if (!types.includes('inline_markup') || !Array.isArray(params?.slots)) return new Set();
  return new Set(
    params.slots.flatMap(value => {
      const slot = record(value);
      return slot?.asset_type === 'display_tag' && typeof slot.asset_group_id === 'string' ? [slot.asset_group_id] : [];
    })
  );
}

/**
 * Legacy `html` markup read into an inline-markup `display_tag` slot, using
 * the `standard` default specified by adcontextprotocol/adcp#8357.
 */
function legacyHtmlToInlineMarkup(creative: Record<string, unknown>, paramsValue: unknown): void {
  const assets = record(creative.assets);
  const slotIds = inlineMarkupSlotIds(paramsValue);
  if (!assets || slotIds.size === 0) return;
  let changed = false;
  const next = Object.fromEntries(
    Object.entries(assets).map(([key, value]) => {
      if (!slotIds.has(key)) return [key, value];
      const projected = mapAssetSlot(value, item => {
        const asset = record(item);
        if (asset?.asset_type !== 'html' || typeof asset.content !== 'string') return item;
        return {
          asset_type: 'display_tag',
          delivery_type: 'inline_markup',
          markup_type: 'standard',
          markup: asset.content,
          ...renderedSizeFields(asset),
          ...(asset.provenance !== undefined && { provenance: asset.provenance }),
        };
      });
      if (projected !== value) changed = true;
      return [key, projected];
    })
  );
  if (changed) creative.assets = next;
}

function projectCreative<T extends Record<string, unknown>>(
  creative: T,
  formatId: V1FormatId,
  legacyFormatDefinitions?: readonly V1FormatDefinition[],
  operation = 'creative_delivery'
): T {
  const next: Record<string, unknown> = { ...creative };
  delete next.format_kind;
  delete next.format_option_ref;
  next.format_id = { ...formatId };
  const supplied = legacyFormatDefinitions?.filter(definition => {
    const ref = legacyRef(record(definition)?.format_id);
    return ref !== undefined && sameLegacyIdentity(ref, formatId);
  });
  const definition = supplied?.length ? (supplied.length === 1 ? supplied[0] : undefined) : lookupV1Format(formatId);
  let markupDefinition = definition;
  if (!markupDefinition && !supplied?.length && creative.format_kind === 'display_tag') {
    // Use the same guarded AAO-id alias as discovery, while keeping the
    // seller's original owner tuple on the emitted legacy format_id.
    const canonicalAgentUrl = canonicalizeAgentUrl(formatId.agent_url);
    if (
      canonicalAgentUrl !== null &&
      new URL(canonicalAgentUrl).protocol === 'https:' &&
      !isLikelyPrivateUrl(canonicalAgentUrl)
    ) {
      markupDefinition = lookupUniqueV1FormatById(formatId.id);
    }
  }
  if (Object.hasOwn(creative, 'assets')) {
    const legacyAssets = projectInlineMarkupToLegacyHtml(
      creative.assets,
      markupDefinition,
      operation,
      typeof creative.creative_id === 'string' ? creative.creative_id : '(unknown)'
    );
    const refSize = legacyRefParameterConstraints(formatId);
    const acceptsDimensions =
      Array.isArray(markupDefinition?.accepts_parameters) && markupDefinition.accepts_parameters.includes('dimensions');
    const hasFixedRender =
      Array.isArray(markupDefinition?.renders) &&
      markupDefinition.renders.some(
        render => typeof render.dimensions?.width === 'number' || typeof render.dimensions?.height === 'number'
      );
    if (
      legacyAssets !== creative.assets &&
      acceptsDimensions &&
      !hasFixedRender &&
      refSize.width === undefined &&
      refSize.height === undefined
    ) {
      // Generic HTML refs have no size in their id. Preserve an unambiguous
      // rendered size only when the definition accepts parameterized dimensions,
      // instead of adding 3.3 HTML-asset fields or changing a fixed format's id.
      const inlineAssets = Object.fromEntries(
        Object.entries(record(creative.assets) ?? {}).filter(([, value]) => {
          const asset = record(value);
          return asset?.asset_type === 'display_tag' && asset.delivery_type === 'inline_markup';
        })
      );
      const size = assetRenderedSize({ assets: inlineAssets });
      const requested = creativeFormatParameterConstraints(creative);
      if (
        typeof size?.width === 'number' &&
        typeof size.height === 'number' &&
        Number.isSafeInteger(size.width) &&
        Number.isSafeInteger(size.height) &&
        size.width > 0 &&
        size.height > 0 &&
        (requested?.width === undefined || requested.width === size.width) &&
        (requested?.height === undefined || requested.height === size.height)
      ) {
        next.format_id = { ...formatId, width: size.width, height: size.height };
      }
    }
    // A bare-id alias can establish markup representation, but only an exact
    // or caller-supplied definition establishes the seller's asset slot IDs.
    const projected = projectLegacyAssetKeys(legacyAssets, definition);
    next.assets = projected.assets;
    transferLegacyCreativeMetadata(creative, next);
    rememberCreativeDeliveryDiagnostics(next, projected.drifts);
  }
  return next as T;
}

function dedupeLegacyRefs(refs: readonly V1FormatId[]): V1FormatId[] {
  return [...new Map(refs.map(ref => [candidateKey({ ref }), { ...ref }])).values()];
}

function projectPackageSelectors(
  pkg: Record<string | symbol, unknown>,
  wireMode: CreativeFormatWireMode,
  operation: string,
  legacyFormatConverter?: LegacyFormatConverter,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  formatOptionRefsOnWire = false
): Record<string | symbol, unknown> {
  const next = { ...pkg };
  const optionRefs = Array.isArray(pkg.format_option_refs)
    ? pkg.format_option_refs.flatMap(value => {
        const ref = optionReference(value);
        return ref ? [ref] : [];
      })
    : [];
  const legacyRefs = refsFromValue(pkg.format_ids);
  const candidates = candidatesFromContainer(
    pkg as CreativeFormatSelectorContainer,
    wireMode === 'canonical' ? undefined : canonicalFormatLegacyResolver,
    operation
  );
  const canonicalKind = typeof pkg.format_kind === 'string' ? pkg.format_kind : undefined;

  if (wireMode === 'canonical') {
    if (optionRefs.length > 0) {
      // Rebuild the array before transport so SDK-private downgrade metadata
      // never crosses the canonical wire boundary.
      next.format_option_refs = optionRefs.map(ref => ({ ...ref }));
    }
    if (legacyRefs.length > 0) {
      let mappedRefs = legacyRefs.flatMap(legacy => {
        const matches = candidates.filter(candidate => sameLegacyIdentity(candidate.ref, legacy));
        if (matches.length !== 1 || !matches[0]!.formatOptionRef) return [];
        return [matches[0]!.formatOptionRef];
      });
      if (optionRefs.length === 0 && mappedRefs.length !== legacyRefs.length) {
        const productId = typeof pkg.product_id === 'string' ? pkg.product_id : '<package-selector>';
        const projected = projectV1ProductToV2(
          {
            product_id: productId,
            name: productId,
            description: 'legacy package selector normalization',
            format_ids: legacyRefs,
          },
          { legacyFormatConverter }
        );
        const projectedRefs = projected.v2.format_options.flatMap(option => {
          const ref = optionReference(option);
          return ref ? [ref] : [];
        });
        if (projected.diagnostics.length > 0 || projectedRefs.length !== legacyRefs.length) {
          // Cannot convert this package's legacy format_ids to canonical format_option_refs.
          // Return the package unchanged rather than throwing so responses for existing
          // buys remain usable. These buys were created before canonical format_option_refs
          // were enforced at write time.
          return next;
        }
        mappedRefs = projectedRefs;
      }
      if (optionRefs.length === 0) next.format_option_refs = mappedRefs;
    }
    delete next.format_ids;
  } else {
    if (optionRefs.length > 0) {
      const selectedCandidates = candidates.filter(
        candidate =>
          candidate.formatOptionRef &&
          optionRefs.some(selected => sameOptionReference(selected, candidate.formatOptionRef!))
      );
      const everyOptionMapped = optionRefs.every(selected =>
        selectedCandidates.some(candidate =>
          candidate.formatOptionRef ? sameOptionReference(selected, candidate.formatOptionRef) : false
        )
      );
      if (!everyOptionMapped || selectedCandidates.length === 0) {
        let resolved: V1FormatId[] | undefined;
        try {
          if (!containerOptsOutOfLegacy(pkg as CreativeFormatSelectorContainer)) {
            resolved = resolveCanonicalFormatLegacyRefs(canonicalFormatLegacyResolver, {
              source: 'selector',
              selector: pkg as Record<string, unknown>,
              operation,
              field: '(package selector)',
            });
          }
        } catch (error) {
          if (!(error instanceof CanonicalFormatLegacyResolutionError)) throw error;
          throw new CreativeFormatProjectionError(
            operation,
            '(package selector)',
            'canonical format legacy resolver returned an invalid or ambiguous package mapping'
          );
        }
        if (!resolved) {
          if (formatOptionRefsOnWire) {
            // AdCP 3.1 package requests define format_option_refs, so the
            // seller resolves the selection itself. Omitting it instead would
            // activate every product format (adcp-client#3665).
            next.format_option_refs = optionRefs.map(ref => ({ ...ref }));
            delete next.format_kind;
            delete next.params;
            return next;
          }
          throw new CreativeFormatProjectionError(
            operation,
            '(package selector)',
            'canonical format_option_refs have no complete legacy representation; re-run getProducts() or configure canonicalFormatLegacyResolver for persisted selections'
          );
        }
        next.format_ids = resolved;
        delete next.format_option_refs;
        delete next.format_kind;
        delete next.params;
        return next;
      }
      next.format_ids = dedupeLegacyRefs(selectedCandidates.map(candidate => candidate.ref));
      delete next.format_option_refs;
    } else if (canonicalKind) {
      const selectedCandidates = candidates.filter(candidate => candidate.formatKind === canonicalKind);
      if (selectedCandidates.length === 1) {
        next.format_ids = [{ ...selectedCandidates[0]!.ref }];
      } else {
        let resolved: V1FormatId[] | undefined;
        try {
          if (!containerOptsOutOfLegacy(pkg as CreativeFormatSelectorContainer, canonicalKind)) {
            resolved = resolveCanonicalFormatLegacyRefs(
              canonicalFormatLegacyResolver,
              {
                source: 'selector',
                selector: pkg as Record<string, unknown>,
                operation,
                field: '(package selector)',
              },
              true
            );
          }
        } catch (error) {
          if (!(error instanceof CanonicalFormatLegacyResolutionError)) throw error;
          throw new CreativeFormatProjectionError(
            operation,
            '(package selector)',
            'canonical format legacy resolver returned an invalid or ambiguous package mapping'
          );
        }
        if (resolved) {
          next.format_ids = resolved;
        } else {
          throw new CreativeFormatProjectionError(
            operation,
            '(package selector)',
            'canonical package format_kind has no unambiguous legacy representation; select a format_option_ref from the product before delivery'
          );
        }
      }
    }
    delete next.format_kind;
    delete next.params;
  }

  return next;
}

function canonicalizeCreative<T extends Record<string, unknown>>(
  creative: T,
  selectorContainer: CreativeFormatSelectorContainer,
  operation: string,
  legacyFormatConverter?: LegacyFormatConverter,
  convertLegacyMarkup = false
): T {
  const creativeId = typeof creative.creative_id === 'string' ? creative.creative_id : '(unknown)';
  const hasCanonicalKind = typeof creative.format_kind === 'string';
  if (hasCanonicalKind && creative.format_id !== undefined) {
    throw new CreativeFormatProjectionError(
      operation,
      creativeId,
      'creative must not declare both canonical format_kind and legacy format_id'
    );
  }
  if (hasCanonicalKind && creative.format_id === undefined) {
    if (!CANONICAL_FORMAT_KINDS.has(creative.format_kind as CanonicalFormatKind)) {
      throw new CreativeFormatProjectionError(
        operation,
        creativeId,
        `unknown canonical format_kind ${creative.format_kind}`
      );
    }
    const creativeOptionRef = optionReference(creative.format_option_ref);
    const selectedRefs = selectedOptionReferences(selectorContainer);
    if (
      creativeOptionRef &&
      selectedRefs.length > 0 &&
      !selectedRefs.some(ref => sameOptionReference(ref, creativeOptionRef))
    ) {
      throw new CreativeFormatProjectionError(
        operation,
        creativeId,
        'creative format_option_ref conflicts with the package selected format_option_refs'
      );
    }
    return creative;
  }
  const existing = legacyRef(creative.format_id);
  if (!existing) {
    throw new CreativeFormatProjectionError(
      operation,
      creativeId,
      'creative must identify its format canonically with format_kind'
    );
  }

  const matchingCandidates = candidatesFromContainer(selectorContainer).filter(
    candidate =>
      sameLegacyIdentity(candidate.ref, existing) &&
      (existing.width === undefined || candidate.ref.width === existing.width) &&
      (existing.height === undefined || candidate.ref.height === existing.height) &&
      (existing.duration_ms === undefined || candidate.ref.duration_ms === existing.duration_ms)
  );
  if (matchingCandidates.length === 1 && matchingCandidates[0]!.formatKind) {
    const candidate = matchingCandidates[0]!;
    const next: Record<string, unknown> = { ...creative, format_kind: candidate.formatKind };
    delete next.format_id;
    if (candidate.formatOptionRef) next.format_option_ref = candidate.formatOptionRef;
    if (convertLegacyMarkup && candidate.formatKind === 'display_tag') {
      const declared = record(candidate.selectorParams);
      const types = declared?.supported_delivery_types;
      if (!Array.isArray(types) || types.includes('inline_markup')) {
        legacyHtmlToInlineMarkup(
          next,
          Array.isArray(declared?.slots)
            ? candidate.selectorParams
            : canonicalDeclarationFromBareId(existing.id, { agentUrl: existing.agent_url })?.params
        );
      }
    }
    if (candidate.formatKind === 'custom' && !candidate.formatOptionRef) {
      throw new CreativeFormatProjectionError(
        operation,
        creativeId,
        'custom product format must provide format_option_id so the canonical creative retains a concrete identity'
      );
    }
    return next as T;
  }
  const selectorCandidates = candidatesFromContainer(selectorContainer);
  if (selectorCandidates.length > 0 && matchingCandidates.length !== 1) {
    throw new CreativeFormatProjectionError(
      operation,
      creativeId,
      matchingCandidates.length === 0
        ? 'legacy format reference conflicts with the selected seller format identity or constraints'
        : 'legacy format reference is ambiguous within the selected seller format options'
    );
  }

  const { v2, diagnostics } = projectV1ProductToV2(
    {
      product_id: `<creative:${creativeId}>`,
      name: creativeId,
      description: 'legacy creative normalization',
      format_ids: [existing],
    },
    { legacyFormatConverter }
  );
  const declaration = v2.format_options[0];
  if (!declaration) {
    const diagnostic = diagnostics[0];
    const failure =
      diagnostic?.code === 'FORMAT_PROJECTION_FAILED' ? diagnostic.error.details.resolution_failure : undefined;
    throw new CreativeFormatProjectionError(
      operation,
      creativeId,
      `legacy creative format has no canonical conversion${failure ? ` (${failure})` : ''}`
    );
  }
  const next: Record<string, unknown> = { ...creative, format_kind: declaration.format_kind };
  delete next.format_id;
  if (convertLegacyMarkup) legacyHtmlToInlineMarkup(next, declaration.params);
  const candidateOptionRef =
    matchingCandidates.length === 1 && matchingCandidates[0]!.formatKind === declaration.format_kind
      ? matchingCandidates[0]!.formatOptionRef
      : undefined;
  const convertedOptionRef = optionReference(declaration) ?? candidateOptionRef;
  if (convertedOptionRef) next.format_option_ref = convertedOptionRef;
  if (declaration.format_kind === 'custom' && !convertedOptionRef) {
    throw new CreativeFormatProjectionError(
      operation,
      creativeId,
      'custom legacy conversion must provide format_option_id so the canonical creative retains a concrete identity'
    );
  }
  return next as T;
}

/**
 * Project identity and asset keys for the selected wire mode. Optional
 * `legacyFormatDefinitions` override bundled definitions by exact format owner
 * and ID; ambiguous definitions leave asset keys unchanged.
 */
export function projectCreativeForDelivery<T extends CreativeAsset>(
  creative: T,
  selectorContainer: CreativeFormatSelectorContainer,
  wireMode?: 'canonical',
  operation?: string,
  legacyFormatConverter?: LegacyFormatConverter,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  legacyFormatDefinitions?: readonly V1FormatDefinition[]
): CanonicalProjectedCreative<T>;
export function projectCreativeForDelivery<T extends CreativeAsset>(
  creative: T,
  selectorContainer: CreativeFormatSelectorContainer,
  wireMode: 'legacy' | 'unknown',
  operation?: string,
  legacyFormatConverter?: LegacyFormatConverter,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  legacyFormatDefinitions?: readonly V1FormatDefinition[]
): LegacyProjectedCreative<T>;
export function projectCreativeForDelivery<T extends CreativeAsset>(
  creative: T,
  selectorContainer: CreativeFormatSelectorContainer,
  wireMode: CreativeFormatWireMode,
  operation?: string,
  legacyFormatConverter?: LegacyFormatConverter,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  legacyFormatDefinitions?: readonly V1FormatDefinition[]
): CanonicalProjectedCreative<T> | LegacyProjectedCreative<T>;
export function projectCreativeForDelivery<T extends CreativeAsset>(
  creative: T,
  selectorContainer: CreativeFormatSelectorContainer,
  wireMode: CreativeFormatWireMode = 'canonical',
  operation = 'creative_delivery',
  legacyFormatConverter?: LegacyFormatConverter,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  legacyFormatDefinitions?: readonly V1FormatDefinition[]
): CanonicalProjectedCreative<T> | LegacyProjectedCreative<T> {
  const inputRecord = creative as unknown as Record<string, unknown>;
  const originalLegacyRef = legacyRef(inputRecord.format_id);
  const creativeRecord = canonicalizeCreative(
    inputRecord,
    selectorContainer,
    operation,
    legacyFormatConverter,
    wireMode === 'canonical'
  );
  transferLegacyCreativeMetadata(inputRecord, creativeRecord);
  if (wireMode === 'canonical') return creativeRecord as unknown as CanonicalProjectedCreative<T>;
  if (originalLegacyRef) {
    const selectedOriginal = selectLegacyRef(inputRecord, selectorContainer, canonicalFormatLegacyResolver, operation);
    if (selectedOriginal) {
      return projectCreative(
        creativeRecord,
        selectedOriginal,
        legacyFormatDefinitions,
        operation
      ) as unknown as LegacyProjectedCreative<T>;
    }
    throw new CreativeFormatProjectionError(
      operation,
      typeof inputRecord.creative_id === 'string' ? inputRecord.creative_id : '(unknown)',
      'the original legacy format reference conflicts with the selected seller format identity or constraints'
    );
  }
  const formatId = selectLegacyRef(creativeRecord, selectorContainer, canonicalFormatLegacyResolver, operation);
  if (formatId)
    return projectCreative(
      creativeRecord,
      formatId,
      legacyFormatDefinitions,
      operation
    ) as unknown as LegacyProjectedCreative<T>;

  if (typeof creativeRecord.format_kind === 'string') {
    const creativeId = typeof creativeRecord.creative_id === 'string' ? creativeRecord.creative_id : '(unknown)';
    const allCandidates = candidatesFromContainer(selectorContainer, canonicalFormatLegacyResolver, operation);
    let candidates = allCandidates.filter(candidate => candidate.formatKind === creativeRecord.format_kind);
    const constrained = candidates.filter(candidate => refMatchesParams(candidate.ref, selectorContainer.params));
    if (constrained.length > 0) candidates = constrained;
    candidates = preferMostConstrainedLegacyCandidates(candidates, creativeRecord);
    let resolved: V1FormatId[] | undefined;
    try {
      if (
        !containerOptsOutOfLegacy(
          selectorContainer,
          creativeRecord.format_kind,
          optionReference(creativeRecord.format_option_ref)
        )
      ) {
        resolved = resolveCanonicalFormatLegacyRefs(
          canonicalFormatLegacyResolver,
          {
            source: 'creative',
            creative: creativeRecord,
            selector: selectorContainer as Record<string, unknown>,
            operation,
            field: creativeId,
          },
          true
        );
      }
    } catch (error) {
      if (!(error instanceof CanonicalFormatLegacyResolutionError)) throw error;
      throw new CreativeFormatProjectionError(
        operation,
        creativeId,
        'canonical format legacy resolver returned an invalid or ambiguous creative mapping'
      );
    }
    if (resolved)
      return projectCreative(
        creativeRecord,
        resolved[0]!,
        legacyFormatDefinitions,
        operation
      ) as unknown as LegacyProjectedCreative<T>;
    const pinned = optionReference(creativeRecord.format_option_ref) !== undefined;
    if (candidates.length === 1 && !pinned) {
      return projectCreative(
        creativeRecord,
        candidates[0]!.ref,
        legacyFormatDefinitions,
        operation
      ) as unknown as LegacyProjectedCreative<T>;
    }
    if (candidates.length > 1) {
      throw new CreativeFormatProjectionError(
        operation,
        creativeId,
        `the seller advertised ${candidates.length} legacy refs for canonical kind ${creativeRecord.format_kind}` +
          (candidates.some(candidate => legacyIdPinsDimensions(candidate.ref) === true)
            ? '; set format_parameters.width/height or give the asset one rendered width/height to select one'
            : '')
      );
    }
    const reason = pinned
      ? 'the creative is pinned to a format option that names none of the selected seller product legacy format references'
      : describeUnmatchedLegacyCandidates(creativeRecord, allCandidates);
    throw new CreativeFormatProjectionError(operation, creativeId, reason);
  }
  return creative as unknown as LegacyProjectedCreative<T>;
}

/**
 * Why no legacy ref of the creative's canonical kind survived selection. Error
 * text only: selection itself is unchanged. The checks mirror
 * preferMostConstrainedLegacyCandidates, in order: kind, delivery type, size.
 */
function describeUnmatchedLegacyCandidates(
  creative: Record<string, unknown>,
  allCandidates: readonly LegacyCandidate[]
): string {
  const generic = 'the selected seller product did not provide one unambiguous legacy format reference';
  const kind = String(creative.format_kind);
  if (allCandidates.length === 0) return generic;
  const sameKind = allCandidates.filter(candidate => candidate.formatKind === kind);
  if (sameKind.length === 0) {
    const offered = [
      ...new Set(allCandidates.flatMap(candidate => (candidate.formatKind ? [candidate.formatKind] : []))),
    ];
    if (offered.length === 0) return generic;
    const htmlMarkupHint =
      kind === 'html5' && offered.includes('display_tag')
        ? '. HTML-markup formats (display_html, display_WxH_html) take display_tag inline markup since SDK 17; send HTML snippets as a display_tag asset with delivery_type inline_markup (docs/migration-16-to-17.md)'
        : '';
    return `the selected seller product offers legacy refs for canonical kind ${offered.join(', ')}, not ${kind}${htmlMarkupHint}`;
  }
  const deliveryTypes = creativeDisplayTagDeliveryTypes(creative);
  if (deliveryTypes) {
    const accepting = sameKind.filter(candidate => {
      const accepted = candidateDeliveryTypes(candidate);
      return [...deliveryTypes].every(type => accepted.includes(type));
    });
    if (accepting.length === 0) {
      const accepted = [...new Set(sameKind.flatMap(candidate => candidateDeliveryTypes(candidate).map(String)))];
      return `none of the seller's ${sameKind.length} ${kind} legacy refs accepts delivery_type ${[...deliveryTypes].join(', ')} (they accept ${accepted.join(', ')})`;
    }
  }
  const size = creativeFormatParameterConstraints(creative);
  if (size?.width !== undefined && size.height !== undefined) {
    return `none of the seller's ${sameKind.length} ${kind} legacy refs matches the creative's ${size.width}x${size.height} size`;
  }
  return generic;
}

/**
 * Project a create/update media-buy request's packages and creatives to the
 * seller's creative wire. On the legacy wire, pass `formatOptionRefsOnWire`
 * when the seller's release defines package `format_option_refs` (AdCP 3.1;
 * see {@link releaseCarriesPackageFormatOptionRefs}): selections with no
 * legacy `format_ids` are then sent as `format_option_refs` instead of
 * throwing. Selections that do map are still rewritten to `format_ids`.
 */
export function projectMediaBuyCreativesForDelivery<T>(
  request: T,
  wireMode: 'canonical',
  operation?: 'create_media_buy' | 'update_media_buy',
  legacyFormatConverter?: LegacyFormatConverter,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  legacyFormatDefinitions?: readonly V1FormatDefinition[],
  formatOptionRefsOnWire?: boolean
): ProjectedMediaBuyCreativeRequest<T, 'canonical'>;
export function projectMediaBuyCreativesForDelivery<T>(
  request: T,
  wireMode: 'legacy' | 'unknown',
  operation?: 'create_media_buy' | 'update_media_buy',
  legacyFormatConverter?: LegacyFormatConverter,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  legacyFormatDefinitions?: readonly V1FormatDefinition[],
  formatOptionRefsOnWire?: boolean
): ProjectedMediaBuyCreativeRequest<T, 'legacy'>;
export function projectMediaBuyCreativesForDelivery<T>(
  request: T,
  wireMode: CreativeFormatWireMode,
  operation?: 'create_media_buy' | 'update_media_buy',
  legacyFormatConverter?: LegacyFormatConverter,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  legacyFormatDefinitions?: readonly V1FormatDefinition[],
  formatOptionRefsOnWire?: boolean
): ProjectedMediaBuyCreativeRequest<T, 'canonical'> | ProjectedMediaBuyCreativeRequest<T, 'legacy'>;
export function projectMediaBuyCreativesForDelivery<T>(
  request: T,
  wireMode: CreativeFormatWireMode = 'canonical',
  operation: 'create_media_buy' | 'update_media_buy' = 'create_media_buy',
  legacyFormatConverter?: LegacyFormatConverter,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  legacyFormatDefinitions?: readonly V1FormatDefinition[],
  formatOptionRefsOnWire = false
): ProjectedMediaBuyCreativeRequest<T, 'canonical'> | ProjectedMediaBuyCreativeRequest<T, 'legacy'> {
  const requestRecord = record(request);
  if (!requestRecord) return request as ProjectedMediaBuyCreativeRequest<T, 'canonical'>;
  let changed = false;
  const next = { ...requestRecord };
  for (const key of ['packages', 'new_packages'] as const) {
    const packages = requestRecord[key];
    if (!Array.isArray(packages)) continue;
    next[key] = packages.map(packageValue => {
      const pkg = record(packageValue);
      if (!pkg) return packageValue;
      const creatives = Array.isArray(pkg.creatives)
        ? pkg.creatives.map(creativeValue => {
            const creative = record(creativeValue);
            if (!creative) return creativeValue;
            const projected = projectCreativeForDelivery(
              creative as unknown as CreativeAsset,
              pkg as CreativeFormatSelectorContainer,
              wireMode,
              operation,
              legacyFormatConverter,
              canonicalFormatLegacyResolver,
              legacyFormatDefinitions
            );
            if (projected !== creativeValue) changed = true;
            return projected;
          })
        : undefined;
      const projectedPackage = projectPackageSelectors(
        pkg,
        wireMode,
        operation,
        legacyFormatConverter,
        canonicalFormatLegacyResolver,
        // update_media_buy `packages` are package updates, which never carry
        // a format selector; `new_packages` are package requests.
        formatOptionRefsOnWire && (operation === 'create_media_buy' || key === 'new_packages')
      );
      if (projectedPackage !== packageValue) changed = true;
      return creatives ? { ...projectedPackage, creatives } : projectedPackage;
    });
  }
  return (changed ? next : request) as
    | ProjectedMediaBuyCreativeRequest<T, 'canonical'>
    | ProjectedMediaBuyCreativeRequest<T, 'legacy'>;
}

/** Keep repeated selection/diagnostic reads on the same caller resolver answers. */
function memoizePackageResolver(
  resolver: CanonicalFormatLegacyResolver | undefined
): CanonicalFormatLegacyResolver | undefined {
  if (!resolver) return undefined;
  type Answer = { ok: true; value: ReturnType<CanonicalFormatLegacyResolver> } | { ok: false; error: unknown };
  const cache = new WeakMap<object, Map<string, Answer>>();
  return context => {
    const owner =
      context.source === 'product'
        ? context.declaration
        : context.source === 'creative'
          ? context.creative
          : context.selector;
    const key = JSON.stringify([
      context.source,
      context.field,
      context.source === 'product' ? context.productId : context.operation,
    ]);
    let answers = cache.get(owner);
    if (!answers) {
      answers = new Map();
      cache.set(owner, answers);
    }
    let answer = answers.get(key);
    if (!answer) {
      try {
        // The caller may reuse one mutable mapping object between answers.
        answer = {
          ok: true,
          value: resolveCanonicalFormatLegacyRefs(resolver, context, context.source === 'creative'),
        };
      } catch (error) {
        answer = { ok: false, error };
      }
      answers.set(key, answer);
    }
    if (!answer.ok) throw answer.error;
    return answer.value;
  };
}

function assignedLegacyCandidates(
  creative: Record<string, unknown>,
  selector: CreativeFormatSelectorContainer,
  candidates: readonly LegacyCandidate[]
): LegacyCandidate[] {
  const pin = optionReference(creative.format_option_ref);
  const selected = selectedOptionReferences(selector);
  if (pin && selected.length > 0 && !selected.some(ref => sameOptionReference(ref, pin))) return [];
  return candidates.filter(candidate => {
    if (typeof creative.format_kind === 'string' && candidate.formatKind !== creative.format_kind) return false;
    if (pin)
      return candidate.formatOptionRef
        ? sameOptionReference(candidate.formatOptionRef, pin)
        : migratedFormatOptionId(candidate.ref) === pin.format_option_id;
    return (
      selected.length === 0 ||
      selected.some(ref =>
        candidate.formatOptionRef
          ? sameOptionReference(candidate.formatOptionRef, ref)
          : migratedFormatOptionId(candidate.ref) === ref.format_option_id
      )
    );
  });
}

function assignedDeclarationParameters(
  creative: Record<string, unknown>,
  selector: CreativeFormatSelectorContainer
): unknown[] {
  const pin = optionReference(creative.format_option_ref);
  const selected = selectedOptionReferences(selector);
  const collect = (container: CreativeFormatSelectorContainer): unknown[] => [
    ...[...(container.format_options ?? []), ...selectedFormatOptions(container)].flatMap(value => {
      const declaration = record(value);
      if (!declaration || declaration.format_kind !== creative.format_kind) return [];
      const ref = optionReference(declaration);
      if (pin && (!ref || !sameOptionReference(ref, pin))) return [];
      if (!pin && selected.length > 0 && (!ref || !selected.some(value => sameOptionReference(value, ref)))) return [];
      return [declaration.params ?? container.params];
    }),
    ...(container.selector_containers ?? []).flatMap(collect),
  ];
  const parameters = collect(selector);
  return parameters.length > 0 ? parameters : [selector.params];
}

function matchesDurationRange(
  params: Record<string, unknown> | undefined,
  duration: number | undefined,
  requireKnownDuration = false
): boolean {
  const range = params?.duration_ms_range;
  if (range === undefined || Object.hasOwn(params!, 'duration_ms_exact')) return true;
  return (
    Array.isArray(range) &&
    range.length === 2 &&
    range.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0) &&
    range[0] <= range[1] &&
    (duration === undefined ? !requireKnownDuration : duration >= range[0] && duration <= range[1])
  );
}

/** One package's independent legacy resolution, kept for cross-package reconciliation. */
type ResolvedLegacyAssignment = {
  packageId: string;
  ref: V1FormatId;
  value: Record<string, unknown>;
  /** Params of the package declarations that produced `ref`. */
  declarationParams: readonly unknown[];
};

/** A legacy format_id constraint that assigned packages state incompatibly. */
type LegacyFormatRefConflict = {
  constraint: 'format_id' | 'size' | 'duration';
  values: Array<{ value: string; package_ids: string[] }>;
};

function groupConflict(
  constraint: LegacyFormatRefConflict['constraint'],
  groups: Map<string, Set<string>>
): LegacyFormatRefConflict | undefined {
  if (groups.size <= 1) return undefined;
  return {
    constraint,
    values: [...groups].map(([value, packageIds]) => ({ value, package_ids: [...packageIds] })),
  };
}

function addToGroup(groups: Map<string, Set<string>>, value: string, packageId: string): void {
  const group = groups.get(value) ?? new Set<string>();
  group.add(packageId);
  groups.set(value, group);
}

function describeLegacyFormatRefConflict(conflict: LegacyFormatRefConflict): string {
  const label =
    conflict.constraint === 'format_id'
      ? 'format identity (agent_url, id)'
      : conflict.constraint === 'size'
        ? 'size (width, height)'
        : 'duration (duration_ms)';
  const values = conflict.values
    .map(entry => `${entry.value} for ${entry.package_ids.map(id => JSON.stringify(id)).join(', ')}`)
    .join(' vs ');
  return `${label} conflicts: ${values}`;
}

/** The shared size read from the resolved refs; an axis no ref states is omitted. */
type SharedSize = { width?: number; height?: number };

/** What one declaration, or a package's own resolved ref, accepts for one constraint. */
type Acceptor<T> = { accepts(value: T): boolean; label: string };

/** Relative tolerance for `aspect_ratio`, so 940x529 satisfies 16:9. */
const ASPECT_RATIO_TOLERANCE = CREATIVE_FIT_ASPECT_RATIO_TOLERANCE;

const SIZE_PARAM_KEYS = new Set([
  'width',
  'height',
  'sizes',
  'min_width',
  'max_width',
  'min_height',
  'max_height',
  'aspect_ratio',
  'orientation',
]);

/** Keys that constrain a size by name; any outside SIZE_PARAM_KEYS fail closed. */
const SIZE_FAMILY_KEY = /(^|_)(width|height|sizes?|aspect_ratio|orientation)$/;

function sizeLabel(width: number | undefined, height: number | undefined): string {
  if (width !== undefined && height !== undefined) return `${width}x${height}`;
  return width !== undefined ? `width ${width}` : `height ${height}`;
}

function unionLabel(labels: readonly string[]): string {
  const unique = [...new Set(labels)];
  return unique.length === 1 ? unique[0]! : `one of ${unique.join(', ')}`;
}

/**
 * Size predicate for one declaration's params or one `sizes` entry: exact
 * width/height, min/max bounds, orientation, aspect ratio and `sizes` lists
 * (any entry). A check on an axis the shared ref omits passes, because the
 * omitted dimension is what the package resolved to on its own. A size key or
 * value this does not understand rejects every size (fail closed). Returns
 * `undefined` when the params place no size constraint.
 */
function sizeParamsAcceptor(params: Record<string, unknown>): Acceptor<SharedSize> | undefined {
  const checks: Array<(size: SharedSize) => boolean> = [];
  const labels: string[] = [];
  let understood = true;
  const dimension = (key: string): number | undefined => {
    if (params[key] === undefined) return undefined;
    const value = positiveConstraint(params[key]);
    if (value === undefined) {
      understood = false;
      labels.push(`${key} ${JSON.stringify(params[key])}`);
    }
    return value;
  };
  const width = dimension('width');
  const height = dimension('height');
  if (width !== undefined || height !== undefined) {
    checks.push(
      size =>
        (width === undefined || size.width === undefined || size.width === width) &&
        (height === undefined || size.height === undefined || size.height === height)
    );
    labels.push(sizeLabel(width, height));
  }
  for (const [key, axis, minimum] of [
    ['min_width', 'width', true],
    ['max_width', 'width', false],
    ['min_height', 'height', true],
    ['max_height', 'height', false],
  ] as const) {
    const bound = dimension(key);
    if (bound === undefined) continue;
    checks.push(size => {
      const value = size[axis];
      return value === undefined || (minimum ? value >= bound : value <= bound);
    });
    labels.push(`${key} ${bound}`);
  }
  const bothAxes =
    (test: (width: number, height: number) => boolean) =>
    (size: SharedSize): boolean =>
      size.width === undefined || size.height === undefined || test(size.width, size.height);
  if (params.orientation !== undefined) {
    const orientation = params.orientation;
    const test =
      orientation === 'horizontal' || orientation === 'landscape'
        ? (w: number, h: number) => w > h
        : orientation === 'vertical' || orientation === 'portrait'
          ? (w: number, h: number) => h > w
          : orientation === 'square'
            ? (w: number, h: number) => w === h
            : undefined;
    if (test) checks.push(bothAxes(test));
    else understood = false;
    labels.push(`orientation ${JSON.stringify(orientation)}`);
  }
  if (params.aspect_ratio !== undefined) {
    const match =
      typeof params.aspect_ratio === 'string'
        ? /^([0-9]+(?:\.[0-9]+)?):([0-9]+(?:\.[0-9]+)?)$/.exec(params.aspect_ratio)
        : null;
    const ratio = match ? Number(match[1]) / Number(match[2]) : Number.NaN;
    if (Number.isFinite(ratio) && ratio > 0) {
      checks.push(bothAxes((w, h) => Math.abs(w / h / ratio - 1) <= ASPECT_RATIO_TOLERANCE));
    } else understood = false;
    labels.push(`aspect_ratio ${JSON.stringify(params.aspect_ratio)}`);
  }
  if (params.sizes !== undefined) {
    const entries = Array.isArray(params.sizes)
      ? params.sizes.map(entry => {
          const entryParams = record(entry);
          // An entry that is not an object or places no constraint is not understood.
          return entryParams ? sizeParamsAcceptor(entryParams) : undefined;
        })
      : [];
    if (entries.length > 0 && entries.every(entry => entry !== undefined)) {
      checks.push(size => entries.some(entry => entry!.accepts(size)));
      labels.push(unionLabel(entries.map(entry => entry!.label)));
    } else {
      understood = false;
      labels.push(`sizes ${JSON.stringify(params.sizes)}`);
    }
  }
  for (const key of Object.keys(params)) {
    if (SIZE_FAMILY_KEY.test(key) && !SIZE_PARAM_KEYS.has(key)) {
      understood = false;
      labels.push(`${key} ${JSON.stringify(params[key])}`);
    }
  }
  const label = labels.join(', ');
  if (!understood) return { accepts: () => false, label: `${label} (not understood)` };
  return checks.length > 0 ? { accepts: size => checks.every(check => check(size)), label } : undefined;
}

/** Duration predicate for one declaration: an exact duration, else a range; `undefined` when open. */
function durationParamsAcceptor(params: Record<string, unknown>): Acceptor<number> | undefined {
  // `duration_ms_exact` takes precedence over `duration_ms_range` (AdCP schema).
  for (const key of ['duration_ms_exact', 'duration_ms']) {
    if (params[key] === undefined) continue;
    const exact = positiveConstraint(params[key]);
    return exact === undefined
      ? { accepts: () => false, label: `${key} ${JSON.stringify(params[key])} (not understood)` }
      : { accepts: value => value === exact, label: String(exact) };
  }
  const range = params.duration_ms_range;
  if (range === undefined) return undefined;
  const label = `duration_ms_range ${JSON.stringify(range)}`;
  const bound = (value: unknown): value is number | null =>
    value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
  const [low, high]: [number | null, number | null] =
    Array.isArray(range) && range.length === 2 && range.every(bound) ? [range[0]!, range[1]!] : [null, null];
  if ((low === null && high === null) || (low !== null && high !== null && low > high)) {
    return { accepts: () => false, label: `${label} (not understood)` };
  }
  return { accepts: value => (low === null || value >= low) && (high === null || value <= high), label };
}

/**
 * Union a package's declarations: it accepts what any declaration accepts,
 * and is open when any declaration is. `required` (the catalog entry for the
 * id) applies on top.
 */
function packageAcceptor<T>(
  declarations: ReadonlyArray<Acceptor<T> | undefined>,
  required?: Acceptor<T>
): Acceptor<T> | undefined {
  const declared =
    declarations.length === 0 || declarations.some(declaration => declaration === undefined)
      ? undefined
      : {
          accepts: (value: T) => declarations.some(declaration => declaration!.accepts(value)),
          label: unionLabel(declarations.map(declaration => declaration!.label)),
        };
  if (!declared || !required) return declared ?? required;
  return {
    accepts: value => declared.accepts(value) && required.accepts(value),
    label: `${declared.label}, ${required.label}`,
  };
}

/** Size a package accepts: its resolved ref's stated axes, else its declarations and catalog entry. */
function packageSizeAcceptor(entry: ResolvedLegacyAssignment): Acceptor<SharedSize> | undefined {
  const { width, height } = entry.ref;
  // A package always accepts its own resolved ref, whatever its declarations add.
  if (width !== undefined || height !== undefined) {
    return {
      accepts: size =>
        (width === undefined || size.width === width) && (height === undefined || size.height === height),
      label: sizeLabel(width, height),
    };
  }
  const catalog = record(canonicalDeclarationFromBareId(entry.ref.id, { agentUrl: entry.ref.agent_url })?.params);
  return packageAcceptor(
    entry.declarationParams.map(params => sizeParamsAcceptor(record(params) ?? {})),
    catalog ? sizeParamsAcceptor(catalog) : undefined
  );
}

/** Duration a package accepts: its resolved ref's duration, else its declarations. */
function packageDurationAcceptor(entry: ResolvedLegacyAssignment): Acceptor<number> | undefined {
  const stated = entry.ref.duration_ms;
  if (stated !== undefined) return { accepts: value => value === stated, label: String(stated) };
  return packageAcceptor(entry.declarationParams.map(params => durationParamsAcceptor(record(params) ?? {})));
}

/** Name every package that restricts the constraint, grouped by what it accepts. */
function acceptorConflict<T>(
  constraint: 'size' | 'duration',
  resolved: readonly ResolvedLegacyAssignment[],
  acceptors: ReadonlyArray<Acceptor<T> | undefined>
): LegacyFormatRefConflict {
  const groups = new Map<string, Set<string>>();
  resolved.forEach((entry, index) => {
    const acceptor = acceptors[index];
    if (acceptor) addToGroup(groups, acceptor.label, entry.packageId);
  });
  return {
    constraint,
    values: [...groups].map(([value, packageIds]) => ({ value, package_ids: [...packageIds] })),
  };
}

/**
 * Legacy wire only. A legacy sync_creatives record carries one `format_id` for
 * a creative however many packages it is assigned to, so after each package
 * resolves independently the SDK must pick one ref they all accept. On the
 * canonical wire each package checks the creative against its own
 * `format_kind` + `params`, so there is no shared identity and this never
 * runs. (`unknown` wire mode sends the legacy projection, so it runs there too.)
 *
 * Reconcile by constraint satisfaction, not identity: every ref must name the
 * same format (agent_url + id). The shared ref takes width/height and
 * duration_ms from the resolved refs only, per axis; refs stating different
 * values conflict. Values that only declarations state count for conflict
 * detection but never flow into the shared ref, because the shared ref must
 * match what each package resolves to on its own: a package whose ref is
 * silent was resolved to a ref without that value, and the shared ref adds
 * only what another package's ref already states. Copying declaration values
 * into the ref would widen what the SDK sends beyond any per-package resolution.
 *
 * When some ref states a value, every package must accept it. A package
 * accepts its own ref's value; where its ref is silent, it accepts what any
 * of its declarations accepts (exact width/height, `sizes` entries, min/max
 * bounds, orientation, aspect ratio, exact duration, `duration_ms_range`),
 * intersected with the catalog entry for the id. A declaration with none of
 * these leaves the constraint open; one it does not understand accepts
 * nothing. So a package declaring 640x360 and 940x529, or `max_width: 640`,
 * refuses a 940x529 or 300x250 another package states, naming each package's
 * allowed values.
 *
 * When no ref states a value, the shared ref omits it, which is exactly what
 * each package resolved to alone, so declarations that disagree only among
 * themselves do not refuse. That keeps the result independent of unrelated
 * open packages and consistent with identical refs.
 */
function reconcileLegacyAssignmentRefs(
  resolved: readonly ResolvedLegacyAssignment[]
): { value: Record<string, unknown> } | { conflicts: LegacyFormatRefConflict[] } {
  const first = resolved[0]!;
  if (resolved.every(entry => candidateKey({ ref: entry.ref }) === candidateKey({ ref: first.ref }))) {
    return { value: first.value };
  }
  const identities = new Map<string, Set<string>>();
  for (const entry of resolved) addToGroup(identities, `${entry.ref.id} at ${entry.ref.agent_url}`, entry.packageId);
  const identityConflict = resolved.some(entry => !sameLegacyIdentity(entry.ref, first.ref))
    ? groupConflict('format_id', identities)
    : undefined;
  if (identityConflict) return { conflicts: [identityConflict] };

  const conflicts: LegacyFormatRefConflict[] = [];
  const widths = new Set(resolved.flatMap(entry => entry.ref.width ?? []));
  const heights = new Set(resolved.flatMap(entry => entry.ref.height ?? []));
  const size: SharedSize = { width: [...widths][0], height: [...heights][0] };
  if (widths.size > 0 || heights.size > 0) {
    const acceptors = resolved.map(packageSizeAcceptor);
    if (widths.size > 1 || heights.size > 1 || acceptors.some(acceptor => acceptor && !acceptor.accepts(size))) {
      conflicts.push(acceptorConflict('size', resolved, acceptors));
    }
  }
  const durations = new Set(resolved.flatMap(entry => entry.ref.duration_ms ?? []));
  const durationMs = [...durations][0];
  if (durationMs !== undefined) {
    const acceptors = resolved.map(packageDurationAcceptor);
    if (durations.size > 1 || acceptors.some(acceptor => acceptor && !acceptor.accepts(durationMs))) {
      conflicts.push(acceptorConflict('duration', resolved, acceptors));
    }
  }
  if (conflicts.length > 0) return { conflicts };

  const source =
    resolved.find(entry => entry.ref.width !== undefined || entry.ref.height !== undefined) ??
    resolved.find(entry => entry.ref.duration_ms !== undefined) ??
    first;
  const ref: V1FormatId = {
    agent_url: source.ref.agent_url,
    id: source.ref.id,
    ...(size.width !== undefined && { width: size.width }),
    ...(size.height !== undefined && { height: size.height }),
    ...(durationMs !== undefined && { duration_ms: durationMs }),
  };
  // Prefer a package that resolved to exactly this ref, so its projected record is used unchanged.
  const exact = resolved.find(entry => candidateKey({ ref: entry.ref }) === candidateKey({ ref }));
  if (exact) return { value: exact.value };
  const value = { ...source.value, format_id: ref };
  transferLegacyCreativeMetadata(source.value, value);
  return { value };
}

/** Resolve assignments independently, then search shared identities if their preferred refs conflict. */
function projectAssignedCreative(
  creative: Record<string, unknown>,
  packageIds: ReadonlySet<string>,
  selectors: readonly CreativeFormatSelectorContainer[],
  converter: LegacyFormatConverter | undefined,
  resolver: CanonicalFormatLegacyResolver | undefined,
  definitions: readonly V1FormatDefinition[] | undefined,
  options: Pick<SyncCreativeFormatProjection, 'playerSizedRefs'> | undefined,
  search?: {
    identity: V1FormatId;
    resolvers: Map<string, CanonicalFormatLegacyResolver | undefined>;
  }
): Record<string, unknown> {
  const sharedIdentity = search?.identity;
  const packageResolvers = search?.resolvers ?? new Map<string, CanonicalFormatLegacyResolver | undefined>();
  const packageRefs: NonNullable<CreativeFormatProjectionError['details']>['package_refs'][number][] = [];
  const resolved: ResolvedLegacyAssignment[] = [];
  let sharedCandidates: V1FormatId[] | undefined;
  const parameterKeys = new Set<string>();
  let compatibleParameters = true;
  const playerSized = creative.format_kind === 'video_vast' || creative.format_kind === 'audio_vast';
  const params = record(creative.format_parameters);
  const durationFacts = playerSized
    ? [
        ...['duration_ms', 'duration_ms_exact'].flatMap(key =>
          params && Object.hasOwn(params, key) ? [params[key]] : []
        ),
        ...creativeAssetRecords(creative)
          .filter(asset => asset.asset_type === 'vast' && Object.hasOwn(asset, 'duration_ms'))
          .map(asset => asset.duration_ms),
      ]
    : [];
  const durations = new Set(
    durationFacts.flatMap(value => (positiveConstraint(value) === undefined ? [] : [value as number]))
  );
  const invalidDuration = durationFacts.some(value => positiveConstraint(value) === undefined) || durations.size > 1;
  const duration = playerSized ? [...durations][0] : creativeFormatParameterConstraints(creative)?.durationMs;
  const selectionCreative =
    playerSized &&
    options?.playerSizedRefs === 'omit_unstated_size' &&
    !invalidDuration &&
    duration !== undefined &&
    creativeFormatParameterConstraints(creative)?.durationMs !== duration
      ? { ...creative, format_parameters: { ...params, duration_ms: duration } }
      : creative;
  if (selectionCreative !== creative) transferLegacyCreativeMetadata(creative, selectionCreative);
  const byPackage = new Map<string, CreativeFormatSelectorContainer[]>();
  for (const selector of selectors) {
    if (typeof selector.package_id !== 'string') continue;
    const group = byPackage.get(selector.package_id) ?? [];
    group.push(selector);
    byPackage.set(selector.package_id, group);
  }
  for (const packageId of packageIds) {
    const containers = byPackage.get(packageId) ?? [];
    const selector =
      containers.length === 1 ? containers[0]! : { package_id: packageId, selector_containers: containers };
    // Shared-identity retries must use the same snapshotted answers as the
    // independent resolutions, while keeping creative mappings package-scoped.
    if (!packageResolvers.has(packageId)) packageResolvers.set(packageId, memoizePackageResolver(resolver));
    const memoizedResolver = packageResolvers.get(packageId);
    let creativeResolverRef: V1FormatId | undefined;
    const packageResolver: CanonicalFormatLegacyResolver | undefined = memoizedResolver
      ? context => {
          const answer = memoizedResolver(context);
          if (context.source === 'creative') creativeResolverRef = refsFromValue(answer)[0];
          return answer;
        }
      : undefined;
    let knownCandidates: LegacyCandidate[] = [];
    try {
      const allCandidates = candidatesFromContainer(selector, packageResolver, 'sync_creatives');
      knownCandidates = assignedLegacyCandidates(creative, selector, allCandidates);
      const available = knownCandidates.filter(candidate => !candidate.canonicalOnly).map(candidate => candidate.ref);
      sharedCandidates = sharedCandidates
        ? sharedCandidates.filter(ref => available.some(candidate => sameLegacyIdentity(ref, candidate)))
        : available.filter(
            (ref, index) => available.findIndex(candidate => sameLegacyIdentity(ref, candidate)) === index
          );
      const missingSelectedMapping =
        allCandidates.length > 0 &&
        knownCandidates.length === 0 &&
        (optionReference(creative.format_option_ref) !== undefined || selectedOptionReferences(selector).length > 0);
      if (invalidDuration && options?.playerSizedRefs === 'omit_unstated_size')
        throw new CreativeFormatProjectionError(
          'sync_creatives',
          String(creative.creative_id),
          'the creative states invalid or conflicting durations'
        );
      if (
        containerOptsOutOfLegacy(selector, String(creative.format_kind), optionReference(creative.format_option_ref)) &&
        !knownCandidates.some(candidate => !candidate.canonicalOnly)
      ) {
        throw new CreativeFormatProjectionError(
          'sync_creatives',
          String(creative.creative_id),
          'the package forbids legacy creative formats'
        );
      }
      let value: Record<string, unknown>;
      if (sharedIdentity) {
        const canonical = canonicalizeCreative(selectionCreative, selector, 'sync_creatives', converter);
        transferLegacyCreativeMetadata(selectionCreative, canonical);
        const ref = selectLegacyRef(
          legacyRef(selectionCreative.format_id) ? selectionCreative : canonical,
          selector,
          packageResolver,
          'sync_creatives',
          knownCandidates.filter(
            candidate => !candidate.canonicalOnly && sameLegacyIdentity(candidate.ref, sharedIdentity)
          )
        );
        if (!ref)
          throw new CreativeFormatProjectionError(
            'sync_creatives',
            String(creative.creative_id),
            'the shared legacy format identity has no unambiguous compatible reference for this package'
          );
        value = projectCreative(canonical, ref, definitions, 'sync_creatives');
      } else {
        value = projectCreativeForDelivery(
          selectionCreative as unknown as CreativeAsset,
          selector,
          'legacy',
          'sync_creatives',
          converter,
          packageResolver,
          definitions
        ) as unknown as Record<string, unknown>;
      }
      if (selectionCreative !== creative) {
        const restored = { ...value };
        if (Object.hasOwn(creative, 'format_parameters')) restored.format_parameters = creative.format_parameters;
        else delete restored.format_parameters;
        transferLegacyCreativeMetadata(value, restored);
        value = restored;
      }
      const ref = legacyRef(value.format_id);
      if (!ref)
        throw new CreativeFormatProjectionError(
          'sync_creatives',
          String(creative.creative_id),
          'no legacy format reference'
        );
      if (
        missingSelectedMapping &&
        (!creativeResolverRef || candidateKey({ ref }) !== candidateKey({ ref: creativeResolverRef }))
      ) {
        throw new CreativeFormatProjectionError(
          'sync_creatives',
          String(creative.creative_id),
          'the selected package format options have no matching legacy reference'
        );
      }
      const matching = knownCandidates.filter(
        candidate => candidateKey({ ref: candidate.ref }) === candidateKey({ ref })
      );
      const allowed = matching.filter(candidate => !candidate.canonicalOnly);
      if (matching.length > 0 && allowed.length === 0)
        throw new CreativeFormatProjectionError(
          'sync_creatives',
          String(creative.creative_id),
          'the selected package format forbids legacy delivery'
        );
      // Only player-size differences may be discarded. Keep every remaining
      // declaration parameter, including duration constraints absent on refs.
      if (knownCandidates.length > 0 && allowed.length === 0)
        throw new CreativeFormatProjectionError(
          'sync_creatives',
          String(creative.creative_id),
          'the projected legacy reference does not match the selected package format options'
        );
      const declarationParams =
        allowed.length > 0
          ? allowed.map(candidate => candidate.selectorParams)
          : assignedDeclarationParameters(creative, selector);
      for (const paramsValue of declarationParams) {
        const nonSize = { ...record(paramsValue) };
        delete nonSize.width;
        delete nonSize.height;
        delete nonSize.sizes;
        const declaredDurations: number[] = [];
        for (const key of ['duration_ms', 'duration_ms_exact']) {
          if (!Object.hasOwn(nonSize, key)) continue;
          const declared = positiveConstraint(nonSize[key]);
          if (
            declared === undefined ||
            (ref.duration_ms !== undefined && declared !== ref.duration_ms) ||
            (duration !== undefined && declared !== duration)
          )
            compatibleParameters = false;
          if (declared !== undefined) declaredDurations.push(declared);
          delete nonSize[key];
        }
        if (new Set(declaredDurations).size > 1) compatibleParameters = false;
        const effectiveDuration = ref.duration_ms ?? declaredDurations[0];
        if (!matchesDurationRange(record(paramsValue), effectiveDuration ?? duration)) compatibleParameters = false;
        if (Object.hasOwn(record(paramsValue) ?? {}, 'duration_ms_exact')) delete nonSize.duration_ms_range;
        if (effectiveDuration !== undefined) nonSize.duration_ms = effectiveDuration;
        try {
          parameterKeys.add(canonicalizeJson(nonSize));
        } catch {
          compatibleParameters = false;
        }
      }
      resolved.push({ packageId, ref, value, declarationParams });
      packageRefs.push({ package_id: packageId, ref });
    } catch (error) {
      if (!(error instanceof CreativeFormatProjectionError)) throw error;
      // Retain actual seller refs even when a stated size prevents selection.
      const diagnosticDuration = invalidDuration
        ? undefined
        : (duration ?? primaryMediaConstraints(creative)?.durationMs);
      const durationCandidates = knownCandidates.filter(
        candidate =>
          diagnosticDuration === undefined ||
          legacyRefParameterConstraints(candidate.ref, candidate.selectorParams).durationMs === undefined ||
          legacyRefParameterConstraints(candidate.ref, candidate.selectorParams).durationMs === diagnosticDuration
      );
      const refs = dedupeLegacyRefs(
        (durationCandidates.length > 0 ? durationCandidates : knownCandidates).map(candidate => candidate.ref)
      );
      packageRefs.push({
        package_id: packageId,
        ...(refs.length === 1 ? { ref: refs[0]! } : { refs }),
        reason: error.message,
      });
    }
  }
  let conflicts: LegacyFormatRefConflict[] = [];
  let attemptedPlayerSizedOverride = false;
  if (resolved.length === packageIds.size) {
    const reconciled = reconcileLegacyAssignmentRefs(resolved);
    if ('value' in reconciled) return reconciled.value;
    conflicts = reconciled.conflicts;
    // Local specificity is a preference: another advertised identity may be
    // accepted by every package. Retry only their intersection, retaining all
    // option pins and per-package size/duration checks. A retry never recurses.
    if (!sharedIdentity && conflicts.some(conflict => conflict.constraint === 'format_id')) {
      const sharedValues: Record<string, unknown>[] = [];
      for (const identity of sharedCandidates ?? []) {
        try {
          sharedValues.push(
            projectAssignedCreative(creative, packageIds, selectors, converter, resolver, definitions, options, {
              identity,
              resolvers: packageResolvers,
            })
          );
        } catch (error) {
          if (!(error instanceof CreativeFormatProjectionError)) throw error;
        }
      }
      // Different viable owners or IDs remain ambiguous; package ordering
      // must not decide the creative's wire identity.
      if (sharedValues.length === 1) return sharedValues[0]!;
    }
    // Deprecated `playerSizedRefs` host override, kept with its beta.5 meaning
    // for the one case declarations cannot settle: packages that state
    // different player sizes. The host asserts the seller accepts a VAST ref
    // without width/height, so the shared ref omits the conflicting size.
    const refs = resolved.map(entry => entry.ref);
    const first = refs[0]!;
    const statesSize = (value: Record<string, unknown> | undefined): boolean =>
      value !== undefined &&
      [
        'width',
        'height',
        'sizes',
        'aspect_ratio',
        'orientation',
        'min_width',
        'max_width',
        'min_height',
        'max_height',
      ].some(key => Object.hasOwn(value, key));
    const originalRef = record(creative.format_id);
    const rangeMatches = matchesDurationRange(params, first.duration_ms, true);
    attemptedPlayerSizedOverride = options?.playerSizedRefs === 'omit_unstated_size' && playerSized;
    if (
      attemptedPlayerSizedOverride &&
      compatibleParameters &&
      parameterKeys.size === 1 &&
      rangeMatches &&
      !statesSize(params) &&
      !statesSize(originalRef) &&
      !creativeAssetRecords(creative).some(statesSize) &&
      (first.duration_ms === undefined || positiveConstraint(first.duration_ms) !== undefined) &&
      refs.every(
        ref =>
          sameLegacyIdentity(first, ref) &&
          ref.duration_ms === first.duration_ms &&
          (duration === undefined || ref.duration_ms === duration) &&
          !statesSize(record(canonicalDeclarationFromBareId(ref.id, { agentUrl: ref.agent_url })?.params)) &&
          ((ref.width === undefined && ref.height === undefined) ||
            (positiveConstraint(ref.width) !== undefined && positiveConstraint(ref.height) !== undefined))
      )
    ) {
      const shared = {
        agent_url: first.agent_url,
        id: first.id,
        ...(first.duration_ms !== undefined && { duration_ms: first.duration_ms }),
      };
      const value = { ...resolved[0]!.value, format_id: shared };
      transferLegacyCreativeMetadata(resolved[0]!.value, value);
      return value;
    }
  }
  const packages = packageRefs
    .map(
      entry =>
        `${JSON.stringify(entry.package_id)}: ${JSON.stringify(entry.ref ?? entry.refs ?? [])}${entry.reason ? ` (${entry.reason})` : ''}`
    )
    .join('; ');
  const conflictReason =
    conflicts.length > 0
      ? `; no single legacy format_id satisfies every package: ${conflicts.map(describeLegacyFormatRefConflict).join('; ')}`
      : '';
  const constraintReason =
    attemptedPlayerSizedOverride && (!compatibleParameters || parameterKeys.size > 1)
      ? '; package declarations disagree on non-size format parameters'
      : '';
  throw new CreativeFormatProjectionError(
    'sync_creatives',
    typeof creative.creative_id === 'string' ? creative.creative_id : '(unknown)',
    `assigned packages do not share a compatible legacy format reference (${packages})${conflictReason}${constraintReason}; inspect details.package_refs`,
    { package_refs: packageRefs, ...(conflicts.length > 0 && { conflicts }) }
  );
}

export interface CreativePackageFit {
  package_id: string;
  verdict: CreativeFitVerdict;
  option?: FormatOptionReference;
  reasons: readonly CreativeFitReason[];
}

export interface CreativePackageFitOptions extends Pick<SyncCreativeFormatProjection, 'playerSizedRefs'> {
  adcpVersion: string;
  /** Use the same negotiated mode as delivery, including canonical-capable 3.1 peers. */
  wireMode?: CreativeFormatWireMode;
  primaryAssetFacts?: CreativePrimaryAssetFacts;
  vastInlineCreatives?: readonly CreativeVastInlineFacts[];
  legacyFormatConverter?: LegacyFormatConverter;
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver;
  legacyFormatDefinitions?: readonly V1FormatDefinition[];
}

export interface CreativePackageFitResult {
  perPackage: readonly CreativePackageFit[];
  /** Representation only: insufficient_facts still requires seller validation. */
  wire?:
    | {
        mode: 'canonical';
        selector: { format_kind: CanonicalFormatKind; format_option_ref?: FormatOptionReference };
        creative: CanonicalSyncCreativeAsset;
      }
    | {
        mode: 'legacy';
        selector: { format_id: V1FormatId };
        creative: LegacyCreativeAsset;
      };
  refusal?: {
    code: 'package_does_not_fit' | 'wire_projection_failed' | 'package_context_missing';
    reasons: readonly CreativeFitReason[];
    conflicts?: CreativeFormatProjectionError['details'];
  };
}

type FitLayer = {
  verdict: CreativeFitVerdict;
  reasons: readonly CreativeFitReason[];
  selector: CreativeFormatSelectorContainer;
  option?: FormatOptionReference;
  requiresOption?: boolean;
  imageWitnesses?: readonly string[];
  placementSize?: boolean;
};

type FitResolverRoutes = WeakMap<object, Map<string, readonly V1FormatId[]>>;

function compatibleLegacyFitRoute(route: V1FormatId, ref: V1FormatId): boolean {
  return (
    sameLegacyIdentity(route, ref) &&
    (route.width === undefined || ref.width === undefined || route.width === ref.width) &&
    (route.height === undefined || ref.height === undefined || route.height === ref.height) &&
    (route.duration_ms === undefined || ref.duration_ms === undefined || route.duration_ms === ref.duration_ms)
  );
}

function legacyLinkContradictsDeclaration(ref: V1FormatId, declaration: Record<string, unknown>): boolean {
  const params = record(declaration.params) ?? {};
  const known = legacyRefParameterConstraints(ref);
  const size = sizeParamsAcceptor(params);
  const duration = durationParamsAcceptor(params);
  return (
    (size !== undefined && !size.accepts({ width: known.width, height: known.height })) ||
    (known.durationMs !== undefined && duration !== undefined && !duration.accepts(known.durationMs))
  );
}

/** Fresh native contracts/routes outrank cached selection sidecars. */
function fitLegacyDeclarations(
  container: CreativeFormatSelectorContainer,
  resolverRoutes: FitResolverRoutes
): Record<string, unknown>[] {
  const productId = typeof container.product_id === 'string' ? container.product_id : '<selector>';
  const sidecars = selectedFormatOptions(container);
  const options = container.format_options !== undefined ? container.format_options : sidecars;
  const resolved = options.map(value => {
    const declaration = record(value);
    if (!declaration) return value;
    const direct = legacyFormatRefsForDeclaration(declaration);
    let refs = direct.length > 0 ? direct : (resolverRoutes.get(declaration)?.get(productId) ?? []);
    const pin = optionReference(declaration);
    if (refs.length === 0 && pin)
      refs = sidecars.flatMap(value => {
        const option = optionReference(value);
        return option && sameOptionReference(pin, option) ? [...legacyFormatRefsForDeclaration(value)] : [];
      });
    if (refs.length === 0) return declaration;
    const resolved = { ...declaration, v1_format_ref: refs };
    transferLegacyCreativeMetadata(declaration, resolved);
    return resolved;
  });
  return (
    container.format_options !== undefined ? withDualEmissionLegacyRefs(resolved, container.format_ids) : resolved
  ).flatMap(value => (record(value) ? [record(value)!] : []));
}

function legacyWireFitsDeclarations(
  creative: Record<string, unknown>,
  container: CreativeFormatSelectorContainer,
  ref: V1FormatId,
  facts: NormalizedCreativeFitFacts,
  wireDensity: unknown,
  resolverRoutes: FitResolverRoutes,
  creativeRoutes: ReadonlyMap<string | undefined, readonly V1FormatId[]>,
  inheritedPackageId?: string,
  legacyFormatConverter?: LegacyFormatConverter
): boolean {
  const packageId = typeof container.package_id === 'string' ? container.package_id : inheritedPackageId;
  const declarations = fitLegacyDeclarations(container, resolverRoutes);
  if (declarations.length === 0 && packageId !== undefined) {
    const originals = [...(container.format_ids ?? []), ...(container.formats ?? [])];
    if (
      originals.length > 0 &&
      !originals.some(value => {
        const original = legacyRef(value);
        if (!original || !compatibleLegacyFitRoute(original, ref)) return false;
        const fit = evaluateLegacyFormatFit(facts, value, container, legacyFormatConverter).fit;
        return (
          fit.verdict !== 'does_not_fit' &&
          (facts.kind !== 'image' || !fit.pixel_ratios?.some(ratio => ratio !== wireDensity))
        );
      })
    )
      return false;
  }
  const pin = optionReference(creative.format_option_ref);
  if (declarations.length === 0 && container.params !== undefined && legacyLinkContradictsDeclaration(ref, container))
    return false;
  const selected = selectedOptionReferences({ ...container, selector_containers: undefined });
  const eligible = declarations.filter(declaration => {
    const option = optionReference(declaration);
    return (
      declaration.format_kind === creative.format_kind &&
      (!pin || (option && sameOptionReference(pin, option))) &&
      (selected.length === 0 || (option && selected.some(item => sameOptionReference(item, option))))
    );
  });
  if (
    declarations.length > 0 &&
    !eligible.some(declaration => {
      if (legacyLinkContradictsDeclaration(ref, declaration)) return false;
      const option = optionReference(declaration);
      const linked = legacyFormatRefsForDeclaration(declaration);
      const unlinkedContext = declarations.every(value => legacyFormatRefsForDeclaration(value).length === 0);
      const fallback = linked.length === 0 && (unlinkedContext || (pin && option && sameOptionReference(pin, option)));
      const authorized = [...linked, ...(fallback ? (creativeRoutes.get(packageId) ?? []) : [])];
      if (!authorized.some(route => compatibleLegacyFitRoute(route, ref))) return false;
      const original = linked.find(route => compatibleLegacyFitRoute(route, ref));
      const fit =
        packageId !== undefined && isSynthesizedFormatOption(declaration) && original
          ? evaluateLegacyFormatFit(facts, original, container, legacyFormatConverter, declaration).fit
          : evaluateDeclaredCreativeFit(facts, declaration);
      return (
        fit.verdict !== 'does_not_fit' &&
        (facts.kind !== 'image' || !fit.pixel_ratios?.some(ratio => ratio !== wireDensity))
      );
    })
  )
    return false;
  return (container.selector_containers ?? []).every(child =>
    legacyWireFitsDeclarations(
      creative,
      child,
      ref,
      facts,
      wireDensity,
      resolverRoutes,
      creativeRoutes,
      packageId,
      legacyFormatConverter
    )
  );
}

function rawLegacyRefs(
  container: CreativeFormatSelectorContainer,
  creative: Record<string, unknown>,
  resolverRoutes: FitResolverRoutes
): unknown[] {
  const pin = optionReference(creative.format_option_ref);
  const selected = selectedOptionReferences({ ...container, selector_containers: undefined });
  const declarations = fitLegacyDeclarations(container, resolverRoutes).filter(value => {
    const option = optionReference(value);
    return (
      (!pin || (option && sameOptionReference(pin, option))) &&
      (selected.length === 0 || (option && selected.some(item => sameOptionReference(item, option))))
    );
  });
  const linked = declarations.flatMap(option => [...legacyFormatRefsForDeclaration(option)]);
  return [
    ...(linked.length > 0 ? linked : [...(container.format_ids ?? []), ...(container.formats ?? [])]),
    ...(container.selector_containers ?? []).flatMap(child => rawLegacyRefs(child, creative, resolverRoutes)),
  ];
}

function evaluateLegacyFormatFit(
  facts: NormalizedCreativeFitFacts,
  value: unknown,
  container: CreativeFormatSelectorContainer,
  legacyFormatConverter?: LegacyFormatConverter,
  sourceDeclaration?: Record<string, unknown>
): { declaration: Record<string, unknown>; fit: DeclaredCreativeFit } {
  const raw = record(value);
  const ref = legacyRef(value);
  const projected = ref
    ? projectV1ProductToV2(
        {
          product_id: typeof container.product_id === 'string' ? container.product_id : '<selector>',
          name: 'Legacy creative fit',
          format_ids: [raw as unknown as V1FormatId],
        },
        { authoritativeOnly: true, legacyFormatConverter }
      ).v2.format_options[0]
    : undefined;
  if (sourceDeclaration) {
    const contract = (value: Record<string, unknown>): string => {
      const { v1_format_ref: _refs, format_option_id: _id, ...rest } = value;
      return canonicalizeJson(rest);
    };
    if (!projected || contract(sourceDeclaration) !== contract(projected as unknown as Record<string, unknown>))
      return { declaration: sourceDeclaration, fit: evaluateDeclaredCreativeFit(facts, sourceDeclaration) };
  }
  const params = { ...record(projected?.params) };
  const size = sizeParamsAcceptor(params);
  const duration = durationParamsAcceptor(params);
  const conflict =
    (positiveConstraint(raw?.width) !== undefined &&
      positiveConstraint(raw?.height) !== undefined &&
      size !== undefined &&
      !size.accepts({ width: raw!.width as number, height: raw!.height as number })) ||
    (positiveConstraint(raw?.duration_ms) !== undefined &&
      duration !== undefined &&
      !duration.accepts(raw!.duration_ms as number)) ||
    (raw?.pixel_ratio !== undefined &&
      Array.isArray(params.pixel_ratios) &&
      !params.pixel_ratios.includes(raw.pixel_ratio));
  // Explicit legacy constraints still disprove fit when kind/owner resolution
  // is unavailable. Only an authoritative mapping can establish positive fit.
  for (const key of ['width', 'height'])
    if (raw?.[key] !== undefined && params[key] === undefined) params[key] = raw[key];
  if (raw?.duration_ms !== undefined && params.duration_ms_exact === undefined)
    params.duration_ms_exact = raw.duration_ms;
  if (raw?.pixel_ratio !== undefined && !conflict) params.pixel_ratios = [raw.pixel_ratio];
  if (projected?.format_kind === 'display_tag' && params.supported_delivery_types === undefined)
    params.supported_delivery_types = ['tag_url'];
  const catalog = ref ? lookupV1Format(ref) : undefined;
  const catalogShape = catalog?.canonical && catalog.canonical.kind === projected?.format_kind;
  if (catalogShape && facts.primary_assets.length > 0) {
    // This is an evaluation view only: the legacy wire projector still owns
    // the original slot names. Never apply catalog aliases to converter data.
    if (catalog.canonical?.asset_source === 'buyer_uploaded' && params.asset_source === 'buyer_uploaded')
      delete params.asset_source;
    const primarySlots =
      catalog.canonical?.slots_override?.filter(
        slot => slot.required === true && facts.primary_assets.every(asset => asset.asset_type === slot.asset_type)
      ) ?? [];
    if (primarySlots.length === 1 && facts.primary_asset_group_id && Array.isArray(params.slots)) {
      params.slots = params.slots.map(value => {
        const slot = record(value);
        return slot?.asset_group_id === primarySlots[0]!.asset_group_id
          ? { ...slot, asset_group_id: facts.primary_asset_group_id }
          : value;
      });
    }
  }
  const declaration = { ...projected, format_kind: projected?.format_kind ?? facts.kind, params };
  const fit = evaluateDeclaredCreativeFit(
    facts,
    declaration,
    'format_ids',
    catalogShape ? 'legacy_catalog_shape' : 'legacy_shape'
  );
  const additional: CreativeFitReason[] = [];
  if (conflict) additional.push({ code: 'legacy_declaration_conflict', path: 'format_ids' });
  if (!projected) additional.push({ code: 'legacy_format_unresolved', path: 'format_ids' });
  if (
    !raw ||
    Object.keys(raw).some(key => !['agent_url', 'id', 'width', 'height', 'duration_ms', 'pixel_ratio'].includes(key))
  )
    additional.push({ code: 'unsupported_legacy_parameter', path: 'format_ids' });
  return {
    declaration,
    fit: {
      ...fit,
      verdict: conflict
        ? 'does_not_fit'
        : fit.verdict === 'fits' && additional.length > 0
          ? 'insufficient_facts'
          : fit.verdict,
      reasons: uniqueCreativeFitReasons([...fit.reasons, ...additional]),
    },
  };
}

function fitSelectorLayer(
  facts: NormalizedCreativeFitFacts,
  creative: Record<string, unknown>,
  container: CreativeFormatSelectorContainer,
  legacyFormatConverter?: LegacyFormatConverter,
  inheritedPackageScope = false
): FitLayer {
  const layers: FitLayer[] = [];
  const packageScoped = inheritedPackageScope || typeof container.package_id === 'string';
  const declared =
    container.format_options !== undefined ? container.format_options : [...selectedFormatOptions(container)];
  const legacy =
    packageScoped &&
    container.format_options === undefined &&
    declared.length === 0 &&
    typeof container.format_kind !== 'string'
      ? [...(container.format_ids ?? []), ...(container.formats ?? [])]
      : [];
  if (declared.length === 0 && container.params !== undefined && typeof container.format_kind !== 'string') {
    layers.push({
      verdict: 'insufficient_facts',
      reasons: [{ code: 'constraint_kind_missing', path: 'params' }],
      selector: container,
    });
  }
  if (declared.length > 0 || typeof container.format_kind === 'string' || legacy.length > 0) {
    const options = legacy.length > 0 ? legacy : declared.length > 0 ? declared : [container];
    const synthesized =
      packageScoped &&
      declared.length > 0 &&
      declared.every(value => {
        const declaration = record(value);
        return declaration && isSynthesizedFormatOption(declaration);
      });
    const pin = optionReference(creative.format_option_ref);
    const selected = selectedOptionReferences({ ...container, selector_containers: undefined });
    const eligible = options.flatMap(value => {
      const declaration = record(value);
      if (!declaration) return [];
      const ref = optionReference(declaration);
      if (declared.length > 0 && pin && (!ref || !sameOptionReference(pin, ref))) return [];
      if (
        declared.length > 0 &&
        selected.length > 0 &&
        (!ref || !selected.some(item => sameOptionReference(item, ref)))
      )
        return [];
      if (legacy.length > 0 || (synthesized && legacyFormatRefsForDeclaration(declaration).length > 0)) {
        const originals = legacy.length > 0 ? [value] : legacyFormatRefsForDeclaration(declaration);
        return originals.map(original => {
          const evaluated = evaluateLegacyFormatFit(
            facts,
            original,
            container,
            legacyFormatConverter,
            synthesized ? declaration : undefined
          );
          const bindingUnknown = legacy.length > 0 && (pin !== undefined || selected.length > 0);
          return {
            declaration: evaluated.declaration,
            ref,
            fit:
              bindingUnknown && evaluated.fit.verdict === 'fits'
                ? {
                    ...evaluated.fit,
                    verdict: 'insufficient_facts' as const,
                    reasons: [{ code: 'legacy_option_binding_unproven', path: 'format_option_ref' }],
                  }
                : evaluated.fit,
          };
        });
      }
      return [{ declaration, ref, fit: evaluateDeclaredCreativeFit(facts, declaration) }];
    });
    const fits = eligible.filter(item => item.fit.verdict === 'fits');
    const unknown = eligible.filter(item => item.fit.verdict === 'insufficient_facts');
    const candidates = fits.length > 0 ? fits : unknown;
    const verdict: CreativeFitVerdict =
      fits.length > 0 ? 'fits' : unknown.length > 0 ? 'insufficient_facts' : 'does_not_fit';
    const fittedRefs =
      fits.length > 0 && fits.every(item => item.ref !== undefined) ? fits.map(item => item.ref!) : undefined;
    if (fittedRefs && Array.isArray(container.format_option_refs))
      transferLegacyCreativeMetadata(container.format_option_refs, fittedRefs);
    layers.push({
      verdict,
      requiresOption: options.filter(value => record(value)?.format_kind === facts.kind).length > 1,
      reasons:
        verdict === 'fits'
          ? []
          : eligible.length > 0
            ? uniqueCreativeFitReasons(eligible.flatMap(item => item.fit.reasons))
            : [{ code: 'selected_option_not_declared', path: 'format_option_ref' }],
      selector: {
        ...container,
        ...(declared.length > 0 && !container.format_options && { format_options: declared }),
        ...(fittedRefs && { format_option_refs: fittedRefs }),
      },
      ...(candidates.length === 1 && candidates[0]!.ref && { option: candidates[0]!.ref }),
      ...(facts.kind === 'image' &&
        facts.primary_assets.length === 1 &&
        candidates.length > 0 &&
        candidates.every(item => item.fit.logical_size && item.fit.pixel_ratio !== undefined) && {
          imageWitnesses: candidates.map(item =>
            canonicalizeJson({ ...item.fit.logical_size, pixel_ratio: item.fit.pixel_ratio })
          ),
        }),
      placementSize: candidates.some(item =>
        Object.keys(record(item.declaration.params) ?? {}).some(key => SIZE_PARAM_KEYS.has(key))
      ),
    });
  }
  const nested = (container.selector_containers ?? []).map(child =>
    fitSelectorLayer(facts, creative, child, legacyFormatConverter, packageScoped)
  );
  layers.push(...nested);
  if (layers.length === 0)
    return {
      verdict: 'insufficient_facts',
      reasons: [{ code: 'technical_declaration_missing', path: 'format_options' }],
      selector: container,
    };
  let verdict: CreativeFitVerdict = layers.some(item => item.verdict === 'does_not_fit')
    ? 'does_not_fit'
    : layers.some(item => item.verdict === 'insufficient_facts')
      ? 'insufficient_facts'
      : 'fits';
  const direct = layers.length > nested.length ? layers[0]! : undefined;
  const refs = layers.flatMap(item => (item.option ? [item.option] : []));
  let imageWitnesses = layers[0]?.imageWitnesses;
  const jointReasons: CreativeFitReason[] = [];
  if (facts.kind === 'image' && layers.length > 1 && verdict === 'fits') {
    if (layers.some(item => item.imageWitnesses === undefined)) {
      verdict = 'insufficient_facts';
      jointReasons.push({ code: 'joint_image_witness_unproven', path: 'selector_containers' });
      imageWitnesses = undefined;
    } else {
      imageWitnesses = imageWitnesses!.filter(value => layers.every(item => item.imageWitnesses!.includes(value)));
      if (imageWitnesses.length === 0) {
        verdict = 'does_not_fit';
        jointReasons.push({ code: 'incompatible_image_interpretations', path: 'selector_containers' });
      }
    }
  }
  const placementSize = layers.some(item => item.placementSize);
  if (
    (facts.kind === 'video_vast' || facts.kind === 'audio_vast') &&
    layers.length > 1 &&
    placementSize &&
    verdict === 'fits' &&
    (positiveConstraint(facts.params.width) === undefined || positiveConstraint(facts.params.height) === undefined)
  ) {
    verdict = 'insufficient_facts';
    jointReasons.push({ code: 'joint_placement_witness_unproven', path: 'selector_containers' });
  }
  return {
    verdict,
    reasons: uniqueCreativeFitReasons([...jointReasons, ...layers.flatMap(item => item.reasons)]),
    selector: {
      ...(direct?.selector ?? container),
      ...(nested.length > 0 && { selector_containers: nested.map(item => item.selector) }),
    },
    requiresOption: layers.some(item => item.requiresOption),
    ...(imageWitnesses !== undefined && { imageWitnesses }),
    placementSize,
    ...(refs.length > 0 && refs.every(ref => sameOptionReference(ref, refs[0]!)) && { option: refs[0]! }),
  };
}

/**
 * Evaluate supplied facts locally; never fetch assets or infer transformations.
 * Package acceptance and a shared wire representation are separate decisions.
 */
export function fitCreativeToPackages(
  creative: CanonicalSyncCreativeAsset | CreativeAsset,
  packages: ReadonlyArray<CanonicalCreativeFormatSelectorContainer | CreativeFormatSelectorContainer>,
  options: CreativePackageFitOptions
): CreativePackageFitResult {
  const version = parseAdcpRelease(options.adcpVersion);
  if (!version || version.major < 3) throw new TypeError('adcpVersion must name an AdCP 3.x or later version');
  // AdCP 3.0 is legacy-only; 3.2 and every later release (4.x included) are
  // canonical-only; 3.1 carries both wires.
  const legacyOnly = version.major === 3 && version.minor === 0;
  const canonicalOnly = version.major > 3 || version.minor >= 2;
  if (
    options.wireMode !== undefined &&
    (!['canonical', 'legacy', 'unknown'].includes(options.wireMode) ||
      (legacyOnly && options.wireMode === 'canonical') ||
      (canonicalOnly && options.wireMode !== 'canonical'))
  ) {
    throw new TypeError('wireMode conflicts with the negotiated AdCP version');
  }
  if (!packages.some(container => typeof container.package_id === 'string'))
    return {
      perPackage: [],
      refusal: { code: 'package_context_missing', reasons: [{ code: 'package_context_missing', path: 'packages' }] },
    };
  return structuredCloneWithLegacyCreativeMetadata(
    decideCreativePackageFit(
      creative as unknown as Record<string, unknown>,
      packages as ReadonlyArray<CreativeFormatSelectorContainer>,
      options.wireMode ?? (canonicalOnly ? 'canonical' : 'legacy'),
      options,
      undefined,
      options
    ).result
  );
}

/**
 * Explicit assignments stay all-or-nothing (#3570), so a creative that fits
 * only some assigned packages is refused whole. Name both sides so the caller
 * can re-sync the fitting assignments without re-deriving the fit rule.
 * Which reading the spec intends is open: adcontextprotocol/adcp#8738.
 */
function withAssignedPackageFit(
  error: CreativeFormatProjectionError,
  perPackage: readonly CreativePackageFit[]
): CreativeFormatProjectionError {
  const failed = perPackage.filter(item => item.verdict === 'does_not_fit');
  if (failed.length === 0) return error;
  const nonFitting = failed.map(item => item.package_id);
  const fitting = perPackage.filter(item => item.verdict !== 'does_not_fit').map(item => item.package_id);
  const quote = (ids: readonly string[]) => ids.map(id => JSON.stringify(id)).join(', ');
  const fitReason =
    fitting.length > 0
      ? `the creative fits assigned packages ${quote(fitting)} but not ${quote(nonFitting)}`
      : `the creative fits none of the assigned packages ${quote(nonFitting)}`;
  // Errors raised before package resolution carry no refs; report the fit reasons instead of an empty list.
  const packageRefs =
    error.details?.package_refs ??
    failed.map(item => ({ package_id: item.package_id, reason: item.reasons.map(reason => reason.code).join(', ') }));
  return new CreativeFormatProjectionError(error.operation, error.creativeId, `${error.reason}; ${fitReason}`, {
    ...error.details,
    package_refs: packageRefs,
    fitting_package_ids: fitting,
    non_fitting_package_ids: nonFitting,
  });
}

function decideCreativePackageFit(
  creative: Record<string, unknown>,
  selectors: ReadonlyArray<CreativeFormatSelectorContainer>,
  wireMode: CreativeFormatWireMode,
  options: Omit<CreativePackageFitOptions, 'adcpVersion'>,
  packageIds?: Set<string>,
  projectionOptions?: Pick<SyncCreativeFormatProjection, 'playerSizedRefs'>,
  packageScope: 'assigned' | 'library' = 'assigned'
): { result: CreativePackageFitResult; error?: CreativeFormatProjectionError } {
  const result: CreativePackageFitResult = { perPackage: [] };
  let callbackFailed = false;
  let callbackError: unknown;
  const converterCache = new Map<string, ReturnType<LegacyFormatConverter>>();
  const resolverRoutes: FitResolverRoutes = new WeakMap();
  const creativeRoutes = new Map<string | undefined, V1FormatId[]>();
  const legacyFormatConverter: LegacyFormatConverter | undefined = options.legacyFormatConverter
    ? context => {
        const key = canonicalizeJson(context);
        if (converterCache.has(key)) return converterCache.get(key);
        let answer: ReturnType<LegacyFormatConverter>;
        try {
          answer = options.legacyFormatConverter!(context);
        } catch (error) {
          callbackFailed = true;
          callbackError = error;
          throw error;
        }
        try {
          answer = structuredClone(answer);
        } catch {
          /* invalid answers remain subject to the converter's validator */
        }
        converterCache.set(key, answer);
        return answer;
      }
    : undefined;
  const canonicalFormatLegacyResolver: CanonicalFormatLegacyResolver | undefined = options.canonicalFormatLegacyResolver
    ? context => {
        let answer: ReturnType<CanonicalFormatLegacyResolver>;
        try {
          answer = options.canonicalFormatLegacyResolver!(context);
        } catch (error) {
          callbackFailed = true;
          callbackError = error;
          throw error;
        }
        // Validate without invoking accessors, snapshotting only accepted data.
        // The real projection still handles invalid answers as its usual refusal.
        let refs: readonly V1FormatId[];
        try {
          refs = resolveCanonicalFormatLegacyRefs(() => answer, context) ?? [];
        } catch {
          return answer;
        }
        if (context.source === 'product') {
          const routes = resolverRoutes.get(context.declaration) ?? new Map<string, readonly V1FormatId[]>();
          if (refs.length > 0) routes.set(context.productId, refs);
          resolverRoutes.set(context.declaration, routes);
        } else if (context.source === 'creative') {
          const packageIds = (value: Record<string, unknown>): string[] => {
            if (typeof value.package_id === 'string') return [value.package_id];
            return Array.isArray(value.selector_containers)
              ? value.selector_containers.flatMap(child => {
                  const selector = record(child);
                  return selector ? packageIds(selector) : [];
                })
              : [];
          };
          const ids = packageIds(context.selector);
          for (const id of ids.length > 0 ? ids : [undefined])
            creativeRoutes.set(id, [...(creativeRoutes.get(id) ?? []), ...refs]);
        }
        return answer;
      }
    : undefined;
  try {
    let normalized: Record<string, unknown>;
    try {
      normalized = projectCreativeForDelivery(
        creative as unknown as CreativeAsset,
        creative.format_id !== undefined ? { selector_containers: selectors } : {},
        'canonical',
        'sync_creatives',
        legacyFormatConverter
      ) as unknown as Record<string, unknown>;
    } catch (error) {
      if (!(error instanceof CreativeFormatProjectionError) || !error.message.includes('ambiguous within')) throw error;
      normalized = {
        ...projectCreativeForDelivery(
          creative as unknown as CreativeAsset,
          {},
          'canonical',
          'sync_creatives',
          legacyFormatConverter
        ),
      };
      // Registry-generated option IDs do not pin a package's seller namespace.
      if (creative.format_option_ref === undefined) delete normalized.format_option_ref;
    }
    const facts = normalizeCreativeFitFacts(
      normalized,
      options.primaryAssetFacts,
      options.vastInlineCreatives,
      record(creative.format_id)
    );
    const groups = new Map<string, CreativeFormatSelectorContainer[]>();
    const unscoped = selectors.filter(selector => typeof selector.package_id !== 'string');
    for (const selector of selectors) {
      if (typeof selector.package_id !== 'string') continue;
      groups.set(selector.package_id, [...(groups.get(selector.package_id) ?? []), selector]);
    }
    const contexts: Array<{ id?: string; containers: CreativeFormatSelectorContainer[] }> =
      groups.size > 0
        ? [...groups].map(([id, containers]) => ({ id, containers: [...containers, ...unscoped] }))
        : [{ containers: [...unscoped] }];
    const evaluated = contexts.map(({ id, containers }) => ({
      id,
      fit: fitSelectorLayer(
        facts,
        normalized,
        containers.length === 1
          ? containers[0]!
          : { ...(id !== undefined && { package_id: id }), selector_containers: containers },
        legacyFormatConverter
      ),
    }));
    if (callbackFailed) throw callbackError;
    result.perPackage = evaluated.flatMap(({ id, fit }) =>
      id === undefined
        ? []
        : [{ package_id: id, verdict: fit.verdict, reasons: fit.reasons, ...(fit.option && { option: fit.option }) }]
    );
    // Library uploads are not assigned to these packages. Known mismatches do
    // not constrain their shared wire shape; unknown fits still need seller
    // validation. Retain every package for diagnostics if none is compatible.
    const compatible =
      packageScope === 'library' && groups.size > 0
        ? evaluated.filter(item => item.fit.verdict !== 'does_not_fit')
        : evaluated;
    const wirePackages = compatible.length > 0 ? compatible : evaluated;
    const failedPackages = result.perPackage.filter(item => item.verdict === 'does_not_fit');
    if (wirePackages.some(item => item.fit.verdict === 'does_not_fit'))
      result.refusal = {
        code: 'package_does_not_fit',
        reasons: uniqueCreativeFitReasons(
          wirePackages.filter(item => item.fit.verdict === 'does_not_fit').flatMap(item => item.fit.reasons)
        ),
      };
    // Keep legacy-only contexts and unknown declarations available to the
    // existing identity/owner-aware resolver, retaining complete routing metadata.
    const prepared = wirePackages.map(item => item.fit.selector);
    let wireCreative = creative;
    if (
      result.refusal === undefined &&
      wireMode === 'canonical' &&
      !optionReference(normalized.format_option_ref) &&
      wirePackages.some(item => item.fit.requiresOption)
    ) {
      const refs = wirePackages
        .filter(item => item.fit.requiresOption)
        .flatMap(item => (item.fit.option ? [item.fit.option] : []));
      const pin = refs[0];
      if (
        !pin ||
        refs.length !== wirePackages.filter(item => item.fit.requiresOption).length ||
        !refs.every(ref => sameOptionReference(ref, pin)) ||
        wirePackages.some(
          item =>
            fitSelectorLayer(facts, { ...normalized, format_option_ref: pin }, item.fit.selector, legacyFormatConverter)
              .verdict === 'does_not_fit'
        )
      ) {
        const error = new CreativeFormatProjectionError(
          'sync_creatives',
          String(creative.creative_id),
          'no single unambiguous format_option_ref satisfies every package'
        );
        result.refusal = {
          code: 'wire_projection_failed',
          reasons: [{ code: 'format_option_ref_ambiguous', path: 'wire.format_option_ref' }],
        };
        return { result, error };
      }
      wireCreative = { ...creative, format_option_ref: pin };
      transferLegacyCreativeMetadata(creative, wireCreative);
    }
    if (options.primaryAssetFacts && facts.primary_asset_group_id && facts.primary_assets.length === 1) {
      wireCreative = {
        ...wireCreative,
        assets: { ...record(creative.assets), [facts.primary_asset_group_id]: { ...facts.primary } },
      };
      transferLegacyCreativeMetadata(creative, wireCreative);
    }
    const ids =
      packageIds ??
      (groups.size > 0 ? new Set(wirePackages.flatMap(item => (item.id !== undefined ? [item.id] : []))) : undefined);
    const projected =
      wireMode !== 'canonical' && ids && ids.size > 1
        ? projectAssignedCreative(
            wireCreative,
            ids,
            prepared,
            legacyFormatConverter,
            canonicalFormatLegacyResolver,
            options.legacyFormatDefinitions,
            projectionOptions
          )
        : (projectCreativeForDelivery(
            wireCreative as unknown as CreativeAsset,
            { selector_containers: prepared },
            wireMode,
            'sync_creatives',
            legacyFormatConverter,
            canonicalFormatLegacyResolver,
            options.legacyFormatDefinitions
          ) as unknown as Record<string, unknown>);
    if (result.refusal) {
      const details = {
        package_refs: failedPackages.map(item => ({
          package_id: item.package_id,
          reason: item.reasons.map(reason => reason.code).join(', '),
        })),
      };
      if (packageScope === 'library')
        return {
          result,
          error: new CreativeFormatProjectionError(
            'sync_creatives',
            String(creative.creative_id),
            'creative does not fit any supplied package',
            details
          ),
        };
      const error = withAssignedPackageFit(
        new CreativeFormatProjectionError(
          'sync_creatives',
          String(creative.creative_id),
          'creative does not fit every package',
          details
        ),
        result.perPackage
      );
      // Fit callers get the same package split as sync callers.
      result.refusal = { ...result.refusal, conflicts: error.details };
      return { result, error };
    }
    const mode = wireMode === 'canonical' ? 'canonical' : 'legacy';
    if (mode === 'legacy') {
      const ref = legacyRef(projected.format_id)!;
      const unsupported = [
        creative.format_id,
        ...prepared.flatMap(container => rawLegacyRefs(container, normalized, resolverRoutes)),
      ].some(value => {
        const raw = record(value);
        const candidate = legacyRef(value);
        if (!raw || !candidate || !sameLegacyIdentity(candidate, ref)) return false;
        if (
          ['width', 'height', 'duration_ms'].some(
            key =>
              raw[key] !== undefined &&
              record(projected.format_id)?.[key] !== undefined &&
              raw[key] !== record(projected.format_id)?.[key]
          )
        )
          return false;
        return (
          Object.keys(raw).some(
            key => !['agent_url', 'id', 'width', 'height', 'duration_ms', 'pixel_ratio'].includes(key)
          ) ||
          (raw.pixel_ratio !== undefined &&
            raw.pixel_ratio !== 1 &&
            raw.pixel_ratio !== record(projected.format_id)?.pixel_ratio)
        );
      });
      const wireDensity = record(projected.format_id)?.pixel_ratio ?? 1;
      const densityConflict =
        facts.kind === 'image' && facts.primary.pixel_ratio !== undefined && facts.primary.pixel_ratio !== wireDensity;
      if (
        unsupported ||
        densityConflict ||
        prepared.some(
          container =>
            !legacyWireFitsDeclarations(
              normalized,
              container,
              ref,
              facts,
              wireDensity,
              resolverRoutes,
              creativeRoutes,
              undefined,
              legacyFormatConverter
            )
        )
      ) {
        const error = new CreativeFormatProjectionError(
          'sync_creatives',
          String(creative.creative_id),
          'legacy format reference cannot preserve the declared creative constraints'
        );
        result.refusal = {
          code: 'wire_projection_failed',
          reasons: [
            {
              code: unsupported ? 'unsupported_legacy_parameter' : 'legacy_declaration_conflict',
              path: 'wire.format_id',
            },
          ],
        };
        return { result, error };
      }
    }
    if (callbackFailed) throw callbackError;
    result.wire =
      mode === 'legacy'
        ? {
            mode,
            selector: { format_id: projected.format_id as V1FormatId },
            creative: projected as LegacyCreativeAsset,
          }
        : {
            mode,
            selector: {
              format_kind: projected.format_kind as CanonicalFormatKind,
              ...(projected.format_option_ref !== undefined && {
                format_option_ref: projected.format_option_ref as FormatOptionReference,
              }),
            },
            creative: projected as CanonicalSyncCreativeAsset,
          };
    return { result };
  } catch (caught) {
    if (callbackFailed) throw callbackError;
    if (!(caught instanceof CreativeFormatProjectionError)) throw caught;
    // Library uploads exclude non-fitting packages, so their wire errors never involve them.
    const error = packageScope === 'library' ? caught : withAssignedPackageFit(caught, result.perPackage);
    result.refusal = {
      code: result.refusal?.code ?? 'wire_projection_failed',
      reasons: result.refusal?.reasons ?? [{ code: 'wire_projection_failed', path: 'wire' }],
      ...(error.details && { conflicts: error.details }),
    };
    return { result, error };
  }
}

/** @internal Assignment targets that traffic a creative, excluding removals. */
export function syncCreativeAssignmentTargets(request: unknown): Array<{ creative_id: string; package_id: string }> {
  const value = record(request);
  const assignments = Array.isArray(value?.assignments) ? value.assignments : [];
  const operations = Array.isArray(value?.assignment_operations)
    ? value.assignment_operations.filter(operation => {
        const kind = record(operation)?.operation;
        return kind === 'assign' || kind === 'replace' || kind === 'merge';
      })
    : [];
  return [...assignments, ...operations].flatMap(assignmentValue => {
    const assignment = record(assignmentValue);
    return typeof assignment?.creative_id === 'string' && typeof assignment.package_id === 'string'
      ? [{ creative_id: assignment.creative_id, package_id: assignment.package_id }]
      : [];
  });
}

export function projectSyncCreativesForDelivery<T>(
  request: T,
  selectorContainers: ReadonlyArray<CreativeFormatSelectorContainer>,
  wireMode: 'canonical',
  legacyFormatConverter?: LegacyFormatConverter,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  legacyFormatDefinitions?: readonly V1FormatDefinition[],
  options?: Pick<SyncCreativeFormatProjection, 'playerSizedRefs' | 'creativeFacts'>
): ProjectedSyncCreativeRequest<T, 'canonical'>;
export function projectSyncCreativesForDelivery<T>(
  request: T,
  selectorContainers: ReadonlyArray<CreativeFormatSelectorContainer>,
  wireMode: 'legacy' | 'unknown',
  legacyFormatConverter?: LegacyFormatConverter,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  legacyFormatDefinitions?: readonly V1FormatDefinition[],
  options?: Pick<SyncCreativeFormatProjection, 'playerSizedRefs' | 'creativeFacts'>
): ProjectedSyncCreativeRequest<T, 'legacy'>;
export function projectSyncCreativesForDelivery<T>(
  request: T,
  selectorContainers: ReadonlyArray<CreativeFormatSelectorContainer>,
  wireMode: CreativeFormatWireMode,
  legacyFormatConverter?: LegacyFormatConverter,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  legacyFormatDefinitions?: readonly V1FormatDefinition[],
  options?: Pick<SyncCreativeFormatProjection, 'playerSizedRefs' | 'creativeFacts'>
): ProjectedSyncCreativeRequest<T, 'canonical'> | ProjectedSyncCreativeRequest<T, 'legacy'>;
export function projectSyncCreativesForDelivery<T>(
  request: T,
  selectorContainers: ReadonlyArray<CreativeFormatSelectorContainer>,
  wireMode: CreativeFormatWireMode = 'canonical',
  legacyFormatConverter?: LegacyFormatConverter,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  legacyFormatDefinitions?: readonly V1FormatDefinition[],
  options?: Pick<SyncCreativeFormatProjection, 'playerSizedRefs' | 'creativeFacts'>
): ProjectedSyncCreativeRequest<T, 'canonical'> | ProjectedSyncCreativeRequest<T, 'legacy'> {
  if (options?.playerSizedRefs !== undefined) {
    warnOnce(
      'creativeFormatProjection.playerSizedRefs',
      'creativeFormatProjection.playerSizedRefs is deprecated and will be removed in 18.0.0. Legacy sync_creatives ' +
        'projection now reconciles package refs by constraint satisfaction, so it is only consulted when packages ' +
        'state different VAST player sizes. Whether a stated size is a requirement or a player hint belongs in the ' +
        "seller's format declaration (https://github.com/adcontextprotocol/adcp/issues/8583)."
    );
  }
  const requestRecord = record(request);
  if (!requestRecord || !Array.isArray(requestRecord.creatives)) {
    return request as ProjectedSyncCreativeRequest<T, 'canonical'>;
  }
  const assignments = syncCreativeAssignmentTargets(requestRecord);
  let changed = false;
  const creatives = requestRecord.creatives.map(creativeValue => {
    const creative = record(creativeValue);
    if (!creative) return creativeValue;
    const assignedPackageIds = new Set(
      assignments.flatMap(assignmentValue => {
        const assignment = record(assignmentValue);
        if (!assignment || assignment.creative_id !== creative.creative_id) return [];
        return typeof assignment.package_id === 'string' ? [assignment.package_id] : [];
      })
    );
    const relevant =
      assignedPackageIds.size === 0
        ? selectorContainers
        : selectorContainers.filter(
            container => typeof container.package_id !== 'string' || assignedPackageIds.has(container.package_id)
          );
    const decision = decideCreativePackageFit(
      creative,
      relevant,
      wireMode,
      {
        legacyFormatConverter,
        canonicalFormatLegacyResolver,
        legacyFormatDefinitions,
        ...options?.creativeFacts?.[String(creative.creative_id)],
      },
      assignedPackageIds.size > 0 ? assignedPackageIds : undefined,
      options,
      assignedPackageIds.size > 0 ? 'assigned' : 'library'
    );
    if (decision.error) throw decision.error;
    const projected = decision.result.wire!.creative;
    if (projected !== creativeValue) changed = true;
    return projected;
  });
  return (changed ? { ...requestRecord, creatives } : request) as
    | ProjectedSyncCreativeRequest<T, 'canonical'>
    | ProjectedSyncCreativeRequest<T, 'legacy'>;
}

export type { UndeclaredFormatOptionSelector } from './legacy-routes';

/**
 * Looks up a format option the SDK derived from a seller's legacy `format_ids`.
 * Returns undefined for options the seller declared in its own `format_options[]`.
 */
export type UndeclaredFormatOptionLookup = (
  ref: FormatOptionReference,
  productId: string | undefined
) => UndeclaredFormatOptionSelector | undefined;

function stripUndeclaredCreativeOptionRef(
  creativeValue: unknown,
  productId: string | undefined,
  operation: string,
  lookup: UndeclaredFormatOptionLookup
): unknown {
  const creative = record(creativeValue);
  const ref = creative ? optionReference(creative.format_option_ref) : undefined;
  if (!creative || !ref) return creativeValue;
  const selector = lookup(ref, productId);
  if (!selector) return creativeValue;
  if (selector.unrepresentable || creative.format_kind === 'custom') {
    throw new CreativeFormatProjectionError(
      operation,
      typeof creative.creative_id === 'string' ? creative.creative_id : '(unknown)',
      'the seller did not declare this format option and its schema identity cannot be expressed without a seller-declared format_option_ref'
    );
  }
  const next: Record<string, unknown> = { ...creative };
  delete next.format_option_ref;
  return next;
}

function directSelectorForUndeclaredOptions(
  pkg: Record<string, unknown>,
  operation: string,
  lookup: UndeclaredFormatOptionLookup
): Record<string, unknown> {
  const refs = Array.isArray(pkg.format_option_refs)
    ? pkg.format_option_refs.flatMap(value => {
        const ref = optionReference(value);
        return ref ? [ref] : [];
      })
    : [];
  const productId = typeof pkg.product_id === 'string' ? pkg.product_id : undefined;
  const selectors = refs.map(ref => lookup(ref, productId));
  if (!selectors.some(selector => selector !== undefined)) return pkg;
  if (
    refs.length !== (pkg.format_option_refs as unknown[]).length ||
    selectors.some(selector => selector?.unrepresentable)
  ) {
    throw new CreativeFormatProjectionError(
      operation,
      '(package selector)',
      'the selected undeclared format options cannot be expressed as a direct selector; custom formats require a seller-declared format option'
    );
  }
  const distinct = [
    ...new Map(
      selectors.map(selector => [
        selector ? canonicalizeJson({ format_kind: selector.format_kind, params: selector.params ?? null }) : '',
        selector,
      ])
    ).values(),
  ];
  const selector = distinct.length === 1 ? distinct[0] : undefined;
  if (!selector || pkg.format_kind !== undefined || pkg.params !== undefined) {
    throw new CreativeFormatProjectionError(
      operation,
      '(package selector)',
      'the seller did not declare the selected format options in its product format_options; select options that one format_kind + params selector can express'
    );
  }
  const next: Record<string, unknown> = { ...pkg, format_kind: selector.format_kind };
  delete next.format_option_refs;
  if (selector.params !== undefined) next.params = structuredClone(selector.params);
  return next;
}

/**
 * Canonical-wire counterpart to legacy downgrade for format options the seller
 * never declared. AdCP 3.x products may carry only legacy `format_ids`; the SDK
 * upgrades them for the buyer and mints the option ids itself. A seller only
 * resolves `format_option_refs` against its own `format_options[]`, so a
 * package selecting such options is sent as the equivalent `format_kind` +
 * `params` selector, and creative pins to them are dropped. A selection that
 * one direct selector cannot express fails closed before dispatch.
 */
export function projectUndeclaredFormatOptionSelectors<T>(
  request: T,
  operation: 'create_media_buy' | 'update_media_buy' | 'sync_creatives',
  lookup: UndeclaredFormatOptionLookup
): T {
  const requestRecord = record(request);
  if (!requestRecord) return request;
  let changed = false;
  const next: Record<string, unknown> = { ...requestRecord };
  for (const key of ['packages', 'new_packages'] as const) {
    const packages = requestRecord[key];
    if (!Array.isArray(packages)) continue;
    next[key] = packages.map(packageValue => {
      const pkg = record(packageValue);
      if (!pkg) return packageValue;
      const productId = typeof pkg.product_id === 'string' ? pkg.product_id : undefined;
      let projected = directSelectorForUndeclaredOptions(pkg, operation, lookup);
      if (Array.isArray(pkg.creatives)) {
        const creatives = pkg.creatives.map(creative =>
          stripUndeclaredCreativeOptionRef(creative, productId, operation, lookup)
        );
        if (creatives.some((creative, index) => creative !== (pkg.creatives as unknown[])[index])) {
          projected = { ...projected, creatives };
        }
      }
      if (projected !== pkg) changed = true;
      return projected;
    });
  }
  if (Array.isArray(requestRecord.creatives)) {
    const creatives = requestRecord.creatives.map(creative =>
      stripUndeclaredCreativeOptionRef(creative, undefined, operation, lookup)
    );
    if (creatives.some((creative, index) => creative !== (requestRecord.creatives as unknown[])[index])) {
      next.creatives = creatives;
      changed = true;
    }
  }
  return (changed ? next : request) as T;
}

type CreativeProtocolRelease = { major: number; minor: number; label: string };

function release(value: unknown): CreativeProtocolRelease | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^v?(\d+)\.(\d+)(?:\.|-|$)/.exec(value.trim());
  return match ? { major: Number(match[1]), minor: Number(match[2]), label: value } : undefined;
}

function mutuallyServedRelease(
  caps: Record<string, unknown> | undefined,
  raw: Record<string, unknown> | undefined,
  requestedVersion: string | undefined
): CreativeProtocolRelease | undefined {
  const requested = release(requestedVersion);
  if (!requested) return undefined;
  const normalizedSupported = Array.isArray(caps?.supportedVersions) ? caps.supportedVersions : [];
  const directSupported = record(caps?.adcp)?.supported_versions;
  const rawSupported = record(raw?.adcp)?.supported_versions;
  const advertisedValues = [
    ...normalizedSupported,
    ...(Array.isArray(directSupported) ? directSupported : []),
    ...(Array.isArray(rawSupported) ? rawSupported : []),
  ];
  const advertised = advertisedValues.flatMap(value => {
    const parsed = release(value);
    return parsed ? [parsed] : [];
  });
  if (advertisedValues.length > 0 && advertised.length === 0) {
    throw new CreativeFormatCapabilityError(
      'Seller advertised supported AdCP versions, but none were valid release identifiers'
    );
  }
  if (advertised.length === 0) {
    // A buyer pin is an upper bound, not evidence that the seller serves the
    // same release. Legacy 3.0 sellers commonly omit supported_versions; that
    // omission must not turn a 3.2 buyer pin into a false canonical guarantee.
    return requested.major < 3 || (requested.major === 3 && requested.minor === 0) ? requested : undefined;
  }
  // An older major is served too: a 4.x buyer reaches a 3.x seller through the
  // cross-major translation chain, so its highest line on or below the pin wins.
  const mutuallyServed = advertised
    .filter(
      candidate =>
        candidate.major < requested.major || (candidate.major === requested.major && candidate.minor <= requested.minor)
    )
    .sort((left, right) => right.major - left.major || right.minor - left.minor)[0];
  if (!mutuallyServed) {
    const supported = [...new Set(advertised.map(candidate => candidate.label))].join(', ');
    throw new CreativeFormatCapabilityError(
      `No mutually supported AdCP release: client requested ${requestedVersion}, seller advertised ${supported}`
    );
  }
  return mutuallyServed;
}

export function resolveCreativeFormatWireMode(
  capabilities: unknown,
  negotiatedVersion?: string
): CreativeFormatWireMode {
  const caps = record(capabilities);
  const raw = record(caps?._raw);
  const features = record(caps?.features);
  const mediaBuyFeatures = record(record(caps?.media_buy)?.features);
  const rawMediaBuyFeatures = record(record(raw?.media_buy)?.features);
  const declarations = [
    features?.canonicalCreatives,
    mediaBuyFeatures?.canonical_creatives,
    rawMediaBuyFeatures?.canonical_creatives,
  ].filter((value): value is boolean => typeof value === 'boolean');
  if (declarations.includes(true) && declarations.includes(false)) {
    throw new CreativeFormatCapabilityError(
      'Seller capability response contains conflicting canonical_creatives declarations'
    );
  }
  const explicitCanonical = declarations[0];
  // `supported_versions` is the seller's wire-release contract. A newer
  // buyer can be downshifted within the same major, so a 3.2 client talking
  // to a 3.1-only seller must apply the 3.1 feature semantics rather than
  // assuming the 3.2 canonical guarantee. `build_version` is intentionally
  // absent here: the capability schema marks it advisory-only.
  const negotiated = mutuallyServedRelease(caps, raw, negotiatedVersion);
  if (caps?.version === 'v2') return 'legacy';
  if (negotiated && (negotiated.major > 3 || (negotiated.major === 3 && negotiated.minor >= 2))) {
    if (explicitCanonical === false) {
      throw new CreativeFormatCapabilityError(
        `AdCP ${negotiated.label} guarantees canonical creatives, but the seller advertised canonical_creatives: false`
      );
    }
    return 'canonical';
  }
  if (negotiated && (negotiated.major < 3 || (negotiated.major === 3 && negotiated.minor === 0))) {
    return 'legacy';
  }
  if (!caps) return 'unknown';
  if (explicitCanonical === true) return 'canonical';
  if (explicitCanonical === false) return 'legacy';
  return 'unknown';
}

/** @internal Product acceptance can refine an unknown wire decision only for a proven 3.1 peer. */
export function canUseProductOptionsForCreativeWire(capabilities: unknown, requestedVersion: string): boolean {
  const caps = record(capabilities);
  const negotiated = mutuallyServedRelease(caps, record(caps?._raw), requestedVersion);
  return negotiated?.major === 3 && negotiated.minor === 1;
}

/**
 * Whether the seller's advertised `supported_versions` prove a mutually served
 * release whose package request defines `format_option_refs` (AdCP 3.1 and
 * later). AdCP 3.0 does not define the field, and a release that cannot be
 * proven is treated as 3.0, so a selection is never silently dropped. Throws
 * `CreativeFormatCapabilityError` for the same release contradictions as
 * {@link resolveCreativeFormatWireMode}.
 */
export function releaseCarriesPackageFormatOptionRefs(capabilities: unknown, requestedVersion: string): boolean {
  const caps = record(capabilities);
  const negotiated = mutuallyServedRelease(caps, record(caps?._raw), requestedVersion);
  return negotiated !== undefined && (negotiated.major > 3 || (negotiated.major === 3 && negotiated.minor >= 1));
}
