---
'@adcp/sdk': minor
---

feat: add types and Zod schemas for the AdCP 3.x fields that differ from 4.0

The generated types and Zod schemas are AdCP 4.0's. A client or server on `adcpVersion: '3.3'` works with 3.3 data, so a listed creative arrived with `created_date` while its type said `created_at`.

- `Adcp3<T>` is a generated type as AdCP 3.3 has it, at every depth. `Adcp3<ListCreativesResponse>` has `creatives[].created_date`.
- Each field that differs has a type and a Zod schema, such as `Adcp3CreativeDates` and `Adcp3CreativeDatesSchema`. The schemas are exported from `@adcp/sdk/schemas` and `@adcp/sdk/schemas/browser`, also for the `Adcp3*` types that had none.

The guide on [AdCP 4.0 prerelease peers](https://github.com/adcontextprotocol/adcp-client/blob/next/docs/guides/ADCP-4-PRERELEASE-PEERS.md#types-and-zod-schemas-for-3x-data) lists them all.
