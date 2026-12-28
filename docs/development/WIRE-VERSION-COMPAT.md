# Wire version compatibility

The SDK supports AdCP 3 and, from SDK 18, AdCP 4.x pins. Its primary schema pin lives in `ADCP_VERSION`; maintained schema and compliance side bundles cover AdCP 3.0, 3.1 and 3.2, and 3.3 once the pin moves to AdCP 4. AdCP 2.5 reached end of life on August 1, 2026, and its compatibility layer has been removed. See [migration guidance](../migration-drop-adcp-2.md).

The maintained AdCP 3.1 corpus is now the signed 3.1.31 release. It includes auction-compatible seller fixtures, capability-aware optional reporting and format coverage, strict currency/metric filters, and complete product-page collection. Upgrade explicit `--compliance-version` pins to `3.1.31` to use these fixture fixes; the primary protocol pin is unchanged.

## Discovery and negotiation

`SingleAgentClient.getCapabilities()` requires `get_adcp_capabilities` or the official A2A framework lifecycle that makes that discovery call routable. An agent that lacks discovery receives `VersionUnsupportedError` before a business tool is sent.

`parseCapabilitiesResponse()` derives major versions from `adcp.supported_versions`, falling back to `adcp.major_versions`. A capability response without either declaration defaults to AdCP 3, because discovery was introduced in AdCP 3. An explicit AdCP 2-only declaration is rejected by client discovery. A failed capability call on an agent advertising the tool can still produce conservative synthetic v3 evidence; it never selects AdCP 2 adapters.

SDK-hosted sellers must advertise only implemented AdCP 3 releases. Server startup rejects any AdCP 2 declaration, including `major_versions: [2, 3]`; external sellers advertising both majors remain callable through AdCP 3. See the [seller migration steps](../migration-drop-adcp-2.md).

`resolveAdcpVersion()` rejects configured AdCP 2 pins, and `resolveBundleKey()` prevents stale local AdCP 2 caches from re-enabling validation support. The protocol dispatch and task executor also reject explicit v2 dispatch requests.

## AdCP 3 compatibility

The public API uses the primary pin. Application code builds requests and reads responses in that release's shape, and the client translates for older sellers (adcp-client#3370):

