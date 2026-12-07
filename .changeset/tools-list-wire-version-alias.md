---
'@adcp/sdk': patch
---

MCP `tools/list` now resolves a wire-version alias the way a tool call does. A buyer pinned to `3.3-rc.3` already got 3.3-shaped tool calls, but `tools/list` treated the alias as an unknown prerelease and listed the server's default release (often 3.2) instead. Discovery on both the legacy and the 2026-07-28 MCP transports now lists the target release's tools and input schemas for an accepted alias. With `wireVersionAliases: false`, discovery leaves the alias as sent, like any unaccepted prerelease, while tool calls keep refusing it. The A2A agent card is not per-caller, so it is unchanged.
