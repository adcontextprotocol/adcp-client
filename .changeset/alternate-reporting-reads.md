---
'@adcp/sdk': minor
---

Reporting buyers now alternate reads between the newest and the oldest revisions still waiting to be consumed, so a fresh report is read in the next bounded run instead of waiting behind the backlog. This is the default for every feed and replaces the jump that only the newest pacing report had. The oldest side reads overdue revisions before ones not yet due, which stops a backlog from stalling behind them. See "Read order" in `docs/guides/REPORTING-RECONCILIATION.md`.

`reconcileReporting` now returns `revisionReadAfter`, `revisionReadNewest` and `revisionReadNewestNext`, and accepts the last two as options. Pass all three into the next call.

If you supply your own `revisionReadStateStore`, it must save and return the whole state object. A store that keeps only the fields it knows starts every run on the oldest side, so a run with time for only one read never reaches the newest revision.
