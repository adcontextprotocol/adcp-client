---
'@adcp/sdk': patch
---

Bundle the AdCP 3.1.34 compliance cache (was 3.1.30) so the `adcp-3.1` line ships the current 3.1 storyboards (#3941). Backports the storyboard-runner support those storyboards need: protocol-authored validation-only steps (no `task`) load and report a `fixture_unavailable` coverage gap without dispatching, root `requires_all_capabilities` gates are enforced (AND-composed with `requires_capability`, fail-closed without a raw capabilities payload), and phase `skip_if` guards evaluate accumulated `context.*` values at the phase boundary. Expressions outside the closed `skip_if` grammar keep the previous behavior (the phase runs).
