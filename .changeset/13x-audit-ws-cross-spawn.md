---
'@adcp/sdk': patch
---

Patch audited dependencies on the 13.x line. The runtime `ws` range moves from `^8.21.0` to `^8.23.0` to pick up the fix for GHSA-37g9-w4hg-h9qr (memory exhaustion via unbounded automatic pong responses). The lockfile picks up patched in-range releases of `cross-spawn` 7.1.2 (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f, reached through `@modelcontextprotocol/client`), `semver` 7.8.6, `hono` 4.13.27 and `@hono/node-server` 1.19.20. Development-only tooling moves too: the `minimatch` override goes from `^10.2.1` to `^11.0.8` and `tar` from `^7.5.21` to `^7.5.24`. No public API changes.
