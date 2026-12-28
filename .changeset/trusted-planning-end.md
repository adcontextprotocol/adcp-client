---
'@adcp/sdk': minor
'@adcp/reporting-storage': minor
---

Release the trusted exclusive planning end together as SDK 17.7 and reporting-storage 0.8. The release plan raises the storage peer range to SDK 17.7 when it versions the paired packages. The storage release requires every pending migration in order through 0018 before callers use `endConfigurationPlanning`; storage 0.3.7 does not support the capability and cannot be upgraded by applying 0018 alone.
