/**
 * Fields AdCP 4.0 removed that AdCP 3.x still defines.
 *
 * The generated types follow the pinned release, so they no longer declare
 * these. Code that reads an AdCP 3 peer's payload, or answers one, intersects
 * the generated type with the one here: `Product & Adcp3FormatIds`.
 */

import type { FormatReferenceStructuredObject, MediaBuyValidAction, ReachUnit } from './core.generated';

/** `get_adcp_capabilities` `adcp.major_versions`: required in AdCP 3, replaced by `supported_versions` in 4.0. */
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

/** `get_signals` top-level page size: AdCP 3 only; 4.0 keeps `pagination.max_results`. */
export interface Adcp3MaxResults {
  max_results?: number;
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
  reach_unit?: ReachUnit;
  frequency?: number;
};

/**
 * Response-wide fields of `get_media_buy_delivery`: AdCP 3 only. AdCP 3.0 and
 * 3.1 require `currency`, so a server that answers those callers still returns it.
 */
export interface Adcp3DeliveryTotals {
  currency?: string;
  aggregated_totals?: Adcp3AggregatedTotals;
}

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
