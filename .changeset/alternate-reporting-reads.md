---
'@adcp/sdk': minor
---

Reporting buyers now alternate reads between the newest revision still waiting to be consumed and a fixed cycle of older work, so a fresh report is read in the next bounded run instead of waiting behind the backlog. The older side takes turns in this order: backlog, backlog, unreadable retry, backlog, overdue backlog, integrity re-check. Unreadable retries, integrity re-checks and overdue reports therefore keep making progress while new reports arrive. This is the default for every feed and replaces the jump that only the newest pacing report had. See "Read order" in `docs/guides/REPORTING-RECONCILIATION.md`.

`reconcileReporting` now returns `revisionReadAfter`, `revisionReadNewest` and `revisionReadRotation`, and accepts the last two as options. Pass all three into the next call. `ReportingRevisionReadStateV1` gains the two optional fields.

If you supply your own `revisionReadStateStore`, it must save and return the whole state object. A store that keeps only the fields it knows starts every run on the same backlog turn, so a run with time for only one read never reaches the newest revision, an unreadable retry or a re-check.
