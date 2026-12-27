/**
 * What AdCP 3.x writes differently from AdCP 4.0.
 *
 * The generated types follow the pinned release. A client or server on
 * `adcpVersion: '3.3'` works with AdCP 3.3 data, and so does code that reads an
 * AdCP 3 peer's payload before the SDK converts it. This module has a type for
 * each field that differs, and {@link Adcp3}, which rewrites a whole generated
 * type to its 3.3 form: `Adcp3<ListCreativesResponse>`.
 *
 * Each field type `Adcp3X` has a Zod schema `Adcp3XSchema` in
 * `adcp-3x-schemas.ts`. `test/lib/adcp-3x-fields.test.js` compares the 3.3 and
 * 4.0 schemas and fails when a difference has no entry here.
 *
 * - A field 4.0 removed is an object type, to intersect with a generated type:
 *   `LegacyProduct & Adcp3FormatIds`.
 * - A value or form 4.0 removed is the field's whole 3.3 type, because an
 *   intersection can't widen the 4.0 one.
 */

import type {
  AssetVariant,
  BinaryVerdict,
  CreativeSortField,
  DeliveryMetricAggregate,
  DownstreamConnectionRequirement,
  FormatReferenceStructuredObject,
  LocalizedCreativeAsset,
  MediaBuyStatus,
  MediaBuyValidAction,
  ProductFormatDeclaration,
  RateLimitedDetails,
  ReachAggregation,
  ReachUnit,
  RequestProposalsResponse,
  VendorPricingOption,
} from './core.generated';
import type { ListCreativesRequest } from './tools.generated';

// ---------------------------------------------------------------- fields 4.0 removed or renamed

/**
 * `get_adcp_capabilities` `adcp.major_versions`: required in AdCP 3, replaced by
 * `supported_versions` in 4.0. Optional here for code that reads an answer of
 * either; the schema and {@link Adcp3} require it.
 */
export interface Adcp3MajorVersions {
  major_versions?: number[];
}

/** `valid_actions` on a media buy: AdCP 3 only; `available_actions` carries the same information since 3.1. */
export interface Adcp3ValidActions {
  valid_actions?: MediaBuyValidAction[];
}

/** Named-format identifiers on products, packages and filters: AdCP 3 only; 4.0 selects formats by `format_options`. */
export interface Adcp3FormatIds {
  format_ids?: FormatReferenceStructuredObject[];
}

/** `format_ids` of a `format_restriction` acceptance requirement: plain strings, AdCP 3 only. */
export interface Adcp3RestrictedFormatIds {
  format_ids?: string[];
}

/** `get_signals` top-level page size: AdCP 3 only; 4.0 keeps `pagination.max_results`. */
export interface Adcp3MaxResults {
  max_results?: number;
}

/** `list_creatives` creative timestamps. 4.0 names them `created_at` and `updated_at`. */
export interface Adcp3CreativeDates {
  created_date: string;
  updated_date: string;
}

/** `list_creatives` `assignments.assigned_packages[]` timestamp. 4.0 names it `assigned_at`. */
export interface Adcp3AssignedDate {
  assigned_date: string;
}

/** When a change of a media buy or of rights takes effect. 4.0 names it `effective_at`. */
export interface Adcp3ImplementationDate {
  implementation_date?: string | null;
}

/** An out-of-home posting's calendar date. 4.0 names it `occurred_date`. */
export interface Adcp3PostingDate {
  occurred_at: string;
}

/** `get_creative_delivery` `pagination.total`. 4.0 keeps `total_count`. */
export interface Adcp3PaginationTotal {
  total?: number;
}

/** `create_media_buy` `plan_id`. 4.0 names the plan only in `governance_context`. */
export interface Adcp3PlanId {
  plan_id?: string;
}

/** `terms_ref` on a media-buy action. 4.0 keeps `change_term_id`. */
export interface Adcp3TermsRef {
  terms_ref?: string;
}

/** Fields of a `list_creative_formats` format that 4.0 moved to `list_transformers` or to a product's format option. */
export interface Adcp3FormatFields {
  canonical_parameters?: Adcp3<ProductFormatDeclaration>;
  input_format_ids?: FormatReferenceStructuredObject[];
  output_format_ids?: FormatReferenceStructuredObject[];
  pricing_options?: VendorPricingOption[];
}

/** `list_creative_formats` request flag for {@link Adcp3FormatFields} `pricing_options`. */
export interface Adcp3IncludePricing {
  include_pricing?: boolean;
}

