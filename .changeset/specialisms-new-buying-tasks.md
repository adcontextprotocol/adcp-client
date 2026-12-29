---
'@adcp/sdk': patch
---

Keep a seller's `sales-*` specialisms in `get_adcp_capabilities` for a release where `get_products` isn't available but `list_products` or `request_proposals` is. Before, a seller that offered both sets of tasks and limited `get_products` to an older release with `toolVersions`, for example to 3.1, reported no sales specialisms to buyers on newer releases.
