---
'@adcp/sdk': patch
---

Carry the AdCP 3.3 bundle beside an AdCP 4.x pin. The maintained side bundles (3.0.25, 3.1.31, 3.2.8 and 3.3.0) now live in one list, `scripts/lib/maintained-protocol-bundles.mjs`. The schema cache guard, `sync-schemas:all` and the publish-artifact check carry every entry on an older line than `ADCP_VERSION`, so moving the pin to `4.0.0-beta.N` keeps 3.3 schemas and compliance in the package with no other list to update. On a 3.3 pin nothing changes. Under a 4.x pin, the identity 3.3 schema scope reads the maintained 3.3 bundle instead of the 4.x pin.
