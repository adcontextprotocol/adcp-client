---
"@adcp/sdk": patch
---

Registry types: regenerated from the live AgenticAdvertising.org registry OpenAPI. Agent compliance details now carry `runner_capabilities` (whether the hosted runner attached a webhook receiver, and which test-kit contracts it configured), and each track summary carries `has_runner_gap_skip`, which marks steps the hosted runner could not exercise. Both are additive.
