---
'@adcp/sdk': minor
---

Reporting consumer: never report a period the seller did not answer for as missing.

`reconcileReporting` posted `obligation_missing` for any expected period with no matching obligation, even when that period lay outside the horizon the seller answered for. A seller built on this SDK answers a request without `period` for only the 24 hours ending at `ledger_as_of`, while a status is owed only after `expected_at` plus the recovery window. For a daily feed with a recovery window of 24 hours or more, the buyer therefore accused the seller of a missing obligation for a period it had published.

An expected period with no matching obligation is now reported missing only when it intersects the horizon the seller echoed in `scope.period_start`/`period_end`, the horizon within which both SDK ledgers list every obligation. A period wholly outside it is left out of `missingExpectedPeriods`, keeps the result nondefinitive, and its planned `obligation_missing` comes back `suppressed: 'outside_answered_scope'`, a new arm of the exported `ReportingConsumerStatusPlanV1['suppressed']` union. An adopter switching exhaustively over that union needs a case for it. To have such a period judged, pass a `request.period` that spans it. Requests and seller behaviour are unchanged.
