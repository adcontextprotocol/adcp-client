---
'@adcp/sdk': patch
---

The `slow-response` compliance warning no longer fires because a step sent many requests. Replay-window and rate-abuse request-signing vectors, the rate-limit trip probe and product-page collection now record `request_count` and `max_request_duration_ms` on the step result, and a step with more than one request is judged by its slowest request instead of its total duration. Single-request steps are unchanged.