0. **Discover.** `get_adcp_capabilities` follows `capabilityDiscoveryEnvelope()` (`negotiate.ts`). A preview pin is sent only to a seller that advertises that exact release, so discovery for a preview wire release goes out unpinned. When that unpinned answer lists the exact preview in `supported_versions` but was served at another release, discovery is re-probed once at the pin and the pinned answer is used and cached (adcp-client#3765, #3715). A failed re-probe keeps the unpinned answer. A stable pin the seller refuses with `VERSION_UNSUPPORTED` is retried once unpinned. A caller `operationId` skips both second dispatches. A pin the caller chose (version fields in params, or an explicit `versionEnvelope`) is sent as-is; a full-semver `adcp_version` param is collapsed to release precision first. Authored storyboard `get_adcp_capabilities` steps still send the configured pin.
1. **Negotiate.** `negotiateAdcpRelease()` (`src/lib/adapters/version/negotiate.ts`) picks the highest release on or below the client's line from the seller's `supported_versions`. It falls back to the served `adcp_version`. A same-line match keeps the client's exact pin. Preview clients require an exact advertised prerelease: a served-version echo, a moving family alias, or synthetic discovery never establishes preview support. Sellers with no release metadata (AdCP 3.1 does not require `supported_versions`), synthetic capabilities, an explicit `wireAdcpVersion`, governed payloads and the identity 3.3 experiment skip negotiation; stable clients with missing or synthetic metadata retain the existing 3.0 adapter fallback. Preview clients refuse requests whose discovery cannot establish a supported release.
2. **Convert the request down** one minor at a time (`translate.ts`). Each step runs the hand-written `adaptRequest` adapters registered under the older release's key (`version/3.1/` for 3.2 → 3.1, `version/3.0/` for 3.1 → 3.0), then `projectToolPayload()` (`schema-projection.ts`). The projection diffs the two releases' tool schemas and removes properties, enum values and union variants only the newer one defines. Fields neither release declares, and free-form maps, are left alone.
3. **Guard account identity.** Removed account-key fields (`operator_unit`, `currency`, `timezone` and `brand.countries` on any account reference) are refused by default. `accountIdentityDowngrade: 'reduce'` sends the older key and reports `account_identity_reduced`. The account registry (which needs `accountStorage` with `compareAndSet`) binds each reduced key to one buyer key, with unreduced keys claiming themselves (`claimReductions`, all-or-nothing per request), refuses collisions in either order, keeps sending the reduced key after the seller upgrades (`account_identity_migration_pending`) and forgets it on `clearReduction` (`src/lib/core/account-reduction.ts`, `buyer-account-registry.ts`).
4. **Validate** the converted request, and the response, against the negotiated release.
5. **Convert the response up** through each step's `adaptResponse`. Upward steps never remove fields.

Every change is a `debug_logs` drift entry with `fromVersion` / `toVersion`. Tasks the negotiated release does not define are refused with `ProtocolFeatureUnsupportedError` unless the seller lists them.

To add a version pair, ship the older bundle. Add `version/<older>/` adapters and register them in `version/index.ts` only when a rename or move has a lossless mapping. Pure additions need no hand-written adapter: the schema projection removes and reports them. The 3.3 → 3.2 path uses this projection; semantic mutation fields that would be lost are refused, and opaque experimental evaluator IDs are never invented from URLs.

On the server, `createAdcpServer` does the reverse. Handlers are written against the server's `adcpVersion`. When a buyer is served an older release, the request runs through each step's `upgradeRequest` adapters before the handler. The handler's response then runs through `downgradeResponse` adapters and the response-schema projection before it is validated against the served release (`downgradeResponse` / `upgradeRequest` in `src/lib/adapters/version/`, wired in the tool handler of `create-adcp-server.ts`). `get_adcp_capabilities` gets the same response-schema projection when served at 3.1 or later. It also removes experimental feature ids that the server's capabilities schema names and the served release's schema never mentions. AdCP has no structured registry of experimental feature ids yet (adcontextprotocol/adcp#8812), so ids that neither schema mentions are kept (`src/lib/server/capabilities-release-projection.ts`). A 3.0 caller's properties still go through the stricter allow-list projection to the 3.0 schema, followed by the experimental-id removal. `get_task_status` and `tasks_get` results are converted by their `task_type`, including the results of failed and rejected tasks.

What a digest covers is never converted into a copy the digest no longer matches. `src/lib/adapters/version/digests.ts` says what each digest covers, and `as-hashed.ts` decides, for the release the buyer reads: the part goes out as it was hashed when that release's schema accepts it, and is withheld and named when it doesn't. A read that holds more names it in `errors[]`, or in the envelope's `message` where the release has no `errors[]`; a state-changing call names it in `message`; and a read of one thing fails with `VERSION_UNSUPPORTED`. A field counts as a digest only where the schema declares it. The decision looks at the payload as it will be serialized, and works by path, because a handler may use one object in several places. It validates the whole payload once for each release, so the number of validations doesn't depend on how many parts are withheld, and its own work grows with the length of the payload.

`readers.ts` works out which releases carry a part. Terms count as valid when either the release the seller wrote them in or the one the step converts from accepts them. The answer to a call names only releases the seller serves (`servedReleases`); a webhook worker doesn't know them, so its text is conditional.

This holds for buyers at 3.2 and later. AdCP 3.1 has no digest on terms, so its conversion removes fields as it does anywhere else, also in the result of a task that was submitted at 3.2 and in `verify_brand_claims`'s `signed_response`.

A request is refused before it is sent when a part of it has no form in the agent's release (`refusedFields`, with a `suggestion` that says which release the agent needs).

Two kinds of answer can't do without the part. A commitment (`accept_proposal`, `buy_products`, a finalized `refine_proposals` result, `acquire_rights`, `update_rights`, `build_creative`) is sent as it was hashed all the same. `ServedResponse.unaccepted` lists them, each with a stand-in that the server's strict response check sees at that path (`withStandIns`), so everything around them is still checked. Any part with a seller's own field is listed too, when the older release closes an object that the seller's release leaves open: its stand-in is the same part without the fields no release defines. A finished purchase would otherwise read as a `VALIDATION_ERROR`. A strict 3.2 buyer reports a validation error there. This SDK's own `refineProposals` accepts finalized terms whose digest verifies when nothing else is wrong, and tells the caller in `debug_logs` (`version_newer_terms_received`). A draft proposal (`request_proposals`, and `refine_proposals` results that aren't finalized) is left out and named in `errors[]`. When no draft is left the call fails with `VERSION_UNSUPPORTED`, and that error is stored for the idempotency key, because the seller did make the drafts. A task that completes with only such drafts is `failed` in `get_task_status`, `list_tasks` and its webhook; the task row keeps the seller's own status and result. `list_tasks` has to convert a result to know its status, so one call converts at most `MAX_TASK_RESULTS_READ_PER_LIST`: beyond that it reads only the page's tasks, sorts by the stored status, so tasks shown as `failed` stand among the completed ones, and leaves out the counts it can't know. The cursor counts the tasks that match in a status they may have, which is the same list either way, and says how the walk began (`a` for all, `p` for the page's), so the walk goes on in that way: up to twice the limit when it read all. A task that failed or was rejected keeps its outcome, without the drafts.

