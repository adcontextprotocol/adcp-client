---
'@adcp/sdk': minor
---

Release SDK 17 as stable on the signed AdCP 3.3.0 GA bundle. See `docs/releases/17.0.0.md`.

The SDK now pins `ADCP_VERSION` to `3.3.0` (tag commit 77d5bcd58053, sha256 4592b26a4467..., cosign-verified against the AdCP `release.yml` workflow at 90c34432d990), ships the 3.3.0 schema and compliance bundles in place of 3.3.0-rc.3, and negotiates the release-precision `3.3` wire version. Public types, Zod schemas, tool metadata and agent docs are regenerated from the GA bundle. `COMPATIBLE_ADCP_VERSIONS` keeps every supported 3.0.x, 3.1.x and 3.2.x GA patch and adds `3.3.0` and `3.3`; it no longer advertises any 3.3 prerelease. Callers pinned to `3.3.0-rc.3` or `3.3-rc.3` should switch to `3.3.0` or `3.3`; the old pin now fails with a configuration error. The stable AdCP 3.2.8, 3.1.31 and 3.0.25 bundles stay packaged.

AdCP 3.3.0 adds 657 `maxItems`/`maxLength` bounds on experimental and new-in-3.3 fields (adcontextprotocol/adcp#8512), which the Zod schemas and JSON Schema validation now enforce. Where a bounded array also has a minimum length, its generated type changes from a non-empty tuple to a plain array. The two `targeting_kvs` list bounds on the context-match responses are deferred upstream until SDK 17.0.1, so 17.0.0 validates that list without a length limit; the 255-character `key` and `value` bounds apply. The proposal-terms review table accepts the 3.3.0 bundle (its commercial-term annotations match rc.3), and the canonical storyboard fixtures and reporting-subscription vectors are rebound to the v3.3.0 tag with unchanged bytes.

npm dist-tags: `latest` and `adcp-3.3` point at 17.x (`adcp-3.3` is added by hand after publish); `adcp-3.2` stays on the 16.7.x maintenance line, `adcp-3.1` on 13.x and `adcp-3.0` on 7.11.x.
