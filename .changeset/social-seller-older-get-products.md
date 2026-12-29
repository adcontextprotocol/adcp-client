---
'@adcp/sdk': patch
---

Keep `sales-social` and the `media_buy` protocol in `get_adcp_capabilities` for a social seller that limits `get_products` to an older release with `toolVersions`. A social seller takes audiences, creatives and events, and its specialism needs no product discovery. Before, buyers on newer releases were told that the seller had neither, although it still served `sync_creatives`.
