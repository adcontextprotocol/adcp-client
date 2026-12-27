/**
 * Zod schemas for the fields AdCP 3.x writes differently from AdCP 4.0, one for
 * each type in `adcp-3x-fields.ts`: `Adcp3CreativeDatesSchema` for
 * `Adcp3CreativeDates`. The generated schemas are 4.0's and refuse these.
 *
 * A schema for a field 4.0 removed or renamed takes the object that has the
 * field and leaves the rest of it unchecked. A schema for a value or form takes
 * the field's value.
 *
 * `test/lib/adcp-3x-fields.test.js` holds each to the AdCP 3.3 JSON Schema.
 * This module is in the browser entry, so it must not load the JSON Schemas.
 */

import { fullFormats } from 'ajv-formats/dist/formats.js';
import { z } from 'zod';
import type {
  Adcp3AggregatedTotals,
  Adcp3AssignedDate,
  Adcp3AudienceValue,
  Adcp3BinaryVerdict,
  Adcp3BrandColors,
  Adcp3ConnectionType,
  Adcp3CreativeAssets,
  Adcp3CreativeDates,
  Adcp3CreativeField,
  Adcp3CreativeSortField,
  Adcp3DeliveryTotals,
  Adcp3EnvelopeField,
  Adcp3FormatFields,
  Adcp3FormatIds,
  Adcp3ImplementationDate,
  Adcp3IncludePricing,
  Adcp3LocalizedAssets,
  Adcp3MajorVersions,
  Adcp3MaxResults,
  Adcp3OnboarderMatchKey,
  Adcp3OverlayDemographics,
  Adcp3PaginationTotal,
  Adcp3PlanId,
  Adcp3PostingDate,
  Adcp3ProposalOutcome,
  Adcp3PurchaseContinuation,
  Adcp3RateLimitScope,
  Adcp3RestrictedFormatIds,
  Adcp3ServiceAccountCredentials,
  Adcp3StatusFilter,
  Adcp3SupportedMajors,
  Adcp3SyncedPlan,
  Adcp3TermsRef,
  Adcp3Tmpx,
  Adcp3ValidActions,
  Adcp3WebhookSignature,
} from './adcp-3x-fields';
import {
  AssetVariantSchema,
  CalendarDateSchema,
  CanonicalFormatKindSchema,
  DeliveryMetricAggregateSchema,
  FormatReferenceStructuredObjectSchema,
  LocalizedCreativeAssetSchema,
  MediaBuyStatusSchema,
  MediaBuyValidActionSchema,
  ReachAggregationSchema,
  ReachUnitSchema,
  VendorPricingOptionSchema,
} from './schemas.generated';

const isDateTime = (value: string): boolean =>
  (fullFormats['date-time'] as { validate: (text: string) => boolean }).validate(value);

/** An instant with any offset, where AdCP 4.0 wants UTC. */
const DateTimeSchema = /* @__PURE__ */ (() => z.string().refine(isDateTime, 'Invalid date-time'))();

const isUnique = (values: readonly unknown[]): boolean => new Set(values).size === values.length;

const oneOrList = <TSchema extends z.ZodType>(item: TSchema) => z.union([item, z.array(item).min(1)]);

// ---------------------------------------------------------------- fields 4.0 removed or renamed

export const Adcp3MajorVersionsSchema: z.ZodType<Adcp3MajorVersions> = /* @__PURE__ */ (() =>
  z.object({ major_versions: z.array(z.int().min(1)).min(1) }).passthrough())();

export const Adcp3ValidActionsSchema: z.ZodType<Adcp3ValidActions> = /* @__PURE__ */ (() =>
  z.object({ valid_actions: z.array(MediaBuyValidActionSchema).optional() }).passthrough())();

export const Adcp3FormatIdsSchema: z.ZodType<Adcp3FormatIds> = /* @__PURE__ */ (() =>
  z.object({ format_ids: z.array(FormatReferenceStructuredObjectSchema).optional() }).passthrough())();

export const Adcp3RestrictedFormatIdsSchema: z.ZodType<Adcp3RestrictedFormatIds> = /* @__PURE__ */ (() =>
  z
    .object({ format_ids: z.array(z.string().min(1)).min(1).refine(isUnique, 'Duplicate items').optional() })
    .passthrough())();

export const Adcp3MaxResultsSchema: z.ZodType<Adcp3MaxResults> = /* @__PURE__ */ (() =>
  z.object({ max_results: z.int().min(1).optional() }).passthrough())();

export const Adcp3CreativeDatesSchema: z.ZodType<Adcp3CreativeDates> = /* @__PURE__ */ (() =>
  z.object({ created_date: DateTimeSchema, updated_date: DateTimeSchema }).passthrough())();

export const Adcp3AssignedDateSchema: z.ZodType<Adcp3AssignedDate> = /* @__PURE__ */ (() =>
  z.object({ assigned_date: DateTimeSchema }).passthrough())();

export const Adcp3ImplementationDateSchema: z.ZodType<Adcp3ImplementationDate> = /* @__PURE__ */ (() =>
  z.object({ implementation_date: DateTimeSchema.nullable().optional() }).passthrough())();

