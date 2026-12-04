---
'@adcp/sdk': patch
---

CI security-gate maintenance; no change to the published package. Two further high node-tar advisories published on 2026-12-02 (GHSA-xm6h-2993-3ch9 and GHSA-9hmx-4f52-v64x) are added to the accepted set in `scripts/security-audit.mjs`, bringing it to eighteen. Both are `tar <8.0.0`, so no 7.x release fixes them and the existing `devDependencies.tar` pin at `^7.5.24` — the newest 7.x published — cannot clear them; the only fix is tar 8.x, which requires Node >=22 while this package still supports `^20.19.0`.

`tar` is a devDependency reached only by `scripts/sync-schemas.ts`, is absent from the production and published tree, and is neither shipped nor depended on by `@adcp/sdk`, so adopters are unaffected. The entries stay package-scoped to `tar` and are refused if the advisory ever reaches the production tree. They are removed, and `tar` bumped to `^8.0.2`, when Node 20 support is dropped.
