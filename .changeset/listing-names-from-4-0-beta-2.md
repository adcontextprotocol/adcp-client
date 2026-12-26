---
'@adcp/sdk': patch
---

fix: use the AdCP 4.0 listing names only for releases that define them

18.0.0-beta.5 used the 4.0 listing names (`buying_mode: 'listed'`, `listing_version`, ...) for every 4.x release. AdCP 4.0.0-beta.1 was published and signed without that rename (adcontextprotocol/adcp#9543), so a client pinned to `wireAdcpVersion: '4.0-beta.1'`, or a `createAdcpServer` host serving it, sent names the release does not define.

The names now follow the schemas the SDK has for the release, packaged or registered as an external schema root: whichever of `listing_version` and `wholesale_feed_version` they define. For a 4.x release without schemas they start at the new `LISTED_VOCABULARY_SINCE` constant (`4.0.0-beta.2`), and a bare `4.0` is GA. This covers client requests and results, `createAdcpServer` responses (now including `get_adcp_capabilities`), conversion between a 4.x server or client and a 3.x peer, and the storyboard runner. Both names are still accepted on the way in.

Validation and storyboard checks now read the payload the seller sent. A client on the 3.x names still gets a 4.0-named answer in the 3.x names, after validation; no other answer is renamed, so a seller that uses the wrong release's name is reported instead of being read as correct. `tools/list` advertises `if_listing_version` to a caller on a release that defines it. `get_adcp_capabilities` answers served at an older major the seller lists are validated against that release rather than the pin.

`listingVocabularyForRelease` takes an optional `{ schemaRoot }` for callers that have not registered a schema root.

Array asset slots and leaving out `adcp_major_version` do not depend on the rename and still apply to every 4.x release, 4.0.0-beta.1 included. Nothing changes for 3.x peers.