/** `credentials` of an artifact's `service_account` access. 4.0 authorizes the workload out of band. */
export interface Adcp3ServiceAccountCredentials {
  credentials?: Record<string, unknown>;
}

/** `tmpx` on an Identity Match answer. 4.0 names the provider of each token in `tmpx_providers`. */
export interface Adcp3Tmpx {
  tmpx?: string;
}

/** `signature` in the property-list webhook body. 4.0 signs with the RFC 9421 headers. */
export interface Adcp3WebhookSignature {
  signature: string;
}

/** `VERSION_UNSUPPORTED` `details.supported_majors`. 4.0 keeps `supported_versions`. */
export interface Adcp3SupportedMajors {
  supported_majors?: number[];
}

/**
 * A `sync_plans` answer's plan. 3.x requires `version` on every plan and has no
 * `errors`; in 4.0 a plan with `status: 'error'` needs `errors`, not `version`.
 */
export interface Adcp3SyncedPlan {
  version: number;
}

/** `get_media_buy_delivery` cross-buy totals: AdCP 3 only. */
export type Adcp3AggregatedTotals = {
  impressions: number;
  spend: number;
  media_buy_count: number;
  clicks?: number;
  completed_views?: number;
  views?: number;
  conversions?: number;
  conversion_value?: number;
  commissionable_value?: number;
  roas?: number;
  new_to_brand_rate?: number;
  cost_per_acquisition?: number;
  completion_rate?: number | null;
  reach?: number;
  reach_aggregation?: ReachAggregation;
  reach_unit?: ReachUnit;
  frequency?: number;
  metric_aggregates?: DeliveryMetricAggregate[];
};

/**
 * Response-wide fields of `get_media_buy_delivery`: AdCP 3 only. AdCP 3.0 and
 * 3.1 require `currency`, so a server that answers those callers still returns it.
 */
export interface Adcp3DeliveryTotals {
  currency?: string;
  aggregated_totals?: Adcp3AggregatedTotals;
}

// ---------------------------------------------------------------- values and forms 4.0 removed

/** Creative assets by slot. 3.x also takes a slot's one asset without the list. */
export type Adcp3CreativeAssets = Record<string, AssetVariant | AssetVariant[]>;

/** The same for the assets of a localization. */
export type Adcp3LocalizedAssets = Record<string, LocalizedCreativeAsset | LocalizedCreativeAsset[]>;

/** `demographics` in a product's overlay support and in overlay requirements. `true` is `{ age: true }` in 4.0. */
export type Adcp3OverlayDemographics = true | { age?: true; gender?: true };

/** `status_filter` of `get_media_buys` and `get_media_buy_delivery`. 4.0 takes only a list. */
export type Adcp3StatusFilter = MediaBuyStatus | MediaBuyStatus[];

/** The value of an audience characteristic. 4.0 takes only a list. */
export type Adcp3AudienceValue = string | number | boolean | (string | number | boolean)[];

/** `get_brand_identity` `colors`. 4.0 gives each role a list. */
export type Adcp3BrandColors = Partial<
  Record<'primary' | 'secondary' | 'accent' | 'background' | 'text', string | string[]>
>;

/** A content verdict. 3.3 has both `pass` and `passed`, which 4.0 keeps; older releases have only `pass`. */
export type Adcp3BinaryVerdict = BinaryVerdict | 'pass';

/** `connection_type`. 4.0 names `publisher_identity` `advertiser_identity`. */
export type Adcp3ConnectionType =
  | Exclude<DownstreamConnectionRequirement['connection_type'], 'advertiser_identity'>
  | 'publisher_identity';

/** A signal onboarder's match key. 3.3 has both `name` and `full_name`, which 4.0 keeps; older releases have only `name`. */
export type Adcp3OnboarderMatchKey =
  | 'name'
  | 'address'
  | 'email'
  | 'postal'
  | 'lat_long'
  | 'mobile_id'
  | 'cookie_id'
  | 'ip'
  | 'customer_id'
  | 'phone'
  | 'full_name';

/** What a `request_proposals` answer offers. 4.0 has no `products_available`. */
export type Adcp3ProposalOutcome = 'proposed' | 'products_available' | 'rejected';

/** `list_creatives` `sort.field`. */
export type Adcp3CreativeSortField = Adcp3CreativeFieldName<CreativeSortField>;

