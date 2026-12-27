/**
 * Canonical map of AdCP tool names to their Zod response schemas.
 *
 * Shared by response-unwrapper (runtime parsing) and testing/client
 * (compliance validation) so the two never diverge.
 */

import { z } from 'zod';
import * as schemas from '../types/schemas.generated';
import { SyncCreativesResponseStrictSchema } from '../validation/sync-creatives';
import { isPre31AdcpVersion } from './adcp-version-config';
import { omitsEnvelopeStatusForRelease } from './envelope-status-compat';
import { GetReportingStatusResponseCurrentSchema } from './reporting-status-response';
import {
  ADCP_FINAL_MINOR_BY_MAJOR,
  ADCP_VERSION,
  DEFAULT_ADCP_VERSION,
  parseAdcpMajorVersion,
  toReleasePrecisionVersion,
} from '../version';
import { cacheResponseSchemas } from './response-schema-cache';

function declaresLegacy30xPayload(response: Record<string, unknown>): boolean {
  const adcpVersion = response.adcp_version;
  if (typeof adcpVersion === 'string') {
    return (
      adcpVersion === '3' || adcpVersion === '3.0' || adcpVersion.startsWith('3.0.') || adcpVersion.startsWith('3.0-')
    );
  }
  return response.adcp_major_version === 3;
}

/**
 * A response in the names of the major `schemaVersion` belongs to, for
 * validation only. The generated schemas follow the SDK's pin, and a payload
 * from the major before it spells some fields differently there (3.x
 * `created_date` is 4.0's `created_at`). A payload that states no release is
 * read as {@link DEFAULT_ADCP_VERSION}. Returns `data` itself when nothing differs.
 */
export function responseInSchemaMajor<T extends object>(
  toolName: string,
  data: T,
  responseAdcpVersion?: string,
  schemaVersion: string = ADCP_VERSION
): T {
  const served = (data as { adcp_version?: unknown }).adcp_version;
  const servedMajor = parseAdcpMajorVersion(
    typeof served === 'string' ? served : (responseAdcpVersion ?? DEFAULT_ADCP_VERSION)
  );
  const finalMinor = ADCP_FINAL_MINOR_BY_MAJOR[servedMajor];
  if (finalMinor === undefined || servedMajor !== parseAdcpMajorVersion(schemaVersion) - 1) return data;
  const { convertResponse } = require('../adapters/version') as typeof import('../adapters/version');
  return convertResponse(toolName, data, {
    fromVersion: `${servedMajor}.${finalMinor}`,
    toVersion: schemaVersion,
    forValidation: true,
  }).data;
}

/**
 * A validation-only view of a seller response. `schemaVersion` is the release
 * whose schema will judge the result: the SDK's own pin for the generated Zod
 * schemas (the default), or the served release for a JSON Schema check.
 */
export function prepareResponseForSchemaValidation(
  toolName: string,
  data: unknown,
  responseAdcpVersion?: string,
  schemaVersion: string = ADCP_VERSION
): unknown {
  if (data == null || typeof data !== 'object' || Array.isArray(data)) return data;
  data = responseInSchemaMajor(toolName, data, responseAdcpVersion, schemaVersion);
  const response = data as Record<string, unknown>;
  // Legacy 3.0 sellers commonly echoed the SDK/bundle's full semver. Current
  // envelopes correctly require release precision, so normalize only this
  // established compatibility path for validation. The unwrapper restores
  // the seller-authored value before returning it to the caller.
  if (typeof response.adcp_version === 'string' && /^3\.0\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(response.adcp_version)) {
    return { ...response, adcp_version: toReleasePrecisionVersion(response.adcp_version) };
  }
  // When the judging schema composes the envelope, `status` is required there,
  // but a seller serving a release whose schema has no `status` on these arms
  // (3.2.x `list_products` / `decline_proposals`) is conforming without it.
  // Show the judging schema the completed status that release implies. Only
  // when the two releases differ: judged by the served release's own schema,
  // which may forbid `status` (3.2.x `decline_proposals`), the payload stays
  // as sent (adcp-client#3751). This is a validation-only view: the unwrapper
  // returns the seller's payload as sent, and a response from a release that
  // does compose the envelope still fails when it omits `status`.
  if (
    response.status === undefined &&
    omitsEnvelopeStatusForRelease(toolName, responseAdcpVersion) &&
    !omitsEnvelopeStatusForRelease(toolName, schemaVersion)
  ) {
    return { ...response, status: 'completed' };
  }
  if (toolName !== 'get_products') return data;
  if (!isPre31AdcpVersion(responseAdcpVersion)) return data;
  if (response.adcp_version !== undefined || response.adcp_major_version !== undefined) return data;
  return { ...response, adcp_version: '3.0' };
}

