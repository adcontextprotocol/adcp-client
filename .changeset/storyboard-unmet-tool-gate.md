---
'@adcp/sdk': patch
---

Do not fail a storyboard with `no_executed_steps` when every required step is out of scope, including steps skipped because an explicit `requires_tool` gate was unmet. Missing tasks without an unmet gate still count as coverage gaps.
