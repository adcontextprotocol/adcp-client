---
'@adcp/sdk': patch
---

Raise the `ws` floor to `^8.23.0` for GHSA-37g9-w4hg-h9qr, a high-severity memory-exhaustion denial of service: a `ws` server below 8.23.0 answers every ping with an automatic pong and queues them without bound, so a peer that pings faster than the socket drains can exhaust the process's memory.

Unlike most of this package's dependency pins, **this one reaches adopters**. `ws` is a direct production dependency of `@adcp/sdk`, not a transitive one, and it backs the Socket Mode WebSocket transport (`src/lib/server/socket-mode/`). Any adopter running an AdCP server over Socket Mode on `ws` 8.0.0–8.22.x is exposed. The declared range moves from `^8.21.3` to `^8.23.0`, so installing this release resolves `ws` to a patched version — including for adopters whose own lockfile had pinned 8.21.x, who would otherwise have stayed on the vulnerable line. A matching `overrides` entry keeps any future transitive copy on the patched line too.

No API or behaviour change: `ws` 8.23.x is the same major, and the SDK's Node floor (`^20.19.0 || >=22.12.0`) is well above `ws`'s (`>=10`).
