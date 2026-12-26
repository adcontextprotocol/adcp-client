---
'@adcp/sdk': minor
---

feat(server): add `registerCollectionListTool` and `sendCollectionListChanged`

The collection-list counterparts of `registerPropertyListTool` and `sendPropertyListChanged`, exported from `@adcp/sdk/server`. `registerCollectionListTool` registers an MCP `get_collection_list` tool with the same per-list token rules (Authorization: Bearer or x-adcp-auth, conflicting credentials denied, verifier on every page) and returns only the fields `get_collection_list` defines. `sendCollectionListChanged` sends a signed `collection_list_changed` summary through the webhook emitter, with the RFC 9421 signing profile and `signature: 'rfc9421'` marker. Property-list behavior is unchanged; both helpers now share one internal implementation of token checks, page rules and change notifications.
