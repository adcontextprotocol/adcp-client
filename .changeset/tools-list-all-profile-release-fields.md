---
'@adcp/sdk': patch
---

MCP `tools/list` under the `all` tool profile no longer advertises request fields added after the listing's release. With `exposeToolSchemas`, each tool's input hints came from the SDK's newest release whatever release the list was served at, so a seller serving 3.2 listed `include_collections` (added in 3.3) on `list_products`, `request_proposals` and `refine_proposals`, a field the 3.2 request schema rejects. The legacy transport's listing now keeps only the top-level fields the listing release's own request schema defines, as the `media-buy` profile and the 2026-07-28 transport already did. A listing at a release the SDK has no schema data for keeps its previous behavior. Without `exposeToolSchemas` the listing is unchanged.
