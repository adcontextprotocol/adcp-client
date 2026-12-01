---
'@adcp/sdk': patch
---

Internal dependency security maintenance; no API or behavior change. `package.json` `overrides` pins `cross-spawn` to `^7.1.0` (lockfile 7.0.6 → 7.1.2) for GHSA-ghv9-86vm-4v8m, a critical command-injection advisory published on 2026-12-01 that was failing the CI Security Audit lane on every pull request. `cross-spawn` is reached only transitively, through `@modelcontextprotocol/client`, `@modelcontextprotocol/sdk` and `eslint`; npm `overrides` do not propagate to consumers, so an adopter's own tree is unchanged by this and picks up a fixed `cross-spawn` when those packages bump theirs or when the adopter pins it themselves. `scripts/security-audit.mjs` also drops its accepted entry for GHSA-fc5q-39xc-vjpf (picomatch ReDoS), which no longer appears in `npm audit` at any severity and which the script had begun flagging as stale; the accepted set is now empty.