`test/lib/hashed-terms-limits.test.js` covers the edges and `hashed-terms-tasks.test.js` the tasks. `test/lib/hashed-terms-older-peers.test.js` has an example of everything 3.3 added inside such a part, and fails when a 3.3 patch adds something without one.

Errors are not part of a tool's payload schema: the response-schema projection leaves the envelope's `adcp_error` alone, and a tool without a typed Error arm declares no `errors[]`. Every response-finishing seam therefore converts each error (`adcp_error` and each `errors[]` item) against `core/error.json` (`src/lib/server/error-release-projection.ts`). That covers tool dispatch, task polls, declared-input rejections and `tasks_get`. Responses the dispatcher classes as errors (an `errors[]` arm, or a `failed`, `rejected` or `canceled` status) go through the same response conversion as successful ones. The from-platform task webhook converts its terminal `result` from the server's release to the release the originating request was served. Every conversion is reported to the `onVersionTranslation` callback; the task webhook logs its own.

Notification payloads (notification subscriptions, `principal_changed`, the property-list and collection-list change webhooks) are not converted. Against 3.2 they differ only by new enum values, which DR-0024 leaves under unknown-value tolerance. 3.1 defines no notification subscriptions.

Capability discovery can validate against the seller-served release echoed in `adcp_version`.

Sellers that build their own webhook `result` can import
`projectResponseForRelease(toolName, payload, ctx.servedAdcpVersion)` from
`@adcp/sdk/adapters/version`. It runs the same response adapters and schema
projection as the framework. The source defaults to `ADCP_VERSION`; pass the
server's configured release as the fourth argument when it differs. Use
`downgradeResponse(toolName, payload, { fromVersion, toVersion })` from the same
entry point for conversion diagnostics. These helpers convert tool payloads;
the emitter still owns the webhook envelope, credential stripping, and signing.
Persist the served release with the webhook registration for deliveries sent
after the originating request has completed.

## AdCP 4 and AdCP 3 side by side

SDK 18 serves an AdCP 4.x pin next to AdCP 3.3 (DR-0024, DR-0039 §6). The chain above crosses majors: a 4.x
release steps down to the final minor of AdCP 3 and on from there (4.0 → 3.3 → 3.2 → 3.1).
`ADCP_FINAL_MINOR_BY_MAJOR` in the generated `src/lib/version.ts` records that AdCP 3 ends at 3.3. The spec closed
the 3.x line there, and there is no 3.4. So:

- A seller pinned to 4.x serves a 3.x buyer in the buyer's release. The handler is written against 4.x. Its response
  runs through the 4.0 → 3.3 step and every 3.x step below it, so a 3.1 buyer gets no 3.2+ fields
  (`overlay_support`, `pacing_index`) and no 4.x-only fields.
- A client pinned to 4.x negotiates the highest 3.x line a 3.x-only seller lists. It sends that release with
  `adcp_major_version: 3` and reads the response back in its own shape. A 4.x preview still requires the seller to
  list that exact preview; an older-major prerelease is never selected.
- `adcp_major_version` must match the major of `adcp_version`. A mismatch stays `VERSION_UNSUPPORTED`.
- `projectResponseForRelease` accepts a served release on an older major than the source.

While AdCP 4 has no recorded final minor, a 5.x pin would step straight to the target line under a
registry key no adapter uses (`'5.0>3.1'`). Record the final minor when the spec closes the line.

### Moving the pin to an AdCP 4.x release

The pin moves only to a published, signed bundle. The steps for `4.0.0-beta.N`:

