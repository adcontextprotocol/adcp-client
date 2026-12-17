---
'@adcp/sdk': patch
---

Fix concurrent webhook verification failures when a cached JWKS expires or a signing key rotates. Verifiers that need fresh keys now wait for the same refresh. With `failClosed` enabled, a failed refresh still rejects verification.
