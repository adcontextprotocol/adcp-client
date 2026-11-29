---
'@adcp/sdk': minor
'@adcp/reporting-storage': minor
---

Reporting: an unbounded `get_reporting_status` read answers the seller's status retention, and the consumer never reports a period the seller did not answer for as missing.

**Seller.** A `get_reporting_status` request without `period` was answered for the 24 hours ending at `ledger_as_of`, and the PostgreSQL store listed only obligations in that window. A status is owed only after `expected_at` plus the recovery window, so for a daily feed with a recovery window of 24 hours or more a buyer that sent no period never saw an overdue period: it posted `obligation_missing` for a period the seller had published and never read the revision. The read now answers the way the Python SDK does:

- every retained closed obligation and consumer status is listed, with no period filter;
- `scope.period_start` is the latest per-generation retention boundary (`ledger_as_of` minus `statusRetentionDays`, or the generation's activation when later), and `scope.period_end` is `ledger_as_of`;
- health, coverage and generations are evaluated over `ledger_as_of` minus `statusRetentionDays` through `ledger_as_of`.

`createReliableReportingService` and the managed delivery runtime pass their advertised `statusRetentionDays` to the status handler. `createReportingStatusHandler(store, { statusRetentionDays })` accepts it directly (1 to 36500) and defaults to `DEFAULT_REPORTING_STATUS_RETENTION_DAYS` (400). `reportingLedgerStatusRetainedFromV1` computes the echoed start. A request that names a period is answered as before.

Unbounded reads are larger, and a missing obligation anywhere in the retention now fails them as `HISTORY_UNAVAILABLE`, not only one in the last day. The PostgreSQL store refuses a snapshot over 10,000 obligations or 8 MiB, so accounts with many configurations or sub-daily periods should name a `period`.

**Consumer.** An expected period with no matching obligation is reported missing only when it lies wholly inside the horizon the seller echoed in `scope.period_start`/`period_end`. Outside it, the period is left out of `missingExpectedPeriods`, keeps the result nondefinitive, and its planned `obligation_missing` comes back `suppressed: 'outside_answered_scope'`, a new arm of the exported `ReportingConsumerStatusPlanV1['suppressed']` union. An adopter switching exhaustively over that union needs a case for it. The consumer's requests are unchanged.
