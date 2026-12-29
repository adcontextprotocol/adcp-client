---
'@adcp/sdk': patch
---

docs: list releases, not patches, in the `supported_versions` examples. Four examples used values such as `'3.1.18'`, which AdCP's schema doesn't allow. A server that copied them failed `get_adcp_capabilities` in development and tests, and sent buyers an invalid list in production.
