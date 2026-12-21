---
'@adcp/sdk': patch
---

Reserve 15 seconds of the reporting revision budget for batched empty-revision commits so validated reads can complete and advance the changes checkpoint. Measure transport diagnostic durations with a monotonic clock so streamed response timing remains accurate across wall-clock adjustments.
