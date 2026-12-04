---
'@adcp/sdk': patch
---

Build tooling only; no runtime or API change. `scripts/sync-version.ts` could not accept a stable AdCP `3.3.0` pin: `buildCompatibleVersions` had a branch per GA minor line and none matched 3.3, so the version fell through to `ADCP_VERSION "3.3.0" is outside the 3.0.x range this script enumerates`. That blocked the AdCP-side "Generate TypeScript SDK" check and would have blocked the SDK 17 GA pin.

The three near-identical GA branches are replaced by one enumeration derived from a `GA_MINOR_LINES` table, so adding a stable minor line is one row rather than another copied branch. A `3.3.0` pin now advertises the full 3.0, 3.1 and 3.2 GA lines, `3.3.0` and the release-precision `3.3` alias, and a later `3.3.x` pin enumerates its own line up to that patch. What an existing 3.0.x, 3.1.x or 3.2.x pin advertises is byte-for-byte unchanged, including the withdrawn `3.2.0` never being advertised, and a minor absent from the table still fails closed rather than inheriting another line's compatibility semantics.
