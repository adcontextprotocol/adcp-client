---
'@adcp/sdk': patch
---

Name the fitting and non-fitting packages when `sync_creatives` projection refuses a creative whose explicit assignments span packages of different sizes. Explicit assignments stay all-or-nothing, so the creative is still refused, but `CreativeFormatProjectionError.details` now carries `fitting_package_ids` and `non_fitting_package_ids` (also on `fitCreativeToPackages` refusals) and the message repeats them, so a caller can re-sync with only the packages the creative fits. `CreativeFormatProjectionError` also exposes its `reason` without the operation prefix. Library syncs (no assignments) are unchanged.
