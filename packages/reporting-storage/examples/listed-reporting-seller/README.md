# Listed Reliable Reporting seller

This fixture serves one authenticated buyer and account through the SDK sales and reporting services. Its `get_products` offers one synthetic RR test product, and `create_media_buy` creates a confirmed single-package buy in the dedicated PostgreSQL database. A restart loads the same buys. It advertises two UTC `P1D` package feeds: a Snapshot due at day close and an Official due one hour later. Both publish the configured impressions and spend for each closed day. The Official source returns `is_final: true`; its frozen policy is `source_final` with signal `get_media_buy_delivery.is_final`. The SDK owns obligation planning, immutable revision publication, status reads, and exact revision delivery.

The reporting definition and row schema are SHA-256 bound documents generated at startup. Their public HTTPS paths are served by the fixture's contract listener. The definition uses AdCP contract version 1.2, package dimensions, and `adjustments_only` after Official.

The fixture declares `unit: 'currency'` for spend in its source offering. Sellers using the shared producer should declare that unit, or the selected currency code, on every currency metric regardless of its name. An offering with no unit declaration produces a unitless control total on future revisions; stored revisions and their digests remain unchanged on replay.

## Configuration

Set these variables in the seller deployment:

| Variable | Purpose |
| --- | --- |
| `REPORTING_DATABASE_URL` | Dedicated PostgreSQL database or isolated schema for the reporting ledger and subscription state. |
| `REPORTING_ACKNOWLEDGE_ISOLATED_DATABASE` | Set to `yes` after verifying this database belongs only to this test seller. |
| `REPORTING_PUBLIC_URL` | Public HTTPS MCP URL ending in `/mcp`, forwarded to `PORT`. |
| `REPORTING_CONTRACT_ORIGIN` | Public HTTPS origin whose `/reporting/contracts/*` routes forward to `REPORTING_CONTRACT_PORT`. |
| `REPORTING_BUYER_TOKEN` | Long random bearer secret supplied to the listed source registration. |
| `REPORTING_BUYER_ID` | Stable authenticated principal ID, used for the account grant. |
| `REPORTING_ACCOUNT_ID` | Stable seller account ID. |
| `REPORTING_ACTIVATED_AT` | RFC 3339 instant at or before the first buy start; keep it fixed across restarts. |
| `REPORTING_PUBLISHER_DOMAIN` | Controlled test publisher domain for the synthetic product. |
| `REPORTING_PRODUCT_ID` | Optional stable product ID; defaults to `rr-test-product`. |
| `REPORTING_PRICING_OPTION_ID` | Optional stable CPM option ID; defaults to `rr-test-cpm`. |
| `REPORTING_MEDIA_BUY_ID` | Optional preconfigured media buy for a reporting-only check; pair with `REPORTING_PACKAGE_ID`. |
| `REPORTING_PACKAGE_ID` | Optional package ID for the preconfigured buy. |
| `REPORTING_BUY_START` | Required only for a preconfigured buy: RFC 3339 start at or after activation. |
| `REPORTING_BUY_END` | Required only for a preconfigured buy: RFC 3339 end after the start. |
| `REPORTING_DAILY_IMPRESSIONS` | Nonnegative safe integer published per package day. |
| `REPORTING_DAILY_SPEND` | Nonnegative decimal string in USD published per package day. |
| `REPORTING_SIGNER_KEY_ID` | Stable ID for the seller's Ed25519 webhook signing key. |
| `REPORTING_SIGNER_PRIVATE_JWK_PATH` | Path to a private Ed25519 JWK readable only by the seller process. |
| `REPORTING_ALLOWED_HOSTS` | Optional comma-separated Host allowlist for reverse proxies or local testing; defaults to the public URL's hostname. |
| `PORT` | MCP listener port; defaults to `3000`. |
| `REPORTING_CONTRACT_PORT` | Contract document listener port; defaults to `3001`. |
| `REPORTING_CYCLE_MS` | Ledger cycle interval in milliseconds; defaults to `60000`. |

Install the repository dependencies and build the SDK and reporting storage packages, then run the reporting storage migrations against the isolated database before startup:

```sh
npm ci
npm run build:lib
ADCP_DATABASE_URL="$REPORTING_DATABASE_URL" node packages/reporting-storage/bin/adcp-reporting-storage.js migrate
node packages/reporting-storage/examples/listed-reporting-seller/migrate.mjs
node packages/reporting-storage/examples/listed-reporting-seller/run.mjs
```

The fixture checks the reporting and notification schemas at startup and does not migrate them. The migration script also installs the SDK server's durable idempotency, task, and context stores, plus its buy and installation tables. The installation record binds the database to one buyer and seller account; the buy table admits one buy for that account. Setting `REPORTING_MEDIA_BUY_ID` and `REPORTING_PACKAGE_ID` selects a reporting-only configured buy: live sales are disabled, and startup fails if the account already has a persisted buy. Without those variables, the seller loads persisted buys and accepts its one live buy. A lost PostgreSQL advisory-lock session stops the runner immediately. Keep the database, account ID, buyer ID, token, signing key, product IDs, public origins, and metric values stable across restarts. TLS termination must route `/mcp` to the MCP listener and `/reporting/contracts/` to the contract listener. Two temporary HTTPS tunnels can serve those listeners independently for a staging proof; keep both reachable through the last Official revision and buyer webhook. Restrict the database, token, and signing key to this fixture. The contract documents are public, as their URIs are published in capabilities and revisions.

Register the MCP URL and token as a listed Sales Agent, bind the buyer account to the seller account, place one RR-tagged buy for the product, and subscribe the authenticated buyer principal to the Snapshot and Official daily analytics feeds. The source's `list_accounts`, `get_media_buys`, `get_reporting_status`, and exact `get_media_buy_delivery` responses supply the listed reporting consumer. Source-side notification destination proof remains disabled, so do not register notification destinations with this seller. Use a dedicated synthetic buyer and seller account when running the fixture in staging. No deployment or registration is performed by this example.

Run `node --test test/examples/listed-reporting-seller.test.js` for the in-memory transport check. For a durable local check, create a disposable PostgreSQL database whose name starts with `adcp_listed_`, then set `REPORTING_TEST_DATABASE_URL=postgres://localhost/<database>` and run `node --test test/examples/listed-reporting-seller-postgres.test.js`. This applies migrations, places a buy over MCP, publishes both revisions, restarts the seller, and reads the same buy and Official revision. The listed-source consumer, onward buyer head, buyer `get_delivery`, and signed buyer webhook require a separate acceptance run against the buyer application; they are not asserted by these tests.

The read-only buyer reference is `agentic-api/apps/api/src/__integration__/reliable-reporting-buyer-path.e2e.integration.test.ts`. Its source leg currently uses an in-process `createSdkSeller` transport and rewrites spend control totals and content hashes in the test. Its buyer webhook path is covered separately by `buyer-reporting-webhooks.integration.test.ts`, with a seeded commitment. To prove the complete path locally, the buyer repository needs one integration case that registers this fixture as a listed external agent, runs its source consumer over MCP, observes the `external-agent` commitment and onward buyer-platform head, calls the buyer's `get_delivery` for the Official revision and finality, and delivers the resulting `campaign.delivery.changed` webhook to a local receiver that checks its signature and commitment lineage. Use a disposable buyer database and local transport endpoints. The SDK now emits the spend currency unit and matching content digest directly, so the source transport in that case must not rewrite either value.
