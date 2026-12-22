import { createHash } from 'node:crypto';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function createListedReportingContracts(origin) {
  const base = new URL(origin);
  const document = (name, body) => {
    const bytes = Buffer.from(JSON.stringify(body));
    const sha256 = digest(bytes);
    const path = `/reporting/contracts/${name}-${sha256}.json`;
    return { body, bytes, sha256, path, uri: new URL(path, base).href };
  };
  const rowSchema = document('listed-package-daily-row-v1', {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    required: ['media_buy_id', 'package_id', 'impressions', 'spend'],
    properties: {
      media_buy_id: { type: 'string', minLength: 1 },
      package_id: { type: 'string', minLength: 1 },
      impressions: { type: 'integer', minimum: 0 },
      spend: { type: 'string', pattern: '^(0|[1-9][0-9]*)(\\.[0-9]+)?$' },
    },
  });
  const definition = document('listed-package-daily-v1', {
    contract_version: '1.2',
    media_type: 'application/vnd.adcp.reporting-definition+json',
    report_definition_id: 'listed-package-daily-v1',
    reporting_profile: 'listed-package-daily',
    grain: 'one row per package per media buy per period',
    source: {
      provider: { domain: base.hostname },
      system: 'listed-reporting-seller',
      api_version: '1',
      query_semantics: { metrics: ['impressions', 'spend'], period_duration: 'P1D' },
    },
    calendar: { timezone_basis: 'utc' },
    metrics: [
      { name: 'impressions', source_expression: 'impressions', aggregation: 'sum', unit: 'impressions' },
      { name: 'spend', source_expression: 'spend', aggregation: 'sum', unit: 'USD' },
    ],
    dimensions: ['media_buy_id', 'package_id'],
    restatement_policy: {
      source_requery_duration: 'P7D',
      emit_only_on_content_change: true,
      official_correction_mode: 'adjustments_only',
    },
    finality_policies: [
      {
        finality_policy_id: 'reference-source-final',
        basis: 'source_final',
        source_signal: 'get_media_buy_delivery.is_final',
      },
    ],
  });
  const sourceContract = {
    report_definition_id: definition.body.report_definition_id,
    reportDefinitionUri: definition.uri,
    reportDefinitionSha256: definition.sha256,
    reportingProfile: definition.body.reporting_profile,
    schemaVersion: '1.0.0',
    schemaUri: rowSchema.uri,
    schemaSha256: rowSchema.sha256,
    schemaDialect: 'https://json-schema.org/draft/2020-12/schema',
    schemaRefPolicy: 'local_fragment_only',
    mappingId: 'listed-package-daily-v1',
    mappingVersion: '1',
    mappingSha256: digest('listed-package-daily-v1'),
  };
  return { documents: [rowSchema, definition], sourceContract };
}
