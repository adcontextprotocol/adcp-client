---
'@adcp/sdk': major
---

Begin the SDK 18 beta line on the `next` branch. SDK 18 is the SDK for AdCP 4.x: it serves AdCP 4.x releases and prereleases next to AdCP 3.3, and projects between majors, so one seller can answer a 3.x buyer and a 4.x buyer from the same handlers (adcontextprotocol/adcp#9223). SDK 18 previews publish as `18.0.0-beta.N` under the npm `beta` dist-tag; `latest` stays on SDK 17 and AdCP 3.3 until 18.0.0 GA. SDK 18 also collects the breaking changes held for this major on the 18.0 milestone. Each one lands with its own changeset and migration note.