export const Adcp3PostingDateSchema: z.ZodType<Adcp3PostingDate> = /* @__PURE__ */ (() =>
  z.object({ occurred_at: CalendarDateSchema }).passthrough())();

export const Adcp3PaginationTotalSchema: z.ZodType<Adcp3PaginationTotal> = /* @__PURE__ */ (() =>
  z.object({ total: z.int().min(0).optional() }).passthrough())();

export const Adcp3PlanIdSchema: z.ZodType<Adcp3PlanId> = /* @__PURE__ */ (() =>
  z.object({ plan_id: z.string().optional() }).passthrough())();

export const Adcp3TermsRefSchema: z.ZodType<Adcp3TermsRef> = /* @__PURE__ */ (() =>
  z.object({ terms_ref: z.string().optional() }).passthrough())();

/** `canonical_parameters` is checked for its two required members only. */
export const Adcp3FormatFieldsSchema: z.ZodType<Adcp3FormatFields> = /* @__PURE__ */ (() =>
  z
    .object({
      canonical_parameters: z
        .object({ format_kind: CanonicalFormatKindSchema, params: z.object({}).passthrough() })
        .passthrough()
        .optional(),
      input_format_ids: z.array(FormatReferenceStructuredObjectSchema).optional(),
      output_format_ids: z.array(FormatReferenceStructuredObjectSchema).optional(),
      pricing_options: z.array(VendorPricingOptionSchema).min(1).optional(),
    })
    .passthrough())() as unknown as z.ZodType<Adcp3FormatFields>;

export const Adcp3IncludePricingSchema: z.ZodType<Adcp3IncludePricing> = /* @__PURE__ */ (() =>
  z.object({ include_pricing: z.boolean().optional() }).passthrough())();

export const Adcp3ServiceAccountCredentialsSchema: z.ZodType<Adcp3ServiceAccountCredentials> = /* @__PURE__ */ (() =>
  z.object({ credentials: z.record(z.string(), z.unknown()).optional() }).passthrough())();

export const Adcp3TmpxSchema: z.ZodType<Adcp3Tmpx> = /* @__PURE__ */ (() =>
  z.object({ tmpx: z.string().max(4096).optional() }).passthrough())();

export const Adcp3WebhookSignatureSchema: z.ZodType<Adcp3WebhookSignature> = /* @__PURE__ */ (() =>
  z.object({ signature: z.string() }).passthrough())();

export const Adcp3SupportedMajorsSchema: z.ZodType<Adcp3SupportedMajors> = /* @__PURE__ */ (() =>
  z.object({ supported_majors: z.array(z.int().min(1)).optional() }).passthrough())();

export const Adcp3SyncedPlanSchema: z.ZodType<Adcp3SyncedPlan> = /* @__PURE__ */ (() =>
  z.object({ version: z.int() }).passthrough())();

export const Adcp3AggregatedTotalsSchema: z.ZodType<Adcp3AggregatedTotals> = /* @__PURE__ */ (() => {
  const amount = z.number().min(0);
  return z
    .object({
      impressions: amount,
      spend: amount,
      media_buy_count: z.int().min(0),
      clicks: amount.optional(),
      completed_views: amount.optional(),
      views: amount.optional(),
      conversions: amount.optional(),
      conversion_value: amount.optional(),
      commissionable_value: amount.optional(),
      roas: amount.optional(),
      new_to_brand_rate: amount.max(1).optional(),
      cost_per_acquisition: amount.optional(),
      completion_rate: amount.max(1).nullable().optional(),
      reach: amount.optional(),
      reach_aggregation: ReachAggregationSchema.optional(),
      reach_unit: ReachUnitSchema.optional(),
      frequency: amount.optional(),
      metric_aggregates: z.array(DeliveryMetricAggregateSchema).optional(),
    })
    .passthrough()
    .refine(
      totals => totals.reach_aggregation !== 'sum_of_constituent_reach' || totals.frequency === undefined,
      'Summed reach has no frequency'
    );
})();

export const Adcp3DeliveryTotalsSchema: z.ZodType<Adcp3DeliveryTotals> = /* @__PURE__ */ (() =>
  z
    .object({
      currency: z
        .string()
        .regex(/^[A-Z]{3}$/)
        .optional(),
      aggregated_totals: Adcp3AggregatedTotalsSchema.optional(),
    })
    .passthrough()
    .refine(
      answer => answer.aggregated_totals === undefined || answer.currency !== undefined,
      'aggregated_totals needs a currency'
    ))();

// ---------------------------------------------------------------- values and forms 4.0 removed

export const Adcp3CreativeAssetsSchema: z.ZodType<Adcp3CreativeAssets> = /* @__PURE__ */ (() =>
  z.record(z.string(), oneOrList(AssetVariantSchema)))();

export const Adcp3LocalizedAssetsSchema: z.ZodType<Adcp3LocalizedAssets> = /* @__PURE__ */ (() =>
  z.record(z.string().regex(/^[a-z0-9_]+$/), oneOrList(LocalizedCreativeAssetSchema)))();

