---
'@adcp/sdk': patch
---

Internal dependency security maintenance; no API or behavior change and no change to the published package. The lockfile moves `es-toolkit` from 1.51.0 to 1.54.0 (in range of the `^1.46.0` its parents declare) for GHSA-mc5p-3gj7-h877, a high advisory against `es-toolkit >=1.26.0 <1.53.1` (`compat` `template` compiles attacker-controlled options into executable source) that was failing the CI Security Audit lane on every pull request. `es-toolkit` is a devDependency reached only through `@commitlint/cli` (`@commitlint/load`, `@commitlint/resolve-extends`, `@commitlint/ensure`); `npm ls es-toolkit --omit=dev` is empty, so `@adcp/sdk` neither ships nor depends on it and adopters are unaffected.
