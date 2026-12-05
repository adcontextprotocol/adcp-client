---
'@adcp/sdk': patch
---

`get_products` no longer rejects a `display_tag` format option paired with `display_html` (or a sized `display_*_html` id) through `v1_format_ref` just because the option omits `asset_source`. Before this fix the response failed with `INVALID_REQUEST`, "get_products returned a canonical declaration that does not narrow its v1_format_ref.", on `format_options[i].params`, which compliance runs report as a `canonical_creatives` finding. The reference projection of `display_html` carries `asset_source: "buyer_uploaded"`, but the canonical `display_tag` schema defines no `asset_source`, so a seller had no way to state it (adcontextprotocol/adcp#9368).

The narrowing check now compares an omitted parameter as the canonical's default. When the canonical schema declares the parameter, that is its schema `default`. When it does not, that is the default every canonical declaring the parameter agrees on: `asset_source` is `buyer_uploaded` on `image`, `video_hosted`, `audio_hosted` and `native_in_feed`, so an omitted `asset_source` on `display_tag` reads as `buyer_uploaded`. A parameter with no such default must still match exactly. As a result:

- A `display_tag` option that states a different `asset_source`, such as `agent_synthesized`, is still rejected.
- An option that omits `slots` still fails against `display_html`, because the `display_tag` default slot is `tag_url`, not the inline `html_creative` slot.
- An `image` option that omits `asset_source` against a generative id (projected `agent_synthesized`) is still rejected. An `image` option that omits it against an id projected `buyer_uploaded`, such as `native_standard`, now passes, since `buyer_uploaded` is the `image` schema default.

The reference projection output and the protocol's vectors are unchanged. Defaults are read from the canonical schemas bundled with the SDK.
