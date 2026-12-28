---
'@adcp/sdk': patch
---

fix(signing): accept a signed request without a body that does not cover `content-digest`

With `covers_content_digest: 'required'`, or an `adcpVersion` of 3.2 or later, the request verifier refused every signature without `content-digest`, also on a request that has no body. The spec doesn't ask for a digest there, so a signed GET now verifies.

Everything that has a body still needs the digest, also when the body is only whitespace. So does a request whose body the verifier can't see: the headers announce one (a non-zero `Content-Length`, or any `Transfer-Encoding`), an HTTP/2 stream carries data that nobody captured, or `body` is `undefined` on any method but GET, HEAD and OPTIONS. That keeps `verifySignatureAsAuthenticator` and `createExpressVerifier` as strict as they were when the raw body wasn't captured. Webhook signatures must cover `content-digest` with or without a body, as before.

If you call `verifyRequestSignature` yourself, pass `''` only for a request you know has no body, and `undefined` when you don't have the raw bytes. Set the new `bodyUncaptured: true` when you know there was a body you didn't capture.
