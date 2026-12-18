---
'@adcp/sdk': patch
---

Keep each continuously registered account's polling turn when the reporting roster refreshes. Share bounded first reads between subdaily pacing and other reports, and resume after the newest pacing revision when it took the last turn. Overdue reports can catch up without increasing the read budget.
