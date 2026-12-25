/**
 * Request types that accept the AdCP 4.0 listing names alongside the AdCP 3.x
 * ones (adcontextprotocol/adcp#9543).
 *
 * The generated types follow the SDK's pinned release (3.3), where the listed
 * mode is `'wholesale'`. These widen only the fields 4.0 renames, so code
 * written against 3.x compiles unchanged and code written in the 4.0
 * vocabulary compiles too. The protocol layer sends whichever names the
 * peer's release uses (see `adapters/version/listing-renames-4-0.ts`).
 */

import type { GetProductsRequest, GetSignalsRequest } from './tools.generated';
import type { ListingBuyingMode, ListingDiscoveryMode } from '../adapters/version/listing-renames-4-0';

export type {
  ListedBuyingMode,
  LegacyListedBuyingMode,
  ListingBuyingMode,
  ListingDiscoveryMode,
} from '../adapters/version/listing-renames-4-0';

/** The AdCP 4.0 name of the conditional-fetch validator (`if_wholesale_feed_version` in 3.x). */
export interface ListingConditionalFetchFields {
  /** AdCP 4.0 name of `if_wholesale_feed_version`. Sent as `if_wholesale_feed_version` to an AdCP 3 peer. */
  if_listing_version?: string;
}

/** `get_products` request accepting `buying_mode: 'listed'` and `if_listing_version`. */
export type GetProductsRequestWithListing = Omit<GetProductsRequest, 'buying_mode'> &
  ListingConditionalFetchFields & {
    /** See {@link GetProductsRequest.buying_mode}. `'listed'` is the AdCP 4.0 name of `'wholesale'`. */
    buying_mode: ListingBuyingMode;
  };

/** `get_signals` request accepting `discovery_mode: 'listed'` and `if_listing_version`. */
export type GetSignalsRequestWithListing = Omit<GetSignalsRequest, 'discovery_mode'> &
  ListingConditionalFetchFields & {
    /** See {@link GetSignalsRequest.discovery_mode}. `'listed'` is the AdCP 4.0 name of `'wholesale'`. */
    discovery_mode?: ListingDiscoveryMode;
  };
