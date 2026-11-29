---
'@adcp/sdk': minor
---

Reporting consumer: ask the seller about the periods being reconciled.

When `request.period` is omitted, `reconcileReporting` now requests the span of `expectedPeriods` (earliest start to latest end) instead of the seller's default horizon. The SDK's own ledger answers an unbounded request for only the 24 hours ending at `ledger_as_of`, while a status is owed only after `expected_at` plus the recovery window. For a daily feed with a recovery window of 24 hours or more, every overdue period was therefore outside the answer: the buyer posted `obligation_missing` for a period the seller had published and never read the revision. An explicit `request.period` is sent unchanged. `createReliableReportingConsumerV1` uses the same request for its incremental change walk, and skips the walk for a full reconcile when the derived period moves.

An expected period with no matching obligation is now reported missing only when it lies wholly inside the horizon the seller echoed in `scope.period_start`/`period_end`. Outside it, the period is left out of `missingExpectedPeriods`, keeps the result nondefinitive, and its planned `obligation_missing` comes back `suppressed: 'outside_answered_scope'`, a new arm of the exported `ReportingConsumerStatusPlanV1['suppressed']` union. An adopter switching exhaustively over that union needs a case for it.
