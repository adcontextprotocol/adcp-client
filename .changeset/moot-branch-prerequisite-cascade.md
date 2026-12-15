---
'@adcp/sdk': patch
---

Storyboard runner: a step skipped with `prerequisite_failed` inside a moot `any_of` branch now regrades to `peer_branch_taken` with the rest of that branch. When a peer branch contributes the branch-set flag, the non-taken branch's failed head step was already regraded, but the later steps it cascade-skipped kept `prerequisite_failed`, so `comply` counted them as a coverage gap and graded the storyboard `partial` (for example `account_requests` on a seller that resolves `request_account` directly). Only skips cascaded from a failed stateful step of the same moot phase regrade; a cascade from an earlier phase, or after a failure that still counts, keeps its grade. Fixes #3942.
