---
'@adcp/sdk': minor
---

Storyboards can find or open their own sandbox account, so sellers without a test controller can run them. The runner now supports the root `account_resolution` block and satisfies the `fixture_account_resolution_runner` requirement: it tries `seed`, `discover` (`list_accounts`) and `construct` (`sync_accounts`) in the authored order, then uses the seller's `account_id` in later requests.

These storyboards run under a sandbox account guard. The runner blocks any request that doesn't name a sandbox account the seller confirmed, stops when a response shows that the seller used another account, and keeps other accounts out of results. Runs with `disable_sandbox`, `sandbox: false` or routed `agents` report `requirement_unmet` for these storyboards.

`RunnerNotice` gains `subject` and the code `production_account_may_have_been_opened`. Storyboards that don't declare the requirement run as before.
