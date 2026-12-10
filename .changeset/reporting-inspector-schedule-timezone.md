---
'@adcp/sdk': patch
---

The reporting manifest inspector accepts report definitions whose `calendar.timezone_basis` is `schedule_timezone`, as AdCP 3.3 allows. Before, it refused them, and every manifest pinning one, with `REPORT_DEFINITION_INVALID`. A `timezone` beside `schedule_timezone` is still refused.
