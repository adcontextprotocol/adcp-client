---
'@adcp/sdk': minor
---

Capability discovery is version-neutral for every client (#3856). `get_adcp_capabilities` discovery no longer carries `adcp_version` / `adcp_major_version` for a stable pin; before, only a preview pin went unpinned. A strict AdCP 3.0 seller that refuses a versioned discovery call no longer fails discovery from a GA buyer. The client negotiates from the unpinned answer's `supported_versions`. When the negotiated release differs from the release the seller echoed, it re-probes once at the negotiated release and keeps that answer: a 3.3 client and a seller listing `['3.2', '4.0']` get the 3.2 answer, and a 3.1 client and `['3.0', '3.2', '3.3']` get the 3.0 answer. An explicit envelope (`versionEnvelope: 'auto'` in the client config or call options) still sends the versioned call, and is not retried. The internal capability probe no longer carries a webhook.

**Migration note:** every client's first discovery call is now unversioned. A client pinned below the seller's newest release may make a second, pinned discovery call. Discovery never takes more than two calls, and a failed second call (a 429, say) keeps the unpinned answer.

Transient failures during MCP version negotiation are marked (#3858). A 408, 425, 429, 500, 502, 503 or 504 answer to `@modelcontextprotocol/client`'s negotiated connect still throws the MCP client's `SdkHttpError` unchanged (`code`, `name`, `status`), now with `transient: true`, `retryable: true` and `retryAfterMs`. New exports:

- `isTransientMCPNegotiationFailure()`, which matches without `instanceof`;
- `MCPNegotiationTransportError` (`code: 'MCP_NEGOTIATION_TRANSPORT_FAILED'`), carried as a failed task result's `errorInstance`, and thrown by MCP endpoint discovery when the registered URL answered that way, instead of the "None responded to MCP protocol" error;
- `isMCPNegotiationTransportError()` and `MCP_NEGOTIATION_TRANSPORT_ERROR_CODE`.