/** An item of `list_creatives` `fields`. */
export type Adcp3CreativeField = Adcp3CreativeFieldName<NonNullable<ListCreativesRequest['fields']>[number]>;

/** The 3.x name of a creative field: `created_at` and `updated_at` are `created_date` and `updated_date`. */
export type Adcp3CreativeFieldName<TField> = TField extends 'created_at'
  ? 'created_date'
  : TField extends 'updated_at'
    ? 'updated_date'
    : TField;

/** `RATE_LIMITED` `details.scope`. 3.3 has both `global` and `all`, which 4.0 keeps; older releases have only `global`. */
export type Adcp3RateLimitScope = NonNullable<RateLimitedDetails['scope']> | 'global';

/** `REQUOTE_REQUIRED` `details.envelope_field`. 4.0 takes only a list. */
export type Adcp3EnvelopeField = string | string[];

type LegacyPurchaseLoss =
  | 'feed_version_not_atomic'
  | 'pricing_version_not_atomic'
  | 'mutation_idempotency_not_guaranteed';

/**
 * `request_proposals` `purchase_continuation`: how to buy products an AdCP 3
 * seller offered without a proposal. AdCP 3.3 deprecated it and 4.0 removed it
 * from the wire; the media-buy coordinator still returns it for those sellers.
 */
export type Adcp3PurchaseContinuation =
  | {
      kind: 'listed_purchase';
      product_ids: [string, ...string[]];
      cache_scope: 'account';
      feed_version: string;
      pricing_version?: string;
    }
  | {
      kind: 'legacy_create';
      /** Opaque reference bound by the adapter to the source account, returned catalog and pricing snapshot. */
      continuation_token: string;
      continuation_expires_at: string;
      /** Observed native seller contract, not the caller's pin or an assumed version. */
      source_adcp_version: '2.5' | '3.0' | '3.1';
      product_ids: [string, ...string[]];
      losses: [LegacyPurchaseLoss, LegacyPurchaseLoss, ...LegacyPurchaseLoss[]];
      requires_explicit_acceptance: true;
    };

/** The `request_proposals` answer of a seller that offers products without a proposal. AdCP 3 only. */
export type Adcp3ProductsAvailable = ObjectIn3<
  Omit<Extract<RequestProposalsResponse, { outcome: 'proposed' }>, 'outcome' | 'proposals'>
> & {
  outcome: 'products_available';
  purchase_continuation: Adcp3PurchaseContinuation;
};

// ---------------------------------------------------------------- whole types

/** Whether an object type declares one of the properties. A map with any keys declares none. */
type Has<T, TKey extends string> = string extends keyof T ? false : TKey & keyof T extends never ? false : true;

/** `created_at` becomes `created_date`, and so on. A property that names only its object decides where. */
type NameIn3<T, TKey> = TKey extends 'created_at' | 'updated_at'
  ? Has<T, 'rights_attestation_evaluations'> extends true
    ? Adcp3CreativeFieldName<TKey>
    : TKey
  : TKey extends 'assigned_at'
    ? 'assigned_date'
    : TKey extends 'occurred_date'
      ? 'occurred_at'
      : TKey extends 'effective_at'
        ? Has<T, 'affected_packages' | 'affected_package_ids' | 'generation_credentials'> extends true
          ? 'implementation_date'
          : TKey
        : TKey;

type OneOrList<T> = T extends readonly (infer TItem)[] ? TItem | TItem[] : T;
type ListItem<T> = T extends readonly (infer TItem)[] ? TItem : never;

