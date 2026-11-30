---
'@adcp/sdk': minor
---

Reporting consumer: pick each obligation's current revision by its own finality, and tell the reader which obligation it is reading for.

A seller can owe a provisional (snapshot) obligation and an official obligation for the same account, report, media buys and period. Revisions do not name their obligation, so `reconcileReporting` joined both obligations to every revision in the slice. Once the official revision existed it became the snapshot obligation's current revision too, failed that generation's finality check (`EXPECTED_FINALITY_POLICY_MISMATCH`), and the buyer posted `revision_missing` for the snapshot obligation, superseding its earlier `received`. Both obligations were also marked `ASSOCIATED_HISTORY_INCOMPLETE`, because the seller counts each obligation's own revisions.

When obligations at different `required_finality` share a slice, each now chooses among the revisions at its own finality (`core/reporting-obligation.json`: `complete` requires "a published revision at required_finality"). The snapshot obligation keeps its snapshot revision and its `received`; the official obligation reads the official one. A revision materialized for an obligation stays its candidate, a predecessor attributed to the sibling is not reported missing, and `revision_count` matches whether the seller counts the obligation's own revisions or the whole slice. `reconcileReportingCoreV1`, which threw `Core reporting revision history is incomplete or ambiguous` for the same ledger, joins revisions the same way. A slice with one obligation, or whose obligations share one finality, behaves exactly as before.

`client.getMediaBuyDelivery` now receives `options.reportingObligation` (`{ reportingObligationId, deliveryConfigId, deliveryConfigVersion }`, type `ReportingRevisionReadObligation`) on every exact-revision read, so a client serving several obligations no longer has to infer which one a revision belongs to. It is local context and the wire request is unchanged; existing readers that ignore it need no change.
