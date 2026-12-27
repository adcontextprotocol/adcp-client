/**
 * `Adcp3<T>`: a generated type as AdCP 3.3 has it, at any depth. Every sample
 * here is written as 3.3 writes it; each `@ts-expect-error` is the 4.0 way.
 */

import type { z } from 'zod';
import type {
  Adcp3,
  Adcp3CreativeDates,
  Adcp3FormatIds,
  GetAdCPCapabilitiesResponse,
  GetBrandIdentityResponse,
  GetMediaBuyDeliveryResponse,
  GetMediaBuysRequest,
  GetSignalsResponse,
  LegacyCreateMediaBuyRequest,
  LegacyGetProductsResponse,
  LegacyProduct,
  ListCreativesRequest,
  ListCreativesResponse,
  RequestProposalsResponse,
  SyncPlansResponse,
  UpdateMediaBuyResponse,
  ValidateContentDeliveryResponse,
} from '../lib';
import { Adcp3CreativeDatesSchema, Adcp3FormatIdsSchema } from '../lib/schemas/browser';

type Item<T> = T extends readonly (infer TItem)[] ? TItem : never;
type Arm<T, TShape> = Extract<T, TShape>;

// ---------------------------------------------------------------- renamed fields

type Creative = Adcp3<ListCreativesResponse>['creatives'][number];
declare const creative: Creative;
const created: string = creative.created_date;
const assigned: string | undefined = creative.assignments?.assigned_packages?.[0]?.assigned_date;
// @ts-expect-error 3.3 has no created_at
creative.created_at;
// @ts-expect-error 3.3 has no assigned_at
creative.assignments?.assigned_packages?.[0]?.assigned_at;

// The rest of the answer keeps its 4.0 type, other fields with the same name too.
declare const answer: Adcp3<ListCreativesResponse>;
const matching: number = answer.query_summary.total_matching;

const query: Adcp3<ListCreativesRequest> = {
  fields: ['creative_id', 'created_date'],
  sort: { field: 'updated_date' },
};
const queryIn4: Adcp3<ListCreativesRequest> = {
  // @ts-expect-error 3.3 sorts by updated_date
  sort: { field: 'updated_at' },
};

type UpdateSuccess = Arm<Adcp3<UpdateMediaBuyResponse>, { media_buy_id: string }>;
declare const update: UpdateSuccess;
if ('implementation_date' in update) {
  const date: string | null | undefined = update.implementation_date;
  void date;
}

type Delivery = Adcp3<GetMediaBuyDeliveryResponse>;
declare const delivery: Delivery;
const spend: number | undefined = delivery.aggregated_totals?.spend;
const currency: string | undefined = delivery.currency;
const posted: string | undefined = delivery.media_buy_deliveries[0]?.totals?.ooh_metrics?.postings?.[0]?.occurred_at;

// ---------------------------------------------------------------- one value or a list

const image = { asset_type: 'image', url: 'https://cdn.example/a.png', width: 300, height: 250 } as const;
const assets: NonNullable<Creative['assets']> = { banner: image, carousel: [image, image] };
const statusFilter: Adcp3<GetMediaBuysRequest>['status_filter'] = 'active';
const statusList: Adcp3<GetMediaBuysRequest>['status_filter'] = ['active'];
const colors: NonNullable<Arm<Adcp3<GetBrandIdentityResponse>, { brand_id: string }>['colors']> = {
  primary: '#FFcc00',
  accent: ['#000000'],
};

// ---------------------------------------------------------------- values

type Verdict = Item<Arm<Adcp3<ValidateContentDeliveryResponse>, { results: unknown }>['results']>['verdict'];
const verdicts: Verdict[] = ['pass', 'passed', 'fail'];
type Signal = Item<NonNullable<Adcp3<GetSignalsResponse>['signals']>>;
type MatchKeys = NonNullable<Signal['onboarder']>['match_keys'];
const matchKeys: MatchKeys = ['email', 'name'];

// ---------------------------------------------------------------- products

// The root's `Product` is the canonical one, which never has `format_ids`. `LegacyProduct` is the wire type.

type ProductIn3 = Item<NonNullable<Adcp3<LegacyGetProductsResponse>['products']>>;
declare const product: ProductIn3;
const formatId: string | undefined = product.format_ids?.[0]?.id;
const placementFormatId: string | undefined = product.placements?.[0]?.format_ids?.[0]?.id;
type Requirement = Item<NonNullable<ProductIn3['execution_requirements']>>;
type Connection = Extract<Requirement, { connection: unknown }>['connection']['connection_type'];
const connection: Connection = 'publisher_identity';
// @ts-expect-error 3.3 calls it publisher_identity
const connectionIn4: Connection = 'advertiser_identity';
const demographics: NonNullable<ProductIn3['overlay_support']>['demographics'] = true;

// ---------------------------------------------------------------- fields 4.0 removed

declare const order: Adcp3<LegacyCreateMediaBuyRequest>;
const planId: string | undefined = order.plan_id;
const packageFormat: string | undefined = order.packages?.[0]?.format_ids?.[0]?.id;
declare const capabilities: Adcp3<GetAdCPCapabilitiesResponse>;
const majors: number[] = capabilities.adcp.major_versions;

declare const proposals: Adcp3<RequestProposalsResponse>;
if (proposals.outcome === 'products_available' && proposals.purchase_continuation) {
  const kind: 'listed_purchase' | 'legacy_create' = proposals.purchase_continuation.kind;
  void kind;
}
const planVersion: number = ({} as Adcp3<SyncPlansResponse>).plans[0]!.version;

// ---------------------------------------------------------------- the helpers and their schemas

const parsedDates: Adcp3CreativeDates = Adcp3CreativeDatesSchema.parse({});
const inferred: z.infer<typeof Adcp3FormatIdsSchema> = {} as Adcp3FormatIds;
declare const generated: LegacyProduct & Adcp3FormatIds;
const intersected: string | undefined = generated.format_ids?.[0]?.id;

export {
  assets,
  assigned,
  colors,
  connection,
  connectionIn4,
  created,
  currency,
  demographics,
  formatId,
  inferred,
  intersected,
  majors,
  matchKeys,
  matching,
  packageFormat,
  parsedDates,
  placementFormatId,
  planId,
  planVersion,
  posted,
  query,
  queryIn4,
  spend,
  statusFilter,
  statusList,
  verdicts,
};
