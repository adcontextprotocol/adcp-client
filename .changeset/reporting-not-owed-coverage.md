---
'@adcp/sdk': patch
---

Reliable Reporting: accept period-bound `not_owed` evidence with `outside_flight` for frozen media-buy and package constituents. A not-owed constituent settles coverage without a row, measured zero, control total, or data-through watermark; full all-not-owed batches remain distinct from explicit zero. Revision coverage and buyer reconciliation preserve the classification while Official revisions remain immutable. This implements option A of adcp-client#3911 and does not repair days already Official before a flight extension.
