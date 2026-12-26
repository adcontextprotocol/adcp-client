---
'@adcp/sdk': patch
---

fix: send the AdCP 4.0 listing names only to releases that define them

18.0.0-beta.5 sent the 4.0 listing names (`buying_mode: 'listed'`, `listing_version`, ...) on every 4.x wire. AdCP 4.0.0-beta.1 was published and signed without that rename (adcontextprotocol/adcp#9543), so a client pinned to `wireAdcpVersion: '4.0-beta.1'` sent names the release does not define. The names now start at the new `LISTED_VOCABULARY_SINCE` constant (`4.0.0-beta.2`): a `4.0-beta.1` request, and a `createAdcpServer` response to one, carries `wholesale` / `wholesale_feed_*`; `4.0-beta.2` and later, and `4.0` GA, carry `listed` / `listing_*`. Both names are still accepted on the way in.

Array asset slots and leaving out `adcp_major_version` do not depend on the rename and still apply to every 4.x release, 4.0.0-beta.1 included. Nothing changes for 3.x peers.
