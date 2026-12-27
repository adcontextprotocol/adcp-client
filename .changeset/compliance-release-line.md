---
'@adcp/sdk': patch
---

fix: find compliance storyboards by release line

`loadComplianceIndex({ version: '3.3' })` failed with "Compliance cache not found", because only the exact version of the packaged bundle worked. A caller that pinned `'3.3.7'` broke each time the package moved to a newer patch.

A compliance version is now resolved the way a schema version already is, in every function that takes one and in `--compliance-version`:

- a release line (`'3.3'`) selects the bundle the package ships for it
- so does a patch the package doesn't ship (`'3.3.0'` when it ships 3.3.7), because patches don't change the wire
- a prerelease at release precision (`'4.0-beta.1'`) selects `4.0.0-beta.1`. A bare `'4.0'` does not select a prerelease

When nothing matches, the error lists the versions the package ships. `adcp fuzz --schema-version` takes `4.0-beta.1` too.
