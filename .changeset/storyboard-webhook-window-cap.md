---
'@adcp/sdk': minor
---

Storyboard runs can cap webhook observation windows. Set `maxWebhookWindowSeconds` on `runStoryboard`, `runStoryboardStep` or `comply()` options, or pass `adcp storyboard run --max-webhook-window-seconds <seconds>`, and every `expect_webhook*` step waits `min(step window, cap)` instead of its full window. This shortens local and CI runs against agents that deliver within seconds; for example, a 90-second retry window capped at 5 seconds ends after 5. Without the option, every step keeps its storyboard window, as before.

A capped run can't be mistaken for a full one. `StoryboardResult.max_webhook_window_seconds` and `ComplianceResult.max_webhook_window_seconds` record the cap, each step the cap shortened carries `webhook_window_capped: { declared_seconds, applied_seconds }`, and the CLI's text output says the windows were capped. A capped `comply()` run omits `bundle_results`, as a targeted run does, because its webhook steps didn't observe the full windows that hosted grading and certification use. A cap that isn't a positive, finite number of seconds throws `ConfigurationError` (the CLI exits 2) before the agent is contacted.
