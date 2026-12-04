# SDK 17 adoption

SDK 17.0.0 adopts the published AdCP `3.3.0` GA protocol bundle and publishes under `latest` and `adcp-3.3`. SDK 16 remains the maintained AdCP 3.2 line on `adcp-3.2`. The 17.0.0 betas and release candidates published under `beta` and `rc`; see the [SDK 17 release notes](../releases/17.0.0.md).

## Selected protocol bundle

- Release: [AdCP v3.3.0](https://github.com/adcontextprotocol/adcp/releases/tag/v3.3.0), published December 3, 2026. It replaces [v3.3.0-rc.3](https://github.com/adcontextprotocol/adcp/releases/tag/v3.3.0-rc.3) (commit `c5f39849d5be6d8521d089ba35fe7faaa1b68380`, bundle SHA-256 `9c0f4b2b61bee902931b68b581c979dab1620d718f5ca16fa0c30dc066520dd7`), which SDK 17.0.0 no longer packages or advertises.
- Protocol commit: tag `v3.3.0` is `77d5bcd58053111abd44e5911a1222bd677c0d9b`. The bundle was built and signed by the AdCP `release.yml` workflow at `90c34432d990439b3232f4a40c604ccea1b0c900` (`refs/heads/main`), two commits before the tag; the certificate names that commit.
- Bundle SHA-256: `4592b26a4467ea7609aee29f4fd6427b6072db49f57accc87db13c386296aa89`.
- Source: the versioned protocol release tarball, verified by SHA-256 and the AdCP release workflow's cosign certificate. No moving branch or PR snapshot is used.

## SDK changes

The primary pin is `3.3.0` (wire alias `3.3`), with generated public types, runtime validators, tool metadata and documentation from that bundle. The package retains stable 3.2.8, 3.1.31 and 3.0.25 schemas and compliance corpora. Moving from rc.3 to 3.3.0 drops the preview: an rc.3 peer no longer negotiates the preview with this SDK and falls back to a shared stable release. The two `targeting_kvs` list bounds from adcontextprotocol/adcp#8512 are deferred upstream until SDK 17.0.1, so 17.0.0 validates that list without a length limit.

The HTML-markup `display_tag` mapping from [#3361](https://github.com/adcontextprotocol/adcp-client/pull/3361) is included as a major changeset. `display_html` and `display_WxH_html` project to inline-markup `display_tag`; actual `html5` zip creatives no longer match HTML-markup-only products. Delivery retains seller format identity, filters by delivery type and emits markup through the legacy HTML asset contract. SDK 16 keeps its previous mapping. See the [16 → 17 migration guide](../migration-16-to-17.md).

The SDK exposes the new `list_collections`, `list_proposals`, `request_account`, `report_media_buy_issue` and `get_media_buy_issue` tools on typed clients, server handlers, schema maps and completion callbacks. Served 3.3 requests refuse unresolved account references before dispatch. Existing identity/Web Bot Auth preview APIs remain explicitly experimental.

## Release checks

Before publishing:

1. Preserve the SDK 16 maintenance line on `adcp-3.2`, and make sure a later `16.x` release cannot publish under `latest`.
2. Run typecheck, build, unit/protocol tests, packed-artifact checks, the required expert reviews and maintained reference-seller interoperability.
3. Exit Changesets pre-mode (`.changeset/pre.json` `"mode": "exit"`) so the release PR generates `17.0.0` and the dependent workspace releases. `npm run release` then selects `latest`.
4. Merge only after required checks pass, publish through trusted GitHub Actions, verify the npm tarball's protocol pin and compatibility bundle inventory, then add the `adcp-3.3` dist-tag by hand.

The storage package retains its own experimental policy and version line.
