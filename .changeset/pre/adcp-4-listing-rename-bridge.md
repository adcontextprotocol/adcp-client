---
'@adcp/sdk': minor
---

feat: bridge AdCP 4.0 renames and wire shapes for 4.0 peers

AdCP 4.0 renames the "wholesale" vocabulary (adcontextprotocol/adcp#9543): `buying_mode` / `discovery_mode` `wholesale` becomes `listed`, `wholesale_feed_version` becomes `listing_version` (with `if_` and `previous_` variants), the `wholesale_feed_versioning` / `wholesale_feed_webhooks` capabilities become `listing_versioning` / `listing_webhooks`, `wholesale_feed.bulk_change` becomes `listing.bulk_change`, the `wholesale_feed` incomplete scope becomes `listing`, and `wholesale_resync` becomes `listing_resync`. The SDK stays generated from AdCP 3.3.0 (releases are generated only from signed bundles) and bridges these renames by hand.

**3.x users: nothing changes.** Requests to a 3.x seller carry the same fields and values as before, responses are read the same way, and the generated types are still 3.3.

**Both names are accepted everywhere.** `getProducts({ buying_mode: 'listed' })`, `if_listing_version`, `getSignals({ discovery_mode: 'listed' })` and the root `LegacyGetProductsRequest` / `GetSignalsRequest` types accept the 4.0 names; `BuyingMode` includes `'listed'` and `supportsBuyingMode` treats the two names as one mode. `createAdcpServer` accepts `capabilities.overrides.listing_versioning` / `listing_webhooks` and `'listed'` in `buying_modes` / `discovery_modes`; `DecisioningPlatform` `capabilities.buyingModes` accepts `'listed'`; a request claiming a 3.x release may say `'listed'` / `if_listing_version`, and handlers may answer with `listing_version`. The storyboard loader, runner, request builder and seeding, and the wholesale-feed sync webhook parser accept both names too. New exports: `LISTED_BUYING_MODE`, `LISTING_RENAMES_4_0`, `isListedMode`, `renameListingVocabulary`, `listingVocabularyForRelease`, `toArrayAssetSlots`, and the `Listing*` / `*WithListing` types.

**What a 4.0 peer gets.** The wire carries the names of the AdCP release the request declares. A call declaring a 4.x release (a `wireAdcpVersion` pin) gets the 4.0 names, creative manifest asset slots as arrays, and no `adcp_major_version` (4.0 removes the field and closes its request schemas; 18.0.0-beta.4 sent it on every request, even on a 4.x wire). Its responses are read back in the 3.3 names. A seller that lists a 3.x release is still spoken to in 3.x. A seller that lists only 4.x releases is still refused, unless the client pins `wireAdcpVersion` to a release that seller lists; it is then called at that release. Creative projection between `html` and inline-markup `display_tag` now also handles slots sent as arrays.

See `docs/guides/ADCP-4-PRERELEASE-PEERS.md`.