/** The 3.x type of the property `TKey` of `T`, whose 4.0 type is `TValue`. */
type ValueIn3<T, TKey, TValue> = TKey extends 'assets'
  ? TValue extends { [slot: string]: unknown }
    ? string extends keyof TValue
      ? { [slot: string]: OneOrList<Adcp3<TValue[string]>> }
      : Adcp3<TValue>
    : Adcp3<TValue>
  : TKey extends 'outcome'
    ? 'proposed' | 'rejected' extends TValue
      ? TValue | 'products_available'
      : TValue
    : TKey extends 'verdict' | 'local_verdict'
      ? TValue | ('passed' extends TValue ? 'pass' : never)
      : TKey extends 'connection_type'
        ? Adcp3ConnectionType
        : TKey extends 'match_keys'
          ? 'full_name' extends ListItem<TValue>
            ? Adcp3OnboarderMatchKey[]
            : Adcp3<TValue>
          : TKey extends 'demographics'
            ? TValue extends { gender?: true }
              ? Has<TValue, 'gender'> extends true
                ? true | TValue
                : Adcp3<TValue>
              : Adcp3<TValue>
            : TKey extends 'colors'
              ? TValue extends { primary?: string[] }
                ? Adcp3BrandColors
                : TValue
              : TKey extends 'status_filter' | 'envelope_field'
                ? OneOrList<TValue>
                : TKey extends 'value'
                  ? Has<T, 'dimension'> extends true
                    ? Has<T, 'taxonomy'> extends true
                      ? OneOrList<TValue>
                      : TValue
                    : Adcp3<TValue>
                  : TKey extends 'field'
                    ? 'assignment_count' extends TValue
                      ? Adcp3CreativeFieldName<TValue>
                      : TValue
                    : TKey extends 'fields'
                      ? 'created_at' extends ListItem<TValue>
                        ? Adcp3CreativeFieldName<ListItem<TValue>>[]
                        : TValue
                      : TKey extends 'scope'
                        ? Has<T, 'window_seconds'> extends true
                          ? TValue | 'global'
                          : Adcp3<TValue>
                        : Adcp3<TValue>;

/** The fields 4.0 removed from `T`, found by a property that names only that object. */
type RemovedFrom<T> = (Has<
  T,
  | 'outcome_measurement'
  | 'assigned_to_packages'
  | 'required_geo_targeting'
  | 'format_ids_pending'
  | 'committed_metrics'
  | 'is_responsive'
  | 'sponsored_placement_types'
> extends true
  ? Adcp3FormatIds
  : unknown) &
  ([Has<T, 'estimated_impressions'>, Has<T, 'uses'>] extends [true, true] ? Adcp3FormatIds : unknown) &
  ([Has<T, 'package_id'>, Has<T, 'seller_agent'>] extends [true, true] ? Adcp3FormatIds : unknown) &
  (T extends { kind: 'format_restriction' } ? Adcp3RestrictedFormatIds : unknown) &
  (T extends { method: 'service_account' } ? Adcp3ServiceAccountCredentials : unknown) &
  (Has<T, 'change_term_id'> extends true ? Adcp3TermsRef : unknown) &
  (Has<T, 'supported_disclosure_positions'> extends true ? Adcp3FormatFields : unknown) &
  (Has<T, 'is_responsive'> extends true ? Adcp3IncludePricing : unknown) &
  (Has<T, 'artifact_webhook'> extends true ? Adcp3PlanId : unknown) &
  (Has<T, 'available_actions'> extends true ? Adcp3ValidActions : unknown) &
  (Has<T, 'media_buy_deliveries'> extends true ? Adcp3DeliveryTotals : unknown) &
  (Has<T, 'governance_enforcement'> extends true ? Required<Adcp3MajorVersions> : unknown) &
  (Has<T, 'signal_spec'> extends true ? Adcp3MaxResults : unknown) &
  (T extends { outcome?: infer TOutcome; later_proposals?: unknown }
    ? 'proposed' | 'rejected' extends TOutcome
      ? { purchase_continuation?: Adcp3PurchaseContinuation }
      : unknown
    : unknown) &
  (Has<T, 'tmpx_providers'> extends true ? Adcp3Tmpx : unknown) &
  (Has<T, 'change_summary'> extends true ? Adcp3WebhookSignature : unknown);

/** One arm of a union. */
type ArmIn3<T> = T extends { outcome: 'proposed' }
  ? ObjectIn3<T> | Adcp3ProductsAvailable
  : T extends { plan_id: string; status: 'error'; errors: unknown }
    ? ObjectIn3<Omit<T, 'errors' | 'version'>> & { errors?: T['errors'] } & Adcp3SyncedPlan
    : ObjectIn3<T>;

type ObjectIn3<T> = { [TKey in keyof T as NameIn3<T, TKey>]: ValueIn3<T, TKey, T[TKey]> } & RemovedFrom<T>;

/**
 * A generated type as AdCP 3.3 has it, at every depth: `Adcp3<ListCreativesResponse>`
 * has `creatives[].created_date` and no `created_at`.
 *
 * Fields 4.0 added stay, as optional as they are in the generated type. The
 * types don't say what a release forbids; validate for that.
 */
export type Adcp3<T> = T extends string | number | boolean | null | undefined
  ? T
  : T extends readonly unknown[]
    ? { [TIndex in keyof T]: Adcp3<T[TIndex]> }
    : T extends object
      ? ArmIn3<T>
      : T;
