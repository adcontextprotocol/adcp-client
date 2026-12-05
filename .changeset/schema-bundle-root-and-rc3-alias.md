---
'@adcp/sdk': minor
---

Export the schema-bundle directory resolver (#3855): `getSchemaBundleRoot(version)`, `resolveBundleKey(version)` and `hasSchemaBundle(version)` from `@adcp/sdk` and `@adcp/sdk/version`. GA bundles live under release precision (`schemas-data/3.3`) while prereleases used the full version, so `schemas-data/${ADCP_VERSION}` stopped resolving at 3.3.0; the migration guide now says so.

Sellers accept `3.3-rc.3` as a wire alias for `3.3` until SDK 18.0 (adcontextprotocol/adcp#9223). The rc.3 to 3.3.0 schema delta only adds `maxItems` / `maxLength` bounds, so a server that serves 3.3 validates and dispatches an rc.3-pinned request as 3.3, echoes `3.3-rc.3` in the response, and lists the alias after `3.3` in `get_adcp_capabilities` `supported_versions`. With no configured `supported_versions`, a GA server now advertises the bundled window it serves so the alias is discoverable. New: `ADCP_WIRE_VERSION_ALIASES`, `resolveAdcpWireVersionAlias()`, and the `wireVersionAliases: false` server option to refuse aliases.
