---
'@adcp/sdk': patch
---

Raise the `ws` floor to `^8.23.2` for two high-severity denial-of-service advisories. In GHSA-rx28-c24h-x234, a peer that sends a message in fragments can make the other side hold far more memory than `maxPayload` allows. In GHSA-w7p6-25gg-jppr, a peer can crash the other side's process with carefully timed frames.

`ws` is a direct production dependency of `@adcp/sdk` and backs the Socket Mode WebSocket transport (`src/lib/server/socket-mode/`), so installing this release moves adopters to a patched version, including those whose own lockfile had pinned an earlier 8.x. The matching `overrides` entry moves with it.

No API or behaviour change: `ws` 8.23.x is the same major.