const GetProductsResponseStrictSchema = schemas.GetProductsResponseSchema.superRefine((value, ctx) => {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return;
  const response = value as { products?: unknown; cache_scope?: unknown; unchanged?: unknown };
  if (declaresLegacy30xPayload(response)) return;
  if ((Array.isArray(response.products) || response.unchanged === true) && response.cache_scope === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['cache_scope'],
      message: '`cache_scope` is required when `products` is present or `unchanged` is true',
    });
  }
});

export const TOOL_RESPONSE_SCHEMAS: Partial<Record<string, z.ZodType>> = {
  // Product discovery & media buy
  list_products: schemas.ListProductsResponseSchema,
  list_collections: schemas.ListCollectionsResponseSchema,
  list_proposals: schemas.ListProposalsResponseSchema,
  request_proposals: schemas.RequestProposalsResponseSchema,
  refine_proposals: schemas.RefineProposalsResponseSchema,
  decline_proposals: schemas.DeclineProposalsResponseSchema,
  buy_products: schemas.BuyProductsResponseSchema,
  accept_proposal: schemas.AcceptProposalResponseSchema,
  control_media_buy: schemas.ControlMediaBuyResponseSchema,
  get_products: GetProductsResponseStrictSchema,
  create_media_buy: schemas.CreateMediaBuyResponseSchema,
  update_media_buy: schemas.UpdateMediaBuyResponseSchema,
  get_media_buys: schemas.GetMediaBuysResponseSchema,
  report_media_buy_issue: schemas.ReportMediaBuyIssueResponseSchema,
  get_media_buy_issue: schemas.GetMediaBuyIssueResponseSchema,
  get_media_buy_delivery: schemas.GetMediaBuyDeliveryResponseSchema,
  // The generated Zod schema preserves source-required view fields and closed
  // reporting evidence boundaries. Keep this current-version guard adjacent to
  // it for the remaining cross-field reporting invariants.
  get_reporting_status: schemas.GetReportingStatusResponseSchema.and(GetReportingStatusResponseCurrentSchema),
  sync_reporting_status: schemas.SyncReportingStatusResponseSchema,
  sync_reporting_receipts: schemas.SyncReportingReceiptsResponseSchema,
  provide_performance_feedback: schemas.ProvidePerformanceFeedbackResponseSchema,

  // Creative
  list_creative_formats: schemas.ListCreativeFormatsResponseSchema,
  list_transformers: schemas.ListTransformersResponseSchema,
  build_creative: schemas.BuildCreativeResponseSchema,
  validate_input: schemas.ValidateInputResponseSchema,
  preview_creative: schemas.PreviewCreativeResponseSchema,
  // Override the generated schema — it degrades creatives[] to a bare
  // record because the JSON Schema inlines the item shape. The strict
  // variant carries the per-item validator so the pipeline catches drift.
  sync_creatives: SyncCreativesResponseStrictSchema,
  list_creatives: schemas.ListCreativesResponseSchema,
  get_creative_delivery: schemas.GetCreativeDeliveryResponseSchema,

  // Signals
  get_signals: schemas.GetSignalsResponseSchema,
  activate_signal: schemas.ActivateSignalResponseSchema,

  // Trusted Match
  context_match: schemas.ContextMatchResponseSchema,
  identity_match: schemas.IdentityMatchResponseRouterPublisherSchema,

  // Account & audience
  list_account_changes: schemas.ListAccountChangesResponseSchema,
  sync_accounts: schemas.SyncAccountsResponseSchema,
  list_accounts: schemas.ListAccountsResponseSchema,
  sync_governance: schemas.SyncGovernanceResponseSchema,
  sync_audiences: schemas.SyncAudiencesResponseSchema,
  report_usage: schemas.ReportUsageResponseSchema,
  request_account: schemas.RequestAccountResponseSchema,
  get_account_financials: schemas.GetAccountFinancialsResponseSchema,

  // Catalogs & events
  sync_catalogs: schemas.SyncCatalogsResponseSchema,
  sync_event_sources: schemas.SyncEventSourcesResponseSchema,
  log_event: schemas.LogEventResponseSchema,
  get_media_buy_artifacts: schemas.GetMediaBuyArtifactsResponseSchema,

  // Creative (additional)
  get_creative_features: schemas.GetCreativeFeaturesResponseSchema,

  // Governance — property lists & content standards
  create_property_list: schemas.CreatePropertyListResponseSchema,
  get_property_list: schemas.GetPropertyListResponseSchema,
  update_property_list: schemas.UpdatePropertyListResponseSchema,
  list_property_lists: schemas.ListPropertyListsResponseSchema,
  delete_property_list: schemas.DeletePropertyListResponseSchema,
  list_content_standards: schemas.ListContentStandardsResponseSchema,
  get_content_standards: schemas.GetContentStandardsResponseSchema,
  create_content_standards: schemas.CreateContentStandardsResponseSchema,
  update_content_standards: schemas.UpdateContentStandardsResponseSchema,
  calibrate_content: schemas.CalibrateContentResponseSchema,
  validate_content_delivery: schemas.ValidateContentDeliveryResponseSchema,

  // Collection lists
  create_collection_list: schemas.CreateCollectionListResponseSchema,
  update_collection_list: schemas.UpdateCollectionListResponseSchema,
  get_collection_list: schemas.GetCollectionListResponseSchema,
  list_collection_lists: schemas.ListCollectionListsResponseSchema,
  delete_collection_list: schemas.DeleteCollectionListResponseSchema,

  // Campaign governance
  sync_plans: schemas.SyncPlansResponseSchema,
  check_governance: schemas.CheckGovernanceResponseSchema,
  report_plan_outcome: schemas.ReportPlanOutcomeResponseSchema,
  report_plan_adjustment: schemas.ReportPlanAdjustmentResponseSchema,
  get_plan_audit_logs: schemas.GetPlanAuditLogsResponseSchema,

  // Sponsored Intelligence
  si_get_offering: schemas.SIGetOfferingResponseSchema,
  si_initiate_session: schemas.SIInitiateSessionResponseSchema,
  si_send_message: schemas.SISendMessageResponseSchema,
  si_terminate_session: schemas.SITerminateSessionResponseSchema,

  // Capabilities
  get_adcp_capabilities: schemas.GetAdCPCapabilitiesResponseSchema,
  get_task_status: schemas.GetTaskStatusResponseSchema,
  list_tasks: schemas.ListTasksResponseSchema,
  sync_agent_notification_configs: schemas.SyncAgentNotificationConfigsResponseSchema,

  // Principal configuration
  get_principal: schemas.GetPrincipalResponseSchema,
  sync_principal: schemas.SyncPrincipalResponseSchema,

  // Test controller
  comply_test_controller: schemas.ComplyTestControllerResponseSchema,

  // Property governance
  validate_property_delivery: schemas.ValidatePropertyDeliveryResponseSchema,

  // Brand rights
  get_brand_identity: schemas.GetBrandIdentityResponseSchema,
  verify_brand_claim: schemas.VerifyBrandClaimResponseSchema,
  get_rights: schemas.GetRightsResponseSchema,
  acquire_rights: schemas.AcquireRightsResponseSchema,

  // Brand rights — no schema definitions yet for these tools
  update_rights: z.union([
    z.object({ rights_id: z.string() }).passthrough(),
    z.object({ errors: z.array(schemas.ErrorSchema) }).passthrough(),
  ]),
  creative_approval: z.union([
    z.object({ decision: z.string() }).passthrough(),
    z.object({ errors: z.array(schemas.ErrorSchema) }).passthrough(),
  ]),
  verify_brand_claims: schemas.VerifyBrandClaimsResponseBulkSchema,
  search_brands: schemas.SearchBrandsResponseSchema,
};

cacheResponseSchemas({ prepareResponseForSchemaValidation, responseInSchemaMajor, TOOL_RESPONSE_SCHEMAS });
