---
'@adcp/sdk': minor
---

`adcp storyboard run` can now grade a run against a list of known failures. `--expected-failures FILE` exits 0 when exactly the listed steps fail, and 3 when another step fails or a listed one does not. `--min-passed N` exits 3 when fewer than N steps pass. Library callers get the same comparison from `evaluateExpectedFailures` and `parseExpectedFailures` in `@adcp/sdk/testing`. Runs without these flags behave as before. The approach comes from the Prebid Sales Agent's storyboard suite.
