---
'@adcp/sdk': patch
---

When `requires: [controller]` is unmet at storyboard scope, the runner now emits `requirement_unmet` instead of `missing_test_controller`.
External consumers and dashboards should check `RunnerSkipResult.requirement` for `controller` to identify these skips.
