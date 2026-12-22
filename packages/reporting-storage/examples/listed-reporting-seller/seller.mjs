import { createReferenceReportingSeller, offerings } from '@adcp/sdk/testing/reporting';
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
  if (
    ![activatedAt, startsAt, endsAt].every(value => Number.isFinite(Date.parse(value))) ||
    !(Date.parse(activatedAt) <= Date.parse(startsAt) && Date.parse(startsAt) < Date.parse(endsAt))
  ) {
    throw new TypeError('Reporting dates must be ordered instants');
  }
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
  const seller = createReferenceReportingSeller({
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
    ],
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
