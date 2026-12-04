---
'@adcp/sdk': patch
---

Dependency security maintenance and a registry type sync on the SDK 16 line; no API or behavior change.

- `dependencies.ws` moves `^8.21.3` → `^8.23.0` (lockfile 8.21.3 → 8.23.1) for GHSA-37g9-w4hg-h9qr, a high memory-exhaustion advisory in the ws server's automatic pong handling. `ws` backs the Socket Mode transport and is a direct production dependency, so the raised floor is what moves adopters; an `overrides` entry guards any future transitive copy.
- `overrides` pins `cross-spawn` to `^7.1.0` (lockfile 7.0.6 → 7.1.2) for GHSA-ghv9-86vm-4v8m (critical) and GHSA-m6qr-m48x-3xhh (high). It is reached only transitively, through the MCP SDK packages and `eslint`; npm `overrides` do not propagate to consumers.
- `devDependencies.tar` moves `^7.5.22` → `^7.5.24` (lockfile 7.5.22 → 7.5.24) for GHSA-ph3c-p786-j4rp. The remaining node-tar advisories are fixed only in tar 8, which requires Node >=22; `tar` is dev-only and absent from the published tree, so `scripts/security-audit.mjs` accepts them, scoped to `tar` and to the dev tree, until Node 20 support is dropped (backported from main).
- `src/lib/registry/types.generated.ts` and `schemas/registry/registry.yaml` are regenerated from the published registry OpenAPI, adding the `refreshBrandJson` operation (`POST /api/brands/{domain}/refresh`).
