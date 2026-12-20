---
'@adcp/sdk': patch
---

fix(runner): grade sandbox-provisioning storyboards not applicable when the agent declares `account.sandbox: false`

A seller that declares `account.sandbox: false` in `get_adcp_capabilities` has no sandbox accounts and correctly refuses sandbox provisioning. The storyboard runner still ran storyboards that need one and graded the refusal as a failure (for example `notification_config_lifecycle`, `notification_config_event_scope`, `notification_config_rejections`, `read_tool_idempotency`, `stale_response_advisory`, and the media-buy `invalid_transitions`, `creative_fate_after_cancellation` and `measurement_terms_rejected` scenarios).

For such an agent the runner now grades them `not_applicable` with a reason naming the declaration and the step or fixture that needs a sandbox account, and never sends the request. A storyboard needs a sandbox account when its `fixtures.accounts[]` declare `sandbox: true` (the whole storyboard), or when a phase has a step whose authored request carries `sandbox: true` (`sync_accounts.accounts[]`, `account`, the `list_accounts` / `request_account` filter) or calls `comply_test_controller`; that phase and every later phase are skipped, and when every phase is skipped the storyboard is. Compliance bundle rollups count these as not applicable rather than missing coverage, on the same AdCP versions as other capability gates.

Agents that declare `account.sandbox: true`, or do not declare it, run exactly as before.
