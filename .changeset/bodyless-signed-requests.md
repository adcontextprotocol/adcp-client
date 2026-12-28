---
'@adcp/sdk': patch
---

fix(signing): accept a signed request without a body that does not cover `content-digest`

With `covers_content_digest: 'required'`, or an `adcpVersion` of 3.2 or later, the request verifier refused every signature without `content-digest`, also on a request that has no body. The spec doesn't ask for a digest there, so a signed GET now verifies.

Everything that has a body still needs the digest, also when the body is only whitespace. The verifier also still refuses such a signature when it can't rule out a body: the headers announce one (a non-zero `Content-Length`, or any `Transfer-Encoding`), or `body` is `undefined` on a POST, PUT, PATCH or DELETE. So `verifySignatureAsAuthenticator` without raw-body capture stays as strict as it was. If you call `verifyRequestSignature` yourself, pass `undefined` rather than `''` when you don't have the raw bytes. Webhook signatures must cover `content-digest` with or without a body, as before.