export const Adcp3OverlayDemographicsSchema: z.ZodType<Adcp3OverlayDemographics> = /* @__PURE__ */ (() =>
  z.union([
    z.literal(true),
    z
      .object({ age: z.literal(true).optional(), gender: z.literal(true).optional() })
      .passthrough()
      .refine(value => value.age !== undefined || value.gender !== undefined, 'Needs age or gender'),
  ]))();

export const Adcp3StatusFilterSchema: z.ZodType<Adcp3StatusFilter> = /* @__PURE__ */ (() =>
  oneOrList(MediaBuyStatusSchema))();

export const Adcp3AudienceValueSchema: z.ZodType<Adcp3AudienceValue> = /* @__PURE__ */ (() => {
  const scalar = z.union([z.string(), z.number(), z.boolean()]);
  return z.union([scalar, z.array(scalar).min(1).refine(isUnique, 'Duplicate items')]);
})();

export const Adcp3BrandColorsSchema: z.ZodType<Adcp3BrandColors> = /* @__PURE__ */ (() => {
  const role = oneOrList(z.string().regex(/^#[0-9A-Fa-f]{6}$/)).optional();
  return z.object({ primary: role, secondary: role, accent: role, background: role, text: role }).passthrough();
})();

export const Adcp3BinaryVerdictSchema: z.ZodType<Adcp3BinaryVerdict> = /* @__PURE__ */ (() =>
  z.enum(['pass', 'fail', 'passed']))();

export const Adcp3ConnectionTypeSchema: z.ZodType<Adcp3ConnectionType> = /* @__PURE__ */ (() =>
  z.enum(['advertiser_account', 'publisher_identity', 'post_authorization']))();

export const Adcp3OnboarderMatchKeySchema: z.ZodType<Adcp3OnboarderMatchKey> = /* @__PURE__ */ (() =>
  z.enum([
    'name',
    'address',
    'email',
    'postal',
    'lat_long',
    'mobile_id',
    'cookie_id',
    'ip',
    'customer_id',
    'phone',
    'full_name',
  ]))();

export const Adcp3ProposalOutcomeSchema: z.ZodType<Adcp3ProposalOutcome> = /* @__PURE__ */ (() =>
  z.enum(['proposed', 'products_available', 'rejected']))();

export const Adcp3CreativeSortFieldSchema: z.ZodType<Adcp3CreativeSortField> = /* @__PURE__ */ (() =>
  z.enum(['created_date', 'updated_date', 'name', 'status', 'assignment_count']))();

export const Adcp3CreativeFieldSchema: z.ZodType<Adcp3CreativeField> = /* @__PURE__ */ (() =>
  z.enum([
    'creative_id',
    'name',
    'format_id',
    'format_kind',
    'format_option_ref',
    'assets',
    'status',
    'created_date',
    'updated_date',
    'tags',
    'provenance',
    'rights',
    'rights_attestation_evaluations',
    'localization',
    'localization_unavailable',
    'assignments',
    'snapshot',
    'items',
    'variables',
    'concept',
    'pricing_options',
    'staged_update',
  ]))();

export const Adcp3RateLimitScopeSchema: z.ZodType<Adcp3RateLimitScope> = /* @__PURE__ */ (() =>
  z.enum(['account', 'tool', 'global', 'all']))();

export const Adcp3EnvelopeFieldSchema: z.ZodType<Adcp3EnvelopeField> = /* @__PURE__ */ (() => {
  const path = z.string().min(1);
  return z.union([path, z.array(path).min(1).refine(isUnique, 'Duplicate items')]);
})();

export const Adcp3PurchaseContinuationSchema: z.ZodType<Adcp3PurchaseContinuation> = /* @__PURE__ */ (() => {
  const productIds = z.array(z.string().min(1)).min(1).refine(isUnique, 'Duplicate items');
  return z.union([
    z
      .object({
        kind: z.literal('listed_purchase'),
        product_ids: productIds,
        cache_scope: z.literal('account'),
        feed_version: z.string().min(1),
        pricing_version: z.string().min(1).optional(),
      })
      .passthrough(),
    z
      .object({
        kind: z.literal('legacy_create'),
        continuation_token: z.string().min(16),
        continuation_expires_at: DateTimeSchema,
        source_adcp_version: z.enum(['2.5', '3.0', '3.1']),
        product_ids: productIds,
        losses: z
          .array(
            z.enum(['feed_version_not_atomic', 'pricing_version_not_atomic', 'mutation_idempotency_not_guaranteed'])
          )
          .refine(isUnique, 'Duplicate items'),
        requires_explicit_acceptance: z.literal(true),
      })
      .passthrough()
      .refine(
        ({ losses, source_adcp_version: source }) =>
          losses.includes('feed_version_not_atomic') &&
          losses.includes('pricing_version_not_atomic') &&
          (source !== '2.5' || losses.includes('mutation_idempotency_not_guaranteed')),
        'Missing a loss this seller has'
      ),
  ]);
})() as unknown as z.ZodType<Adcp3PurchaseContinuation>;
