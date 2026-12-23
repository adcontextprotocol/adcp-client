---
'@adcp/sdk': minor
---

feat(client): keep the transport failure cause on failed task results

Node's `fetch` reports every transport failure as `fetch failed` and puts the real reason in `error.cause`, which failed task results dropped. A failed `TaskResult` now carries an optional `transportCause` (`{ classification, code, name? }`) read from the error's `cause` chain, including the per-address errors of a dual-stack connect's `AggregateError`: a coarse `classification` and the system or undici `code` (`ENOTFOUND`, `CERT_HAS_EXPIRED`, `UND_ERR_CONNECT_TIMEOUT`, ...). `dns`, `tls`, `connect_timeout`, `connection_refused` and `network` mean the request was not delivered; `connection_reset` and `timeout` mean it may have been, so retry a mutation only with the same idempotency key. It holds identifiers only, never the cause's message. The failed `status_change` activity carries the same value as `payload.transport_cause`, and `AgentCollection` results set it too.

The new `describeTransportErrorCause(error)` export gives the same description for an error you catch yourself. MCP keeps the cause where it used to lose it: when the SSE fallback fails without an HTTP answer, its error now has the StreamableHTTP transport failure as `cause`, and the `Failed to discover MCP endpoint` error has the registered URL's transport failure as `cause`. Messages are unchanged.
