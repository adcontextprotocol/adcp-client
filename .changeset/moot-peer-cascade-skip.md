---
'@adcp/sdk': patch
---

Re-grade a step cascade-skipped as `prerequisite_failed` inside a moot `any_of` branch-set peer as `peer_branch_taken`, so a storyboard no longer grades `partial` when the agent took the other branch (#3942).
