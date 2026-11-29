---
'@adcp/sdk': minor
---

Reporting consumer: read a revision when the seller lists it, not at the consumer-status deadline.

`reconcileReporting` read a revision and posted its consumer status only once the period was overdue: `expected_at` plus `automated_recovery_window_seconds`. AdCP calls that sum the consumer-status deadline, the latest time a buyer may post a current status, not the earliest time it may read. With a recovery window of a day, a daily revision published right after its period ended was read a day late.

By default a revision the seller lists is now read on the first reconcile that sees it, and the `received` or `content_mismatch` that read earns is posted then, before the deadline. A later revision for the same period is read the same way and supersedes it. Everything else keeps its timing: `revision_missing` and `obligation_missing` are posted only at the deadline, and a read that fails before the deadline is retried on every reconcile and posted as `unreadable` only once the deadline passes. Periods past their deadline are read before early ones, so early reads never spend the read budget overdue periods need.

A `received` or `content_mismatch` can therefore post while its plan's `overdue` is `false`; read `postedConsumerStatuses` for what was posted. Its `statusAsOfFloor` is now the period end rather than `expected_at`, because `expected_at` binds only the two missing statuses. A not-yet-due plan for a listed revision can now also carry `consumption_unavailable`, `posting_unavailable` or `local_budget_exhausted`, where before it sat unsuppressed until its deadline. Pass the new `revisionReadTiming: 'at_deadline'` option to keep the previous timing.
