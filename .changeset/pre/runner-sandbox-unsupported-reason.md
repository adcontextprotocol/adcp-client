---
'@adcp/sdk': patch
---

fix(runner): report sandbox skips as `sandbox_unsupported` and count skipped tracks in the summary

Storyboards and phases the runner grades not applicable because the agent declares `account.sandbox: false` now carry the detailed skip reason `sandbox_unsupported` instead of `capability_unsupported` (root gate) or `not_applicable` (phase gate). It maps to the canonical `not_applicable`, exactly like `capability_unsupported`, and bundle rollups and verdict explanations treat it the same way. The human detail text is unchanged, and authored capability predicates keep `capability_unsupported`.

The compliance summary headline now also counts the tracks that did not run, with the reason when one dominates: `1 passing, 1 partial, 6 not applicable (the agent declares no sandbox accounts)` instead of `1 passing, 1 partial`. The summary gains `tracks_not_applicable` and `tracks_skipped_by_reason` when any track was skipped, and `skipped_tracks[]` entries gain `skip_reason` and name the cause in `reason`. Existing fields are unchanged.
