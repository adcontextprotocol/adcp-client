import type { ReportingLedgerObligationV1, ReportingLedgerTransactionV1 } from '@adcp/sdk/reporting/ledger';

const MAX_RETIRED_SLICE_CANDIDATES = 100;

export async function hasEarlierRevisionInSlice(
  client: ReportingLedgerTransactionV1,
  obligation: Readonly<ReportingLedgerObligationV1>,
  revisionId: string
): Promise<boolean> {
  const result = await client.query<{ earlier: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM adcp_reporting_obligations prior_obligation
         JOIN adcp_reporting_revisions revision
           ON revision.obligation_id = prior_obligation.obligation_id
        WHERE prior_obligation.account_id = $1
          AND prior_obligation.period_start = $5::timestamptz
          AND prior_obligation.period_end = $6::timestamptz
          AND prior_obligation.data->>'report_definition_id' = $2
          AND prior_obligation.data#>>'{contract,reportingProfile}' = $3
          AND prior_obligation.data#>>'{period,sourceTimezone}' = $7
          AND revision.revision_id <> $8
          AND ARRAY(
            SELECT member.value
              FROM jsonb_array_elements_text(prior_obligation.data->'mediaBuyIds') member(value)
             ORDER BY member.value COLLATE "C"
          ) = ARRAY(
            SELECT member.value FROM unnest($4::text[]) member(value) ORDER BY member.value COLLATE "C"
          )
     ) OR (
       SELECT count(*) > $9::int OR COALESCE(bool_or(
                candidate.revision_count > 0
                AND (NULLIF(configuration.data->>'report_definition_id', '') IS NULL
                     OR configuration.data->>'report_definition_id' = $2)
                AND (NULLIF(configuration.data#>>'{contract,reportingProfile}', '') IS NULL
                     OR configuration.data#>>'{contract,reportingProfile}' = $3)
                AND (NULLIF(configuration.data->>'sourceTimezone', '') IS NULL
                     OR configuration.data->>'sourceTimezone' = $7)
              ), false)
         FROM (
           SELECT tombstone.configuration_id, tombstone.revision_count
             FROM adcp_reporting_obligation_tombstones tombstone
            WHERE tombstone.account_id = $1
              AND tombstone.period_start = $5::timestamptz
              AND tombstone.period_end = $6::timestamptz
            ORDER BY tombstone.obligation_id
            LIMIT $9::int + 1
         ) candidate
         LEFT JOIN adcp_reporting_configurations configuration
           ON configuration.configuration_id = candidate.configuration_id
     ) AS earlier`,
    [
      obligation.account.account_id,
      obligation.report_definition_id,
      obligation.contract.reportingProfile,
      obligation.mediaBuyIds,
      obligation.period.start,
      obligation.period.end,
      obligation.period.sourceTimezone,
      revisionId,
      MAX_RETIRED_SLICE_CANDIDATES,
    ]
  );
  return result.rows[0]?.earlier !== false;
}
