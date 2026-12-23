import { createReferenceReportingSeller, offerings } from '@adcp/sdk/testing/reporting';
import { DEFAULT_REPORTING_CAPABILITIES } from '@adcp/sdk/server';
import { createListedReportingContracts } from './contracts.mjs';

export function createListedReportingSeller({
  storage,
  notifications,
  serverPool,
  stateStore,
  buyerId,
  accountId,
  mediaBuyId,
  packageId,
  buyStore,
  buys = [],
  productId = 'rr-test-product',
  pricingOptionId = 'rr-test-cpm',
  publisherDomain,
  impressions,
  spend,
  activatedAt,
  startsAt,
  endsAt,
  contractOrigin,
  agentUrl = 'https://listed.example/mcp',
  liveClock = true,
}) {
  if (!Number.isSafeInteger(impressions) || impressions < 0 || !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(spend)) {
    throw new TypeError('Daily impressions and spend must be nonnegative exact values');
  }
  if (!Number.isFinite(Date.parse(activatedAt))) throw new TypeError('Activation must be an instant');
  if (Boolean(mediaBuyId) !== Boolean(packageId)) throw new TypeError('Configured buy and package must be paired');
  if (mediaBuyId && (buyStore || buys.length > 0)) {
    throw new TypeError('Configured RR test buys cannot share a seller with live or persisted buys');
  }
  if (
    mediaBuyId &&
    (![startsAt, endsAt].every(value => Number.isFinite(Date.parse(value))) ||
      !(Date.parse(activatedAt) <= Date.parse(startsAt) && Date.parse(startsAt) < Date.parse(endsAt)))
  ) {
    throw new TypeError('Reporting dates must be ordered instants');
  }
  if (buyStore && !publisherDomain) throw new TypeError('A publisher domain is required for live sales');
  if (new URL(contractOrigin).protocol !== 'https:') throw new TypeError('Contract origin must use HTTPS');
  const contracts = createListedReportingContracts(contractOrigin);
  const deliveryOfferings = [offerings.dailyAnalytics(), offerings.dailyOfficial()].map(offering => ({
    ...offering,
    report_definition_id: contracts.sourceContract.report_definition_id,
    report_definition_uri: contracts.sourceContract.reportDefinitionUri,
    report_definition_sha256: contracts.sourceContract.reportDefinitionSha256,
    reporting_profile: {
      ...offering.reporting_profile,
      id: contracts.sourceContract.reportingProfile,
      version: contracts.sourceContract.schemaVersion,
      schema_uri: contracts.sourceContract.schemaUri,
      schema_sha256: contracts.sourceContract.schemaSha256,
      schema_dialect: contracts.sourceContract.schemaDialect,
      schema_ref_policy: contracts.sourceContract.schemaRefPolicy,
    },
  }));
  let seller;
  const sales = buyStore
    ? {
        getProducts: async () => ({
          cache_scope: 'public',
          products: [
            {
              product_id: productId,
              name: 'RR test fixture daily package',
              description: 'Synthetic listed-storefront reporting proof inventory',
              delivery_type: 'non_guaranteed',
              format_options: [
                {
                  format_option_id: 'rr-test-display-300x250',
                  format_kind: 'display_tag',
                  params: { width: 300, height: 250 },
                },
              ],
              publisher_properties: [{ publisher_domain: publisherDomain, selection_type: 'all' }],
              pricing_options: [
                { pricing_option_id: pricingOptionId, pricing_model: 'cpm', fixed_price: 1, currency: 'USD' },
              ],
              reporting_capabilities: DEFAULT_REPORTING_CAPABILITIES,
            },
          ],
        }),
        createMediaBuy: async request => {
          const created = await buyStore.create(request);
          seller.state.buys.set(created.buy.media_buy_id, created.buy);
          return created.response;
        },
      }
    : undefined;
  seller = createReferenceReportingSeller({
    tenantId: 'listed-reporting-seller',
    start: activatedAt,
    storage,
    notifications,
    serverPool,
    stateStore,
    packageReporting: true,
    offerings: deliveryOfferings,
    sourceContract: contracts.sourceContract,
    agentUrl,
    accounts: [{ account_id: accountId, timezone: 'UTC', grants: [buyerId] }],
    buys: [
      ...buys,
      ...(mediaBuyId
        ? [
            {
              media_buy_id: mediaBuyId,
              account_id: accountId,
              confirmed_at: activatedAt,
              start_time: startsAt,
              end_time: endsAt,
              packages: [
                {
                  package_id: packageId,
                  reporting_delivery_offering_ids: ['fixture-daily-snapshot', 'fixture-daily-official'],
                },
              ],
            },
          ]
        : []),
    ],
    ...(sales ? { sales } : {}),
    reportRows: ({ packageBindings }) =>
      packageBindings.map(({ mediaBuyId, packageId }) => ({
        media_buy_id: mediaBuyId,
        package_id: packageId,
        impressions,
        spend,
      })),
  });
  if (liveClock) seller.clock.unpin();
  return { ...seller, contracts };
}
