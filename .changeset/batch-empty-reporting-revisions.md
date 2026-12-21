---
"@adcp/sdk": patch
---

Reporting consumers can opt into `commitEmptyRevisions` to persist up to 16 independent, validated zero-row revisions together. Honor `deferEmptyCommit` on exact reads and return commit results keyed by revision ID. Only committed or already committed revisions are acknowledged. Nonempty revisions and predecessor chains keep their serial path.
