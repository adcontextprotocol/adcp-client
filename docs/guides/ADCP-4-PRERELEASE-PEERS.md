# Talking to AdCP 4.0 prerelease agents

`@adcp/sdk` 18.x is generated from the signed AdCP 4.0.0-beta.1 bundle. A client
or server that names no release still speaks AdCP 3.x, because a peer that lists
no prerelease cannot be expected to understand one. AdCP 4.0 also renames part of
the 3.x vocabulary in a later prerelease, which the SDK bridges by hand until its
pin reaches that release.

## What a 3.x user sees

Requests to a 3.x seller go out in the release it lists, 3.3 when it gives no
evidence, and its answers are validated against that release. The generated types
are 4.0.0-beta.1, so fields 4.0 removed (`format_ids`, `valid_actions`,
`implementation_date`, ...) are no longer in the TypeScript types.

## The renames the bridge covers

AdCP 4.0 (adcontextprotocol/adcp#9543) renames the "wholesale" vocabulary. The
rename is expected in 4.0.0-beta.2: 4.0.0-beta.1 was published and signed
without it, so a 4.0.0-beta.1 peer still speaks the 3.x names.

| AdCP 3.x | AdCP 4.0 |
| --- | --- |
| `buying_mode` / `discovery_mode`: `wholesale` | `listed` |
| `buying_modes` / `discovery_modes` items: `wholesale` | `listed` |
| `wholesale_feed_version`, `if_wholesale_feed_version`, `previous_wholesale_feed_version` | `listing_version`, `if_listing_version`, `previous_listing_version` |
| `wholesale_feed_versioning`, `wholesale_feed_webhooks` (capabilities) | `listing_versioning`, `listing_webhooks` |
| `wholesale_feed.bulk_change` (notification type) | `listing.bulk_change` |
| `incomplete[].scope`: `wholesale_feed` | `listing` |
| `recommendation`: `wholesale_resync` | `listing_resync` |

The table is data: `LISTING_RENAMES_4_0`, exported from `@adcp/sdk`. The new
mode name is pending a spec ruling and lives in one constant,
`LISTED_BUYING_MODE`.

Which names a 4.x release uses is decided in this order:

1. **The schemas the SDK has for the release**, packaged or registered with
   `registerExternalSchemaRoot` / `ADCP_SCHEMA_ROOT`: if its `get_signals` and
   `get_products` responses define `listing_version`, the 4.0 names; if they
   define `wholesale_feed_version`, the 3.x names. An unreleased build of the
   spec keeps the last release's version while its names change, so the version
   alone cannot tell.
2. **The version**, for a release the SDK has no schemas for: the 4.0 names from
   `LISTED_VOCABULARY_SINCE` (`4.0.0-beta.2`) on. That constant moves if the
   rename lands in a later release.

This holds for requests a client sends, for what `createAdcpServer` serves and
for the storyboard runner. A 3.x release always uses the 3.x names.

An external root wins over a packaged bundle of the same release, and a process
that registers none uses the packaged one. Code that has not registered a root
can name one directly:

```ts
listingVocabularyForRelease('4.0-beta.1', { schemaRoot: '/repo/dist/schemas/latest' });
```

Two other 4.0 wire changes are bridged for every 4.x peer, 4.0.0-beta.1
included:

- creative manifest asset slots are sent as arrays (`assets.image: [{ ... }]`),
  which 3.x already accepts;
- `adcp_major_version` is not sent. AdCP 4.0 removes the field and closes its
  request schemas.

## Writing either name

Every entry point accepts both names. `client.getProducts({ buying_mode: 'listed' })`
and `{ buying_mode: 'wholesale' }` are the same request, and `if_listing_version`
is the same as `if_wholesale_feed_version`. The widened types are
`ListingBuyingMode`, `ListingDiscoveryMode`, `GetProductsRequestWithListing` and
`GetSignalsRequestWithListing` (exported as `LegacyGetProductsRequest` and
`GetSignalsRequest` from the root). Use `isListedMode(mode)` to test for the
listed mode under either name.

A client whose own release uses the 3.x names (4.0.0-beta.1, unless it pins
`adcpVersion`) reads an answer from a release that uses the 4.0 names in the 3.x
ones: `listing_version` arrives as `result.data.wholesale_feed_version`, and
`buying_modes: ['listed']` as `capabilities.buyingModes` containing `'wholesale'`.
Schema validation runs on the payload the seller sent, not on that reading.

A client on a 4.0-named release likewise reads a seller's 3.3 answer in the 4.0
names, through the normal conversion between the two releases. No other answer
is renamed. A seller that writes `listing_version` in a 3.3
answer, or `wholesale_feed_version` in an answer at a release that defines
`listing_version`, is reported as it wrote it, so validation and storyboard
checks see the mistake.

## What goes on the wire

The names on the wire follow the AdCP release the request declares
(`adcp_version`):

| Declared release | Listing names, without schemas for it | Asset slots | `adcp_major_version` |
| --- | --- | --- | --- |
| 3.x | 3.x names, whatever the caller wrote | as the caller wrote them | sent |
| `4.0-beta.1` | 3.x names, whatever the caller wrote | arrays | not sent |
| `4.0-beta.2` and later, `4.0` (GA) and later | 4.0 names | arrays | not sent |

The declared release comes from the existing negotiation:

1. An explicit `wireAdcpVersion` (client config or per call) wins. Pin it to
   the exact 4.x release a seller lists to reach that seller in that release.
2. A seller that lists a release on or below the client's major in
   `supported_versions` (`['3.3', '4.0-beta.2']`, say) negotiates that release,
   so it gets 3.x names. A seller that supports both is spoken to in 3.3.
3. A seller that lists only releases on a newer major (`['4.0-beta.2']`) is
   refused with `VersionUnsupportedError`, as before, unless the client pins
   `wireAdcpVersion` to a release that seller lists:

   ```ts
   const client = new AdCPClient([agent], { wireAdcpVersion: '4.0-beta.2' });
   ```

4. A seller whose release is unknown (no discovery, synthetic capabilities)
   gets the 3.x names.

The payload is otherwise still built in the 3.3 shape. A 4.0 agent that
changed something the bridge does not cover will refuse it with its own
validation error.

## Servers built with `createAdcpServer`

A server answers in the caller's release. Its capabilities may be configured
in either vocabulary: `capabilities.overrides.listing_versioning` and
`listing_webhooks` are accepted alongside the `wholesale_feed_*` keys (set one
name per field), `media_buy.buying_modes` and `signals.discovery_modes` may
contain `'listed'`, and a `DecisioningPlatform` may declare
`capabilities.buyingModes: ['brief', 'listed']`.

A handler always sees a request in the names of the SDK's own types, 4.0.0-beta.1 today,
so `buying_mode: 'listed'` and `if_listing_version` reach it as `'wholesale'` and
`if_wholesale_feed_version` whatever release the caller speaks. Handlers may answer in either vocabulary (`listing_version` or `wholesale_feed_version`);
each caller receives the names of its release, and `tools/list` advertises the
conditional-read token under that name. Compare modes with
`isListedMode()` rather than a literal, so a handler keeps working when the SDK
is generated from a release that defines the new names and handlers start seeing
`'listed'`.

## Grading a 4.x agent with the storyboard runner

Pass the release and its schema directory; every check then reads the agent's
answers in that release's own names:

```ts
await runStoryboard(url, storyboard, {
  adcpVersion: '4.0.0-beta.1',
  schemaRoot: '/repo/dist/schemas/latest',
});
```

A `get_adcp_capabilities` answer is checked against the release the agent says it
served, when the answer lists that release in `supported_versions` and it is of
the graded release's major or an older one. A 4.x agent asked for 3.1 is checked
against 3.1.

## When the SDK moves to AdCP 4.0

The direction flips by itself once the SDK's pin defines the new names: the
SDK's own release then speaks them, and 3.x peers get the 3.x names. The
translation chain between two releases applies the renames wherever their
schemas disagree, so nothing has to be registered.
