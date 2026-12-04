---
'@adcp/sdk': patch
---

The experimental identity33 validator resolves AdCP 3.3.0's cross-document `$ref`s. It compiles each tool schema in its own Ajv instance with the draft overlays applied, and registered only the draft schemas there. AdCP 3.3.0 ships 58 tool schemas (the `account/`, `brand/`, `governance/`, `collection/` and other non-bundled domains, such as `list_accounts` and `comply_test_controller`) only in modular form, and they name `core/version-envelope.json` and other documents by absolute `$ref`, so every such call on an identity33 server threw `can't resolve reference https://adcontextprotocol.org/schemas/3.3.0/core/version-envelope.json`. Those schemas now compile in a per-bundle Ajv that holds the bundle's documents, each with the same draft overlays, and validate through the references. A schema root that itself sits under a directory named `bundled` or `mcp` keeps all of its documents. Pre-bundled tool schemas compile as before.
