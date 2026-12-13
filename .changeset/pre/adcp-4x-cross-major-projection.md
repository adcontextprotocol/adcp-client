---
'@adcp/sdk': minor
---

Project between AdCP 4.x and 3.x (adcontextprotocol/adcp#9223).

- `translationSteps()` crosses majors. A 4.x release steps down to the final AdCP 3 minor, 3.3, and on through 3.2 and 3.1, so every converter (`convertRequest`, `convertResponse`, `upgradeRequest`, `downgradeResponse`, `projectResponseForRelease`) works across the major. A seller pinned to 4.x answers a 3.1 buyer with a 3.1-shaped response instead of leaking 3.2+ and 4.x fields such as `overlay_support`.
- `negotiateAdcpRelease()` and the creative format wire mode let a 4.x client negotiate the highest 3.x line a 3.x-only seller lists, or its served 3.x echo. The request goes out at that release with `adcp_major_version: 3`, and the response is converted back to the client's shape.
- New rename hook: `registerReleaseRenameMap()` / `unregisterReleaseRenameMap()` from `@adcp/sdk/adapters/version` register declarative field renames for a step (`4.0` to `3.3`, say). The chain applies them before the schema projection on the way down and undoes them on the way up, and reports each move as `version_fields_renamed` drift. The SDK registers no renames; the hook is for the spec's planned machine-readable rename map.
