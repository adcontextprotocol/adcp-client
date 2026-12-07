---
'@adcp/sdk': patch
---

A buyer configured with `signing.profile: 'web-bot-auth'` but negotiated below AdCP 3.3 now fails signed calls with "Web Bot Auth request signing requires AdCP 3.3; this agent was negotiated at 3.2" (naming the actual release) instead of "Seller did not advertise the Web Bot Auth request signing profile". A seller projects `get_adcp_capabilities` to the release it serves, so below 3.3 it omits `request_signing.profiles` whatever it supports. The signing fetch checks the release before the advertisement, on both the operation path and the webhook-authentication path. The release is the one the seller served capabilities at (now recorded as `servedVersion` on the cached capability entry), or the endpoint's pinned version, whichever is below 3.3. The "did not advertise" error is kept for a 3.3 seller that really omits the profile. Default RFC 9421 signing is unaffected.