1. Set `ADCP_VERSION` to `4.0.0-beta.N` and run `npm run sync-version -- --force`. `buildCompatibleVersions`
   keeps every 3.x GA release through 3.3 and advertises only the exact preview (`4.0.0-beta.N`, `4.0-beta.N`).
   `ADCP_MAJOR_VERSION` becomes 4.
2. Run `npm run sync-schemas:all`. `scripts/lib/maintained-protocol-bundles.mjs` carries every maintained release on
   an older line than the pin, so 3.3.0 becomes a side bundle next to 3.0.25, 3.1.31 and 3.2.8. Its schemas ship in
   `dist/lib/schemas-data/3.3/`, and `check:publish-protocol-artifacts` requires them.
3. In `package.json` `files`, add `compliance/cache/4.0.0-beta.N/**/*` beside the `3.3.0` entry, which stays.
4. Regenerate types (`npm run generate-types`) and registry types, then build and test.

A 3.3 patch the SDK should carry moves the `3.3.0` entry in `maintained-protocol-bundles.mjs` and
`LAST_3_3_GA_PATCH` in `scripts/sync-version.ts` together.

### Rename steps

AdCP 4.0 renames and removes 3.x fields, and the spec plans a machine-readable rename map for them. Removals need
nothing: the schema projection removes and reports what the older release cannot express. Renames go through
`registerReleaseRenameMap({ newer: '4.0', older: '3.3', renames })` from `@adcp/sdk/adapters/version`. Each rename
names the tool, the payload direction (`request` or `response`) and the field's path in each release (`[]` walks
array items). A downward step applies the hand-written adapter first, then the step's renames, then the
projection. An upward step undoes the renames before its adapter. A rename never overwrites a field the payload
already carries under the target name. Each move is a `version_fields_renamed` drift entry. The SDK registers no
renames today: load the spec's map here once it is published.

Established media-buy tools remain available for AdCP 3.0/3.1 sellers. Their compact-lifecycle projections and durable purchase continuations remain scoped to the negotiated AdCP 3 release. Creative-model v1/v2 projections under `src/lib/v2/projection/` are independent of AdCP protocol majors.

### Primary media facts narrow legacy format choices

When a seller offers several legacy references for an image, hosted video or hosted
audio creative, projection can use the one primary asset's positive, finite width,
height or duration to select a reference. Explicit creative `format_parameters`
remain authoritative; media facts do not fill partially specified parameters.
Multiple assets of the same media type remain ambiguous. A single legacy reference
keeps its existing seller-scaling behavior.

Reference and catalog constraints take precedence. Seller option `params` fill
missing reference facts, including one fixed size in `sizes` or an exact duration.
The selected wire reference is unchanged. Duration comparison remains exact.

### Legacy creative trackers

For AdCP 3.0 delivery, the request adapters convert renderer-fired `pixel_tracker`
assets to URL trackers before schema projection. Impression and click events map
to their legacy slots. Viewability variants, custom timing and JavaScript methods
emit `PIXEL_TRACKER_LOSSY_DOWNGRADE` in the task debug logs. JavaScript URLs are
requested as image pixels after this downgrade; their code does not execute.
Competing assets are refused instead of overwriting a legacy slot.

A call negotiated as 3.1 keeps its pixel trackers even if the seller also lists
3.0 support. Missing or synthetic release metadata keeps the previous request
adapter behavior; it does not establish permission to downgrade trackers.
A caller-supplied format definition can explicitly require a legacy
URL tracker slot; creative projection then converts and matches that slot together.
Pure projection callers should surface `getCreativeDeliveryDiagnostics(projected)`
from `@adcp/sdk/v2/projection`. These advisories remain outside the wire JSON.

## Bundled artifacts

```text
schemas/cache/
├── 3.3.0/        # primary SDK pin
├── 3.2.8/        # maintained stable release
├── 3.1.31/      # maintained stable release
├── 3.0.25/      # maintained stable release
└── latest/      # symlink to the primary pin
```

Run `npm run sync-schemas:all` to refresh the primary and maintained bundles. Run `npm run generate-types:all` to regenerate public types, then `npm run build:lib` to build and copy supported schemas into the package. `copy-schemas-to-dist.ts` excludes retired AdCP 2 caches even when present locally. `check-publish-protocol-artifacts.mjs` checks the published schema inventory and rejects retired type exports.

### `compliance/` in the shipped bundle

