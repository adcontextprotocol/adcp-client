---
'@adcp/sdk': minor
---

fix(runner): grade anonymous auth refusals as not graded (`needs_credentials`)

An agent that answers anonymous discovery (`get_adcp_capabilities`) but refuses every other tool with HTTP 401/403 used to come out of an anonymous compliance run as authoritatively failing: run-level `auth_required` only fires when discovery itself is refused, so each refusal was graded as a step failure, or as `controller_seeding_failed` for `comply_test_controller` seed calls.

On a run that carries no credentials (no `auth`, no per-agent `auth`, no credential header), a call to a non-discovery tool that the agent refuses as unauthenticated (HTTP 401 or 403, or an `AUTH_REQUIRED`, `AUTH_MISSING` or `AUTH_INVALID` error) is now skipped with the detailed reason `needs_credentials`. It maps to the canonical `requirement_unmet` with `skip.requirement: 'credentials'`, so it never reads as a pass or as not applicable. Refused seed calls cascade the gated phases with `needs_credentials` instead of `controller_seeding_failed`, and steps that depended on a refused call skip the same way. Any other status, a 500 or a 429 for example, is still a failure, and a run that does carry credentials still fails on a 401/403. The classifier matches the hosted registry's (adcontextprotocol/adcp#9701).

When any step was skipped this way, the result carries a `needs_credentials` notice. When no protected call was served at all and no step genuinely failed, `comply()` reports `overall_status: 'auth_required'` with the new `not_graded_reason: 'needs_credentials'` and a "Not graded: the agent refused N call(s) made without credentials" headline. When the agent served some protected calls, the run keeps its grade and the headline ends with "; N step(s) not graded (needs credentials)".

Step results now record the transport's HTTP status as `http_status` (and `response_record.status`) when the transport reports one, including on the `TestStepResult` projection under `tracks[].scenarios[].steps[]`. A failed `TaskResult` gains `httpStatus`, read from `StreamableHTTPError.code` on MCP and the A2A SDK's `Status: <n>` error. All new fields are optional and additive.
