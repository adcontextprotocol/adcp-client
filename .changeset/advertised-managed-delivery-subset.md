---
'@adcp/reporting-storage': patch
---

Allow managed-delivery runtimes to retain a larger internal offering registry while advertising a bounded buyer-visible subset. Bound notification-activity recovery by its limit and abort signal, claim each activity at most once per pass, forward the limit to webhook recovery, and skip that pass when already aborted.
