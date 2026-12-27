/**
 * AdCP 4.0 listing rename bridge (adcontextprotocol/adcp#9543): the public
 * types accept `'listed'` and the `listing_*` names alongside the 3.x names,
 * and 3.x code compiles unchanged.
 */
import type {
  AgentClient,
  BuyingMode,
  GetSignalsRequest,
  LegacyGetProductsRequest,
  ListingBuyingMode,
  SingleAgentClient,
} from '../lib';
import { isListedMode, LISTED_BUYING_MODE } from '../lib';
import type { AdcpCapabilitiesOverrides, DecisioningCapabilities } from '../lib/server';

declare const agent: AgentClient;
declare const single: SingleAgentClient;

// Both names, on the canonical and the legacy client methods.
void agent.getProducts({ buying_mode: 'listed' });
void agent.getProducts({ buying_mode: 'wholesale', if_wholesale_feed_version: 'v1' });
void single.getProducts({ buying_mode: 'listed', if_listing_version: 'v1' });
void agent.getProductsLegacy({ buying_mode: 'listed' });
void agent.getSignals({ discovery_mode: 'listed' });
void agent.getSignals({ discovery_mode: 'wholesale', signal_spec: undefined });

// A seller comparing request modes against the 4.0 name.
declare const legacyRequest: LegacyGetProductsRequest;
const listedProducts: boolean = legacyRequest.buying_mode === 'listed' || legacyRequest.buying_mode === 'wholesale';
declare const signalsRequest: GetSignalsRequest & { discovery_mode?: 'brief' | 'listed' };
const listedSignals: boolean = signalsRequest.discovery_mode === 'listed';
void listedProducts;
void listedSignals;

const mode: BuyingMode = LISTED_BUYING_MODE;
const modes: ListingBuyingMode[] = ['brief', 'refine', 'wholesale', 'listed'];
void mode;
void modes.filter(isListedMode);

// Server capabilities in either vocabulary.
const buyingModes: DecisioningCapabilities['buyingModes'] = ['brief', 'listed'] as const;
const legacyModes: DecisioningCapabilities['buyingModes'] = ['brief', 'wholesale'] as const;
void buyingModes;
void legacyModes;
const overrides: AdcpCapabilitiesOverrides = {
  media_buy: { buying_modes: ['brief', 'listed'] },
  signals: { discovery_modes: ['brief', 'listed'] },
  listing_versioning: { supported: true },
  listing_webhooks: { supported: true, event_types: ['product.created', 'listing.bulk_change'] },
};
const legacyOverrides: AdcpCapabilitiesOverrides = {
  media_buy: { buying_modes: ['brief', 'wholesale'] },
  wholesale_feed_versioning: { supported: true },
};
void overrides;
void legacyOverrides;

// @ts-expect-error An unknown mode is still refused.
void agent.getProducts({ buying_mode: 'bulk' });

// The browser-safe canonical request spells the 4.0 mode inline; keep it in
// step with LISTED_BUYING_MODE.
type CanonicalMode = import('../lib').CanonicalGetProductsRequest['buying_mode'];
const canonicalListed: CanonicalMode = LISTED_BUYING_MODE;
const canonicalModes: Exclude<CanonicalMode, ListingBuyingMode> extends never ? true : false = true;
void canonicalListed;
void canonicalModes;

// GENERATED_LISTING_VOCABULARY names the listing names of the generated types.
type GeneratedVocabulary =
  'wholesale_feed_version' extends keyof import('../lib/types/tools.generated').GetProductsResponse
    ? 'legacy'
    : 'listed';
const generatedVocabulary: GeneratedVocabulary = 'legacy';
void generatedVocabulary;
