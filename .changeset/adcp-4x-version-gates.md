---
'@adcp/sdk': minor
---

Accept AdCP 4.x pins at the `refine_proposals` and version gates (adcontextprotocol/adcp#9344).

- `refine_proposals` accepts any release-precision `adcp_version` from AdCP 3.2 on. AdCP 3 is closed at 3.3, so `3.4` is still refused. A later major is accepted when its schema bundle defines `refine_proposals`, or when the SDK has no bundle for it and the seller's schema decides. Finalize, revise and the hold actions now work on a `4.0-beta.0` pin, for buyers, the server framework and the response verifier.
- `adcp_major_version` on a refinement request is the major of its `adcp_version`: 4 for a 4.x release, 3 for a 3.x one. The builder sets it, and a request whose two fields disagree is refused, as a seller refuses it with `VERSION_UNSUPPORTED`.
- `extend_hold`, `installment_changes` and `include_collections` are allowed on 3.3 and on a later release whose bundle still defines them.
- `scripts/sync-version.ts` handles AdCP 4.x prereleases and the 4.0 GA line. A `4.0.0-beta.N` pin keeps every 3.x GA release through 3.3 and advertises only its exact preview. `ADCP_MAJOR_VERSION` is now the major of the `ADCP_VERSION` pin, and the new `ADCP_FINAL_MINOR_BY_MAJOR` records that AdCP 3 ends at 3.3.
- New exported types: `Adcp4Version` and `ProposalRefinementMajorVersion`. `RefineProposalsRequest.adcp_major_version` widens from `3` to `3 | 4`.
