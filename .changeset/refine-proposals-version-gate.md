---
'@adcp/sdk': patch
---

`createAdcpServer` no longer dispatches `refine_proposals` to a caller pinned to AdCP 3.0 or 3.1. Those releases do not define the tool, so the call is now refused with `VERSION_UNSUPPORTED` before the handler runs, as `request_proposals` and the other 3.2 lifecycle tools already were. `tools/list` on the legacy and the 2026-07-28 MCP transports no longer lists `refine_proposals` at those pins, and `get_adcp_capabilities` at 3.0 or 3.1 no longer counts it as a served media-buy tool. Callers at 3.2 and later are unaffected.
