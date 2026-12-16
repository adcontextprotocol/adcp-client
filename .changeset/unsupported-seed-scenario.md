---
"@adcp/sdk": patch
---

Expose the seed scenario that blocked a fixture batch as `unsupported_seed_scenario` on the storyboard skip and projected compliance steps. This lets graders identify the cause even when the batch includes several fixture types.
