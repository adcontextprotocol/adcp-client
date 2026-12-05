---
'@adcp/sdk': minor
---

Export the schema-bundle directory resolver (#3855): `getSchemaBundleRoot(version)`, `resolveBundleKey(version)` and `hasSchemaBundle(version)` from `@adcp/sdk` and `@adcp/sdk/version`. GA bundles live under release precision (`schemas-data/3.3`), while prereleases used the full version, so `schemas-data/${ADCP_VERSION}` stopped resolving at 3.3.0. The migration guide now says so.

Sellers accept `3.3-rc.3` as a wire alias for `3.3` until SDK 18.0 (adcontextprotocol/adcp#9223). The rc.3 to 3.3.0 schema delta only adds `maxItems` / `maxLength` bounds, so a server that serves 3.3 validates and dispatches an rc.3-pinned request as 3.3 and echoes `3.3-rc.3` in the tool call's response. That covers every registered tool, `customTools` included. A configured `supported_versions` that lists `3.3` gains the alias in `get_adcp_capabilities`. A server with no configured list advertises exactly what it did before. The new `wireVersionAliases: false` server option refuses the alias and removes only the alias.

Known limit: MCP `tasks/result` and webhook deliveries for a task created under the alias echo `3.3`.
