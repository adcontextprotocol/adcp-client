const { createHash } = require('node:crypto');

function notificationRevision(obligation, input) {
  const canonicalize = require('@adcp/sdk').canonicalize;
  const controlTotals = input.controlTotals ?? [];
  const bytes = Buffer.from(
    canonicalize({
      reporting_revision_id: input.reportingRevisionId,
      row_count: input.rows.length,
      control_totals: controlTotals,
      reporting_rows: input.rows,
    })
  );
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const finality = input.finality ?? 'snapshot';
  return {
    reporting_revision_id: input.reportingRevisionId,
    reporting_obligation_id: obligation.reporting_obligation_id,
    revisionNumber: input.revisionNumber,
    finality,
    kind: finality,
    ...(input.supersedesReportingRevisionId
      ? { supersedes_reporting_revision_id: input.supersedesReportingRevisionId }
      : {}),
    manifest: { level: 'basic', objectRef: 'manifest', sha256: 'a'.repeat(64), byteCount: 1 },
    sourcePublicationId: `publication-${input.reportingRevisionId}`,
    binding: { algorithm: 'rfc8785_jcs_v1', sha256, byteCount: bytes.byteLength, rowCount: input.rows.length },
    rows: input.rows,
    observedAt: '2026-09-02T00:00:00.000Z',
    dataThrough: '2026-09-01T23:59:59.000Z',
    sourceReadCutoffAt: '2026-09-02T00:00:00.000Z',
    createdAt: '2026-09-02T00:00:00.000Z',
    wireRevision: {
      reporting_revision_id: input.reportingRevisionId,
      revision_content_sha256: sha256,
      control_totals: controlTotals,
    },
  };
}

function configurationFixture(suffix, accountId) {
  return {
    configurationId: `configuration-${suffix}`,
    account: { account_id: accountId },
    sourceScope: { route: `route-${suffix}` },
    delivery_config_id: `delivery-${suffix}`,
    delivery_config_version: 1,
    offeringId: `offering-${suffix}`,
    report_definition_id: `report-${suffix}`,
    feedPurpose: 'analytics',
    requiredFinality: 'snapshot',
    requestedMetrics: ['impressions'],
    requestedDimensions: ['media_buy_id'],
    constituents: [],
    mediaBuyIds: [`media-buy-${suffix}`],
    sourceTimezone: 'UTC',
    schedule: {
      anchor: '2026-09-01T00:00:00.000Z',
      periodMilliseconds: 86_400_000,
      deliverySlaMilliseconds: 0,
      recoveryWindowMilliseconds: 86_400_000,
    },
    sourceSettings: {},
    contract: {
      reportingProfile: 'analytics-v1',
      schemaUri: 'https://example.invalid/reporting.json',
      schemaSha256: 'a'.repeat(64),
    },
    installedAt: '2026-09-01T00:00:00.000Z',
    semanticFingerprint: `sha256:${suffix}`,
  };
}

function obligationFixture(suffix, configuration) {
  return {
    reporting_obligation_id: `obligation-${suffix}`,
    configurationId: configuration.configurationId,
    account: configuration.account,
    sourceScope: configuration.sourceScope,
    delivery_config_id: configuration.delivery_config_id,
    delivery_config_version: configuration.delivery_config_version,
    offeringId: configuration.offeringId,
    report_definition_id: configuration.report_definition_id,
    feedPurpose: configuration.feedPurpose,
    requiredFinality: configuration.requiredFinality,
    periodOrdinal: 0,
    period: { start: '2026-09-01T00:00:00.000Z', end: '2026-09-02T00:00:00.000Z', sourceTimezone: 'UTC' },
    schedule: configuration.schedule,
    scopeResolvedAt: '2026-09-02T00:00:00.000Z',
    coverage: {
      status: 'full',
      evaluatedAt: '2026-09-02T00:00:00.000Z',
      mediaBuyIds: configuration.mediaBuyIds,
      fullyCoveredMediaBuyIds: configuration.mediaBuyIds,
      partiallyCoveredMediaBuyIds: [],
      unsupportedMediaBuyIds: [],
      unknownMediaBuyIds: [],
    },
    requestedMetrics: configuration.requestedMetrics,
    requestedDimensions: configuration.requestedDimensions,
    constituents: configuration.constituents,
    mediaBuyIds: configuration.mediaBuyIds,
    sourceSettings: configuration.sourceSettings,
    contract: configuration.contract,
    expectedAt: '2026-09-02T01:00:00.000Z',
    recoveryDeadlineAt: '2026-09-02T02:00:00.000Z',
    publicationOffsets: [],
    nextAttemptAt: '2026-09-02T01:00:00.000Z',
    attemptCount: 0,
    state: 'pending',
    semanticFingerprint: `sha256:obligation-${suffix}`,
    createdAt: '2026-09-02T00:00:00.000Z',
  };
}

module.exports = { configurationFixture, obligationFixture, notificationRevision };