`copy-schemas-to-dist.ts` copies a closure-selected subset of each bundle's `compliance/` directory, not the whole thing by rule: the published `comply-test-controller-{request,response}.json` entry points plus the sibling `compliance/` documents they `$ref`, transitively, resolved per selected version against that version's own cache. On all four currently published caches that closure happens to equal the entire directory — 3.0.25 and 3.1.31 publish only the two entry points, 3.2.8 and 3.3.0 also publish `task-completion-data.json` and `get-creative-features-completion.json`, which the request schema reaches. The rule is forward-looking; today it trims nothing.

- Adding a wire version needs no change here. `test/lib/schema-bundle-compliance-controller.test.js` fails if a new release's controller schemas are missing from its cache, or if it grows a `$ref` the closure cannot reach (AJV reports `can't resolve reference …`).
- If that happens, the two things to edit are `COMPLIANCE_BUNDLE_ENTRY_POINTS` (which documents seed the walk) and the `siblingRef` regex inside `complianceBundleFiles` (which ref forms are followed — currently a same-version, same-directory plain basename, with any host component — or none — accepted and ignored, since the name only ever selects a file already present in that verified cache directory; a bare-relative `"./x.json"` form is not followed and none exists in any published cache).
- Shipping these schemas puts `comply_test_controller` in the schema-loader's file index. Three consequences, all intended: `getValidator` / `getSchemaValidatorByRef` resolve for it; `schemaAllowsTopLevelField` gates its fields from the declared schema instead of failing open (so the storyboard runner no longer adds an undeclared top-level `brand`, which was a valid `additionalProperties: true` extension, never an invalid request); and conformance runs now actually grade controller responses — see [Validate your agent](../guides/VALIDATE-YOUR-AGENT.md).

The SDK 17 primary pin is the signed AdCP 3.3.0 GA bundle; it replaces 3.3.0-rc.3, which is no longer packaged or advertised, so an rc.3 peer falls back to a stable release both sides advertise. Stable SDK 16 remains on AdCP 3.2.8. SDK 17 retains stable AdCP 3.2.8, 3.1.31 and 3.0.25 bundles for negotiation, schema projection and compliance runs.

Compliance pins select exact fixture bytes, unlike same-minor wire schema aliases. SDK 16.5.0 packages the 3.2.7 corpus; when upgrading from SDK 16.4.0, update explicit `--compliance-version 3.2.5` flags to `3.2.7`. A development pin of `3.2.6` must likewise advance. SDK 16.6.0 and SDK 17 package the 3.2.8 corpus, so explicit `--compliance-version 3.2.7` flags advance to `3.2.8`. Retain the matching historical SDK if a run requires that older corpus. The maintained 3.1.31 and 3.0.25 corpora remain packaged.

Build tooling also understands exact AdCP 3.3.0 `beta.N` and `rc.N` pins. Such a build retains maintained AdCP 3.0, 3.1, and 3.2 GA aliases through 3.2.8 while advertising only the selected prerelease, without a moving beta/RC-family alias. SDK 17.0.0 pins the 3.3.0 GA release and advertises no prerelease. The stable v16 compatibility list continues to advertise only AdCP 3.2 and earlier.

Conformance validates current and unversioned response payloads without synthesizing task status. The existing status-optional compatibility shim applies only to explicitly declared AdCP 3.0 payloads, and never to status-free compact tools. Closed response schemas admit only the canonical version-envelope fields alongside their declared task fields; other root restrictions and nested-body constraints remain enforced.

## Future major-version support

Adding another protocol major requires an explicit support decision and a reviewed wire translation layer. Keep translation, request/response schemas, and tests tied to the selected release. Validate responses against the version actually negotiated, preserve unsupported-field errors, and never silently downgrade to an end-of-life protocol.

Removing a supported protocol version is an SDK breaking change. Use a major changeset and document the last SDK release that still supports it. Do not edit the package version manually.

Preview clients discover capabilities with the version-neutral envelope before selecting an exact advertised preview or a maintained stable release. Standalone reporting status helpers preserve the selected context release, or the explicit caller release when no framework selection is present, on both successful and per-item failure replies.

The reverse reporting lane installs and verifies the candidate SDK archive, then configures its managed-reporting seller to serve the stable contract bundled by the pinned Python buyer. Evidence records the candidate primary schema and served contract separately. Run installed Python buyers outside the workspace tree: their editable-install schema fallback can otherwise find workspace bundles absent from the wheel.
