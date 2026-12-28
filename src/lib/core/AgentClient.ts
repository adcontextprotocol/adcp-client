import type * as ToolTypes from '../types/tools.generated';
import {
  ReportingClient,
  type ReportingFacadeClient,
  type SyncPrincipalGuardOptions,
} from '../principal/reporting-facade';
import type * as CoreTypes from '../types/core.generated';
// Per-agent client wrapper with conversation context preservation

import type { Client as MCPClient } from '@modelcontextprotocol/sdk/client/index.js';
import { randomUUID } from 'node:crypto';
import type { AccountReference, AgentConfig } from '../types';
import type { GetProductsRequestWithListing, GetSignalsRequestWithListing } from '../types/listing-bridge';
import type { ResolveAccountOptions, ResolveAccountResult } from './account-resolution';
import type {
  MCPWebhookPayload,
  GetBrandIdentityRequest,
  GetBrandIdentityResponse,
  GetRightsRequest,
  GetRightsResponse,
  AcquireRightsRequest,
  AcquireRightsResponse,
  ContextMatchRequest,
  ContextMatchResponse,
  IdentityMatchRequest,
  IdentityMatchResponseRouterPublisher,
} from '../types/core.generated';
import type { Task as A2ATask, TaskStatusUpdateEvent } from '@a2a-js/sdk';
import {
  SingleAgentClient,
  type CapabilityEvidenceScope,
  type CapabilityEvidenceSnapshot,
  type CanonicalReadTaskOptions,
  type CreativeDeliveryTaskOptions,
  type SingleAgentClientConfig,
  type SyncCreativesTaskOptions,
  type SyncAccountsTaskOptions,
  type VerifyAndParseWebhookOptions,
  type WebhookHandlerAdapter,
  type WebhookParseResult,
  type WebhookRequestContext,
} from './SingleAgentClient';
import type {
  InputHandler,
  TaskOptions,
  TaskResult,
  TaskInfo,
  Message,
  DirectPauseRecoveryRequest,
  TrackTaskRequest,
  TrackedTask,
} from './ConversationTypes';
import type {
  BeforeProtocolDispatchHook,
  ExternalTaskSettlementObservation,
  ExternalTaskStatusResult,
} from './TaskExecutor';
import { assertNativeRequestProposalsTask, guardNativeRequestProposalsCompletion } from './request-proposals-guard';
import type { AdcpCapabilities } from '../utils/capabilities';
import type { WebhookHeaderValue } from '../webhooks';
import type { ListProductsResponseWithSupplyPath } from '../supply-path';
import type {
  GetProductsRequest,
  GetProductsResponse,
  ListProductsRequest,
  ListCollectionsRequest,
  ListCollectionsResponse,
  ListProposalsRequest,
  ListProposalsResponse,
  RequestProposalsRequest,
  RequestProposalsResponse,
  DeclineProposalsRequest,
  DeclineProposalsResponse,
  BuyProductsRequest,
  BuyProductsResponse,
  AcceptProposalRequest,
  AcceptProposalResponse,
  ControlMediaBuyRequest,
  ControlMediaBuyResponse,
  ListCreativeFormatsRequest,
  ListCreativeFormatsResponse,
  CreateMediaBuyRequest,
  CreateMediaBuyResponse,
  UpdateMediaBuyRequest,
  UpdateMediaBuyResponse,
  SyncCreativesRequest,
  SyncCreativesResponse,
  ListCreativesRequest,
  ListCreativesResponse,
  GetMediaBuysRequest,
  GetMediaBuysResponse,
  GetMediaBuyDeliveryRequest,
  GetMediaBuyDeliveryResponse,
  GetReportingStatusRequest,
  GetReportingStatusResponse,
  SyncReportingStatusRequest,
  SyncReportingStatusResponse,
  SyncReportingReceiptsRequest,
  SyncReportingReceiptsResponse,
  GetCreativeDeliveryRequest,
  GetCreativeDeliveryResponse,
  ProvidePerformanceFeedbackRequest,
  ProvidePerformanceFeedbackResponse,
  GetSignalsRequest,
  GetSignalsResponse,
  ActivateSignalRequest,
  ActivateSignalResponse,
  GetAdCPCapabilitiesRequest,
  GetAdCPCapabilitiesResponse,
  PreviewCreativeRequest,
  PreviewCreativeResponse,
  BuildCreativeRequest,
  BuildCreativeResponse,
  ListAccountChangesRequest,
  ListAccountChangesResponse,
  ListAccountsRequest,
  ListAccountsResponse,
  SyncAccountsRequest,
  SyncAccountsResponse,
  SyncAudiencesRequest,
  SyncAudiencesResponse,
  CreatePropertyListRequest,
  CreatePropertyListResponse,
  GetPropertyListRequest,
  GetPropertyListResponse,
  UpdatePropertyListRequest,
  UpdatePropertyListResponse,
  ListPropertyListsRequest,
  ListPropertyListsResponse,
  DeletePropertyListRequest,
  DeletePropertyListResponse,
  ListContentStandardsRequest,
  ListContentStandardsResponse,
  GetContentStandardsRequest,
  GetContentStandardsResponse,
  CalibrateContentRequest,
  CalibrateContentResponse,
  ValidateContentDeliveryRequest,
  ValidateContentDeliveryResponse,
  SIGetOfferingRequest,
  SIGetOfferingResponse,
  SIInitiateSessionRequest,
  SIInitiateSessionResponse,
  SISendMessageRequest,
  SISendMessageResponse,
  SITerminateSessionRequest,
  SITerminateSessionResponse,
  CreateContentStandardsResponse,
  CreateContentStandardsRequest,
  SyncPlansRequest,
  SyncPlansResponse,
  CheckGovernanceRequest,
  CheckGovernanceResponse,
  ReportPlanOutcomeRequest,
  ReportPlanOutcomeResponse,
  ReportPlanAdjustmentRequest,
  ReportPlanAdjustmentResponse,
  GetPlanAuditLogsRequest,
  GetPlanAuditLogsResponse,
  ListTransformersRequest,
  ListTransformersResponse,
  SyncAgentNotificationConfigsRequest,
  SyncAgentNotificationConfigsResponse,
  GetPrincipalRequest,
  GetPrincipalResponse,
  SyncPrincipalRequest,
  SyncPrincipalResponse,
} from '../types/tools.generated';
import type { MutatingRequestInput } from '../utils/idempotency';
import type { MediaBuyLifecycleCoordinator, MediaBuyLifecycleCoordinatorOptions } from '../media-buy/compatibility';
import { buildRefineProposalsRequest } from '../negotiation/buyer';
import { ProposalResponseVerificationError, verifyRefineProposalsResponse } from '../negotiation/verification';
import { applicableRefinementServedVersion } from '../negotiation/version';
import { toReleasePrecisionVersion } from '../version';
import type {
  ProposalRefinementCapabilities,
  RefineProposalsInput,
  RefineProposalsResponse,
  ProposalNewerTerms,
} from '../negotiation/types';
import type { V1Product } from '../v2/projection/types';
import type { LegacyFormatConverter } from '../v2/projection/v1-to-v2';
import type { ProjectionCatalogSnapshot } from '../v2/projection/catalog-snapshot';
import type {
  CanonicalCreateMediaBuyInput,
  CanonicalCreativeResponse,
  CanonicalGetProductsRequest,
  CanonicalGetProductsResponse,
  CanonicalListCreativesRequest,
  CanonicalListCreativesResponse,
  CanonicalPreviewCreativeRequest,
  CanonicalPreviewCreativeResponse,
  CanonicalProduct,
  CanonicalSyncCreativesRequest,
  CanonicalUpdateMediaBuyRequest,
  CreativeFormatWireMode,
} from '../v2/projection/creative-delivery';
export type { CanonicalGetProductsResponse } from '../v2/projection/creative-delivery';

export type CanonicalProjectionTaskOptions = TaskOptions & {
  /** Migration escape hatch for seller-specific legacy refs absent from the bundled registry. */
  legacyFormatConverter?: LegacyFormatConverter;
  /** Pre-resolved exact-owner publisher/community catalogs, highest precedence first. */
  projectionCatalogs?: readonly ProjectionCatalogSnapshot[];
};

export type ProposalRefinementTaskOptions = TaskOptions & {
  /** Explicit seller declaration from media_buy.proposal_refinement. */
  proposalRefinementCapabilities?: ProposalRefinementCapabilities;
};

function stripRefineProposalsSdkAnnotations(data: RefineProposalsResponse): RefineProposalsResponse {
  const canonical = { ...(data as RefineProposalsResponse & { success?: unknown; _message?: unknown }) };
  delete canonical.success;
  delete canonical._message;
  return canonical;
}

/**
 * Projection metadata attached to canonical `get_products` responses.
 *
 * Present whenever projection ran (the default). Portable projection
 * advisories are added to the standard `data.errors[]` array; this envelope
 * is a convenience view for SDK-local inspection. Absence of diagnostics means every product's
 * `format_options[]` is fully populated (clean catalog match) or was
 * already v2-shaped on the wire.
 */
/**
 * @deprecated The primary SDK surface is canonical-only. Use
 * {@link CanonicalGetProductsResponse}. Raw legacy wire shapes remain
 * available only through the explicit `getProductsLegacy()` escape hatch.
 */
export type V2AugmentedGetProductsResponse = CanonicalGetProductsResponse;

/**
 * Type mapping for task names to their response types
 * Enables type-safe generic executeTask() calls
 */
export type TaskResponseTypeMap = {
  get_products: CanonicalGetProductsResponse;
  list_products: ListProductsResponseWithSupplyPath;
  list_collections: ListCollectionsResponse;
  list_proposals: ListProposalsResponse;
  request_proposals: RequestProposalsResponse;
  refine_proposals: RefineProposalsResponse;
  decline_proposals: DeclineProposalsResponse;
  buy_products: BuyProductsResponse;
  accept_proposal: AcceptProposalResponse;
  control_media_buy: ControlMediaBuyResponse;
  create_media_buy: CanonicalCreativeResponse<CreateMediaBuyResponse>;
  update_media_buy: CanonicalCreativeResponse<UpdateMediaBuyResponse>;
  sync_creatives: CanonicalCreativeResponse<SyncCreativesResponse>;
  list_creatives: CanonicalListCreativesResponse;
  get_media_buys: CanonicalCreativeResponse<GetMediaBuysResponse>;
  get_media_buy_delivery: CanonicalCreativeResponse<GetMediaBuyDeliveryResponse>;
  get_reporting_status: GetReportingStatusResponse;
  sync_reporting_status: SyncReportingStatusResponse;
  sync_reporting_receipts: SyncReportingReceiptsResponse;
  get_creative_delivery: CanonicalCreativeResponse<GetCreativeDeliveryResponse>;
  provide_performance_feedback: ProvidePerformanceFeedbackResponse;
  get_signals: GetSignalsResponse;
  activate_signal: ActivateSignalResponse;
  get_adcp_capabilities: GetAdCPCapabilitiesResponse;
  list_account_changes: ListAccountChangesResponse;
  list_accounts: ListAccountsResponse;
  sync_accounts: SyncAccountsResponse;
  sync_audiences: SyncAudiencesResponse;
  create_property_list: CreatePropertyListResponse;
  get_property_list: GetPropertyListResponse;
  update_property_list: UpdatePropertyListResponse;
  list_property_lists: ListPropertyListsResponse;
  delete_property_list: DeletePropertyListResponse;
  si_get_offering: SIGetOfferingResponse;
  si_initiate_session: SIInitiateSessionResponse;
  si_send_message: SISendMessageResponse;
  si_terminate_session: SITerminateSessionResponse;
  get_brand_identity: GetBrandIdentityResponse;
  sync_plans: SyncPlansResponse;
  check_governance: CheckGovernanceResponse;
  report_plan_outcome: ReportPlanOutcomeResponse;
  report_plan_adjustment: ReportPlanAdjustmentResponse;
  get_plan_audit_logs: GetPlanAuditLogsResponse;
  context_match: ContextMatchResponse;
  identity_match: IdentityMatchResponseRouterPublisher;
  sync_agent_notification_configs: SyncAgentNotificationConfigsResponse;
  get_principal: GetPrincipalResponse;
  sync_principal: SyncPrincipalResponse;
  acquire_rights: CoreTypes.AcquireRightsResponse;
  build_creative: ToolTypes.BuildCreativeResponse;
  calibrate_content: ToolTypes.CalibrateContentResponse;
  comply_test_controller: ToolTypes.ComplyTestControllerResponse;
  create_collection_list: ToolTypes.CreateCollectionListResponse;
  create_content_standards: ToolTypes.CreateContentStandardsResponse;
  delete_collection_list: ToolTypes.DeleteCollectionListResponse;
  get_account_financials: ToolTypes.GetAccountFinancialsResponse;
  get_collection_list: ToolTypes.GetCollectionListResponse;
  get_content_standards: ToolTypes.GetContentStandardsResponse;
  get_creative_features: ToolTypes.GetCreativeFeaturesResponse;
  get_media_buy_artifacts: ToolTypes.GetMediaBuyArtifactsResponse;
  get_rights: CoreTypes.GetRightsResponse;
  get_task_status: ToolTypes.GetTaskStatusResponse;
  list_collection_lists: ToolTypes.ListCollectionListsResponse;
  list_content_standards: ToolTypes.ListContentStandardsResponse;
  list_creative_formats: ToolTypes.ListCreativeFormatsResponse;
  list_tasks: ToolTypes.ListTasksResponse;
  list_transformers: ToolTypes.ListTransformersResponse;
  log_event: ToolTypes.LogEventResponse;
  preview_creative: CanonicalPreviewCreativeResponse;
  report_usage: ToolTypes.ReportUsageResponse;
  request_account: ToolTypes.RequestAccountResponse;
  report_media_buy_issue: ToolTypes.ReportMediaBuyIssueResponse;
  get_media_buy_issue: ToolTypes.GetMediaBuyIssueResponse;
  search_brands: CoreTypes.SearchBrandsResponse;
  sync_catalogs: ToolTypes.SyncCatalogsResponse;
  sync_event_sources: ToolTypes.SyncEventSourcesResponse;
  sync_governance: ToolTypes.SyncGovernanceResponse;
  update_collection_list: ToolTypes.UpdateCollectionListResponse;
  update_content_standards: ToolTypes.UpdateContentStandardsResponse;
  update_rights: CoreTypes.UpdateRightsResponse;
  validate_content_delivery: ToolTypes.ValidateContentDeliveryResponse;
  validate_input: ToolTypes.ValidateInputResponse;
  validate_property_delivery: CoreTypes.ValidatePropertyDeliveryResponse;
  verify_brand_claim: CoreTypes.VerifyBrandClaimResponse;
  verify_brand_claims: CoreTypes.VerifyBrandClaimsResponseBulk;
};

/**
 * Valid ADCP task names
 */
export type AdcpTaskName = keyof TaskResponseTypeMap;

/** Exact request mapping paired with {@link TaskResponseTypeMap}. */
export type TaskRequestTypeMap = {
  get_products: CanonicalGetProductsRequest;
  list_products: ListProductsRequest;
  list_collections: ListCollectionsRequest;
  list_proposals: ListProposalsRequest;
  request_proposals: MutatingRequestInput<RequestProposalsRequest>;
  refine_proposals: RefineProposalsInput;
  decline_proposals: MutatingRequestInput<DeclineProposalsRequest>;
  buy_products: MutatingRequestInput<BuyProductsRequest>;
  accept_proposal: MutatingRequestInput<AcceptProposalRequest>;
  control_media_buy: MutatingRequestInput<ControlMediaBuyRequest>;
  create_media_buy: MutatingRequestInput<CanonicalCreateMediaBuyInput>;
  update_media_buy: MutatingRequestInput<CanonicalUpdateMediaBuyRequest>;
  sync_creatives: MutatingRequestInput<CanonicalSyncCreativesRequest>;
  list_creatives: CanonicalListCreativesRequest;
  get_media_buys: GetMediaBuysRequest;
  get_media_buy_delivery: GetMediaBuyDeliveryRequest;
  get_reporting_status: GetReportingStatusRequest;
  sync_reporting_status: MutatingRequestInput<SyncReportingStatusRequest>;
  sync_reporting_receipts: MutatingRequestInput<SyncReportingReceiptsRequest>;
  get_creative_delivery: GetCreativeDeliveryRequest;
  provide_performance_feedback: MutatingRequestInput<ProvidePerformanceFeedbackRequest>;
  get_signals: GetSignalsRequestWithListing;
  activate_signal: MutatingRequestInput<ActivateSignalRequest>;
  get_adcp_capabilities: GetAdCPCapabilitiesRequest;
  list_account_changes: ListAccountChangesRequest;
  list_accounts: ListAccountsRequest;
  sync_accounts: MutatingRequestInput<SyncAccountsRequest>;
  sync_audiences: MutatingRequestInput<SyncAudiencesRequest>;
  create_property_list: MutatingRequestInput<CreatePropertyListRequest>;
  get_property_list: GetPropertyListRequest;
  update_property_list: MutatingRequestInput<UpdatePropertyListRequest>;
  list_property_lists: ListPropertyListsRequest;
  delete_property_list: MutatingRequestInput<DeletePropertyListRequest>;
  si_get_offering: SIGetOfferingRequest;
  si_initiate_session: MutatingRequestInput<SIInitiateSessionRequest>;
  si_send_message: MutatingRequestInput<SISendMessageRequest>;
  si_terminate_session: SITerminateSessionRequest;
  get_brand_identity: GetBrandIdentityRequest;
  sync_plans: MutatingRequestInput<SyncPlansRequest>;
  check_governance: CheckGovernanceRequest;
  report_plan_outcome: MutatingRequestInput<ReportPlanOutcomeRequest>;
  report_plan_adjustment: MutatingRequestInput<ReportPlanAdjustmentRequest>;
  get_plan_audit_logs: GetPlanAuditLogsRequest;
  context_match: ContextMatchRequest;
  identity_match: IdentityMatchRequest;
  sync_agent_notification_configs: MutatingRequestInput<SyncAgentNotificationConfigsRequest>;
  get_principal: GetPrincipalRequest;
  sync_principal: MutatingRequestInput<SyncPrincipalRequest>;
  acquire_rights: MutatingRequestInput<CoreTypes.AcquireRightsRequest>;
  build_creative: MutatingRequestInput<ToolTypes.BuildCreativeRequest>;
  calibrate_content: MutatingRequestInput<ToolTypes.CalibrateContentRequest>;
  comply_test_controller: ToolTypes.ComplyTestControllerRequest;
  create_collection_list: MutatingRequestInput<ToolTypes.CreateCollectionListRequest>;
  create_content_standards: MutatingRequestInput<ToolTypes.CreateContentStandardsRequest>;
  delete_collection_list: MutatingRequestInput<ToolTypes.DeleteCollectionListRequest>;
  get_account_financials: ToolTypes.GetAccountFinancialsRequest;
  get_collection_list: ToolTypes.GetCollectionListRequest;
  get_content_standards: ToolTypes.GetContentStandardsRequest;
  get_creative_features: ToolTypes.GetCreativeFeaturesRequest;
  get_media_buy_artifacts: ToolTypes.GetMediaBuyArtifactsRequest;
  get_rights: CoreTypes.GetRightsRequest;
  get_task_status: ToolTypes.GetTaskStatusRequest;
  list_collection_lists: ToolTypes.ListCollectionListsRequest;
  list_content_standards: ToolTypes.ListContentStandardsRequest;
  list_creative_formats: ToolTypes.ListCreativeFormatsRequest;
  list_tasks: ToolTypes.ListTasksRequest;
  list_transformers: ToolTypes.ListTransformersRequest;
  log_event: MutatingRequestInput<ToolTypes.LogEventRequest>;
  preview_creative: CanonicalPreviewCreativeRequest;
  report_usage: MutatingRequestInput<ToolTypes.ReportUsageRequest>;
  request_account: MutatingRequestInput<ToolTypes.RequestAccountRequest>;
  report_media_buy_issue: MutatingRequestInput<ToolTypes.ReportMediaBuyIssueRequest>;
  get_media_buy_issue: ToolTypes.GetMediaBuyIssueRequest;
  search_brands: CoreTypes.SearchBrandsRequest;
  sync_catalogs: MutatingRequestInput<ToolTypes.SyncCatalogsRequest>;
  sync_event_sources: MutatingRequestInput<ToolTypes.SyncEventSourcesRequest>;
  sync_governance: MutatingRequestInput<ToolTypes.SyncGovernanceRequest>;
  update_collection_list: MutatingRequestInput<ToolTypes.UpdateCollectionListRequest>;
  update_content_standards: MutatingRequestInput<ToolTypes.UpdateContentStandardsRequest>;
  update_rights: MutatingRequestInput<CoreTypes.UpdateRightsRequest>;
  validate_content_delivery: ToolTypes.ValidateContentDeliveryRequest;
  validate_input: ToolTypes.ValidateInputRequest;
  validate_property_delivery: CoreTypes.ValidatePropertyDeliveryRequest;
  verify_brand_claim: CoreTypes.VerifyBrandClaimRequest;
  verify_brand_claims: CoreTypes.VerifyBrandClaimsRequestBulk;
};

export type TaskRequestFor<K extends AdcpTaskName> = TaskRequestTypeMap[K];

/**
 * Configuration for `AgentClient.fromMCPClient()`.
 *
 * A narrowed subset of `SingleAgentClientConfig` — only includes options that
 * are meaningful for in-process transport. HTTP-only fields (`userAgent`, `headers`,
 * `webhookUrlTemplate`, OAuth paths) are excluded because they have no effect when
 * the client dispatches directly to an in-process MCP `Client`.
 *
 * The fields you most likely want:
 * - `validation` — `requests`/`responses` validation mode (`strict` | `warn` | `off`)
 * - `governance` — buyer-side governance config
 * - `requireV3ForMutations` — enforce AdCP v3 before dispatching mutating tools
 */
export type InProcessAgentClientConfig = Pick<
  SingleAgentClientConfig,
  | 'adcpVersion'
  | 'wireAdcpVersion'
  | 'versionEnvelope'
  | 'debug'
  | 'validation'
  | 'governance'
  | 'onActivity'
  | 'legacyFormatConverter'
  | 'projectionCatalogs'
  | 'canonicalFormatLegacyResolver'
  | 'validateFeatures'
  | 'requireV3ForMutations'
  | 'accountIdentityDowngrade'
  | 'workingTimeout'
  | 'defaultMaxClarifications'
  | 'persistConversations'
  | 'deferredStorage'
  | 'resolveDeferredAgent'
  | 'deferredTaskTtlSeconds'
> & {
  /**
   * Human-readable name for this agent, used in debug logs and
   * `getAgentName()`. Defaults to `'in-process'`.
   */
  agentName?: string;
  /**
   * Stable identifier for this agent, used in `getAgentId()`.
   * Defaults to a random string prefixed with `'in-process-'`.
   */
  agentId?: string;
};

/** Context passed to {@link AgentClient.createWithCapabilityPreflight}. */
export interface CapabilityPreflightContext {
  /** The exact client instance that will be returned by the factory. */
  client: AgentClient;
  /** Opaque authorization/transport scope the returned snapshot must carry. */
  scope: CapabilityEvidenceScope;
}

/** Load or perform capability discovery for one newly constructed client. */
export type CapabilityPreflightLoader = (
  context: CapabilityPreflightContext
) => CapabilityEvidenceSnapshot | Promise<CapabilityEvidenceSnapshot>;

export type CapabilityPreflightErrorCode = 'scoped_transport' | 'scope_rotated' | 'invalid_evidence';

/** Actionable factory failure without weakening the same-instance invariant. */
export class CapabilityPreflightError extends Error {
  override readonly name = 'CapabilityPreflightError';

  constructor(
    readonly code: CapabilityPreflightErrorCode,
    message: string
  ) {
    super(message);
  }
}

/**
 * Task result states where the server is still holding the task open. While
 * the last response was in one of these states the AgentClient retains the
 * server-returned `taskId` so a follow-up call can resume the same
 * server-side task (HITL approvals, long-running workflows).
 */
const NON_TERMINAL_STATES: ReadonlySet<string> = new Set([
  'working',
  'input-required',
  'submitted',
  'auth-required',
  'deferred',
]);

/**
 * Tell the caller, in the log that lists what a version conversion did, that
 * finalized terms use something the negotiated release does not define.
 */
function newerTermsLog(
  terms: ProposalNewerTerms[] | undefined,
  logs: unknown[] | undefined
): { debug_logs?: unknown[] } {
  if (!terms) return {};
  const entries = terms.map(({ path, proposal_id, readableIn }) => ({
    type: 'version_newer_terms_received',
    message:
      `refine_proposals: ${path} (${proposal_id}) is what the seller committed to and its digest verifies, but it ` +
      `uses something the negotiated AdCP release does not define. AdCP ${readableIn} is needed to read it.`,
    taskName: 'refine_proposals',
    path,
    proposal_id,
    readableIn,
    timestamp: new Date().toISOString(),
  }));
  return { debug_logs: [...(logs ?? []), ...entries] };
}

/**
 * Per-agent client that maintains conversation context across calls.
 *
 * **One AgentClient per conversation.** The client retains `contextId` and
 * `pendingTaskId` in-memory so subsequent calls ride the same A2A session.
 * Sharing an AgentClient across concurrent conversations will interleave
 * their contexts (last-write-wins). Create a fresh AgentClient — or call
 * {@link resetContext} — per logical conversation.
 *
 * **Resume across process restart** — persist `getContextId()` after a
 * non-terminal response and pass it to `resetContext(id)` on rehydration.
 * The server will route the next call back to the same session.
 */
/**
 * Retained server-side task handle. Paired with the `contextId` and skill
 * name under which it was returned so {@link AgentClient.withSession} only
 * auto-threads it when the next call is plausibly a continuation of the
 * SAME task (same skill, same conversation). A different skill or switched
 * contextId signals new work — sending the retained handle in that case
 * produces "Task not found" against spec-compliant A2A sellers (per A2A
 * 0.3.0 §3.4 — Message.taskId continues the parent task).
 */
interface PendingTaskHandle {
  taskId: string;
  contextId: string;
  taskName: string;
}

export class AgentClient {
  get accounts() {
    return this.client.accounts;
  }

  private client: SingleAgentClient;
  private currentContextId?: string;
  private pendingTask?: PendingTaskHandle;
  private readonly sessionTrackedDeferredContinuations = new WeakSet<object>();
  private readonly _isInProcess: boolean;

  constructor(
    private agent: AgentConfig,
    private config: SingleAgentClientConfig = {}
  ) {
    this.client = new SingleAgentClient(agent, config);
    this._isInProcess = agent._inProcessMcpClient !== undefined;
  }

  /**
   * Construct and prime one client before exposing it for task dispatch.
   *
   * Capability evidence is intentionally bound to a client instance. This
   * factory gives application factories the instance and its opaque scope
   * before the first task can be sent, then installs the callback's snapshot
   * on that same instance. Evidence from an otherwise identical client is
   * rejected rather than silently falling back to redundant discovery.
   */
  static async createWithCapabilityPreflight(
    agent: AgentConfig,
    loadEvidence: CapabilityPreflightLoader,
    config: SingleAgentClientConfig = {}
  ): Promise<AgentClient> {
    const client = new AgentClient(agent, config);
    if (config.transport?.trustedFetchFn || config.transport?.fetchFn) {
      throw new CapabilityPreflightError(
        'scoped_transport',
        'AgentClient.createWithCapabilityPreflight cannot prime a client configured with transport.trustedFetchFn. ' +
          'Keep the scoped transport: construct AgentClient normally so capability discovery runs inside that transport scope.'
      );
    }
    const scope = client.getCapabilityEvidenceScope();
    const snapshot = await loadEvidence({ client, scope });
    if (!client.primeCapabilities(snapshot)) {
      const currentScope = client.getCapabilityEvidenceScope();
      const scopeRotated =
        currentScope.scopeKey !== scope.scopeKey && snapshot?.scope?.scopeKey !== currentScope.scopeKey;
      throw new CapabilityPreflightError(
        scopeRotated ? 'scope_rotated' : 'invalid_evidence',
        scopeRotated
          ? 'AgentClient.createWithCapabilityPreflight: authorization changed while capability evidence was loading. ' +
              "Repeat preflight with the client's current scope, or construct normally to perform cold discovery."
          : 'AgentClient.createWithCapabilityPreflight: evidence was stale, malformed, missing tool evidence, or scoped to another client. ' +
              'Return a fresh snapshot carrying the callback scope; otherwise construct normally to perform cold discovery.'
      );
    }
    return client;
  }

  /**
   * Internal access to the underlying `TaskExecutor`. Used by the storyboard
   * runner's `pollTaskCompletion` race so it can poll AdCP `tasks/get` against
   * the agent's transport (see `src/lib/testing/storyboard/runner.ts`'s
   * `resolveTaskCompletionOutputs`). Without this surface the runner sees
   * `executor: undefined` on AgentClient and silently falls back to webhook-
   * only racing — which times out for storyboard fixtures that don't address
   * a runner-controlled webhook URL.
   *
   * Not part of the documented client API; production code goes through the
   * tool-specific methods on `AgentClient` / `AdCPClient`. The shape may
   * change without notice if the runner's polling contract evolves.
   *
   * @internal
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- runtime-internal accessor
  get executor(): any {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- reach-through to the underlying executor
    return (this.client as any).executor;
  }

  /** Execute the typed AdCP get_task_status tool. */
  getTaskStatus(
    params: ToolTypes.GetTaskStatusRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.GetTaskStatusResponse>>;
  /** Poll one task and map its status to TaskInfo. Preserved for existing callers. */
  getTaskStatus(
    taskId: string,
    transport?: import('../protocols').TransportOptions,
    signal?: AbortSignal,
    wireOptions?: {
      wireAdcpVersion?: string;
      versionEnvelope?: import('../protocols').VersionEnvelopeMode;
    }
  ): Promise<TaskInfo>;
  getTaskStatus(
    taskIdOrParams: string | ToolTypes.GetTaskStatusRequest,
    transportOrHandler?: import('../protocols').TransportOptions | InputHandler,
    signalOrOptions?: AbortSignal | TaskOptions,
    wireOptions?: {
      wireAdcpVersion?: string;
      versionEnvelope?: import('../protocols').VersionEnvelopeMode;
    }
  ): Promise<TaskInfo | TaskResult<ToolTypes.GetTaskStatusResponse>> {
    if (typeof taskIdOrParams !== 'string') {
      return this.executeTask(
        'get_task_status',
        taskIdOrParams,
        transportOrHandler as InputHandler | undefined,
        signalOrOptions as TaskOptions | undefined
      );
    }
    return this.client.getTaskStatus(
      taskIdOrParams,
      transportOrHandler as import('../protocols').TransportOptions | undefined,
      signalOrOptions as AbortSignal | undefined,
      wireOptions
    );
  }

  /** Register restart/replica callback recovery for a compatibility coordinator. @internal */
  registerDurableSettlementRecovery(
    recoverer: (
      operationId: string,
      observation: ExternalTaskSettlementObservation
    ) => Promise<ExternalTaskStatusResult | undefined>
  ): () => void {
    return this.client.registerDurableSettlementRecovery(recoverer);
  }

  /** Register exact-token authorization for committed deferred continuation recovery. @internal */
  registerDurableDeferredResumeAuthorization(
    authorizer: (operationId: string, token: string) => boolean | undefined | Promise<boolean | undefined>
  ): () => void {
    return this.client.registerDurableDeferredResumeAuthorization(authorizer);
  }

  /** Register owner-capability authorization for committed operation route discovery. @internal */
  registerDurableDeferredOperationRecoveryAuthorization(
    authorizer: (
      operationId: string,
      recoveryKey: string,
      purpose: 'pause-recovery' | 'callback-checkpoint'
    ) => boolean | undefined | Promise<boolean | undefined>
  ): () => void {
    return this.client.registerDurableDeferredOperationRecoveryAuthorization(authorizer);
  }

  /** Register a generation-fenced handoff for a nested committed continuation. @internal */
  registerDurableDeferredResumeTokenReplacement(
    replacer: (
      operationId: string,
      currentToken: string,
      replacementToken: string
    ) => boolean | undefined | Promise<boolean | undefined>
  ): () => void {
    return this.client.registerDurableDeferredResumeTokenReplacement(replacer);
  }

  /** Whether this exact continuation currently has a durable SDK checkpoint. @internal */
  hasDurablyStoredDeferredTask(token: string): Promise<boolean> {
    return this.client.hasDurablyStoredDeferredTask(token);
  }

  /** Recover the current committed pause when its opaque token handoff was interrupted. @internal */
  recoverDeferredTaskForOperation<T>(
    operationId: string,
    recoveryKey: string,
    publishTerminalTaskStatus = true
  ): Promise<{ token: string; result: TaskResult<T> } | undefined> {
    return this.client.recoverDeferredTaskForOperation(operationId, recoveryKey, publishTerminalTaskStatus);
  }

  /**
   * Recover the current A2A pause generation for a direct mutation that opted
   * into `TaskOptions.durableContinuationRecovery`.
   */
  async recoverDirectPauseContinuation<T>(request: DirectPauseRecoveryRequest): Promise<TaskResult<T>> {
    const result = await this.client.recoverDirectPauseContinuation<T>(request);
    this.retainSession(result);
    return result;
  }

  /** Bridge a store-recovered callback into the deferred terminal checkpoint. @internal */
  checkpointExternalDeferredSettlement<T>(
    token: string,
    operationId: string,
    terminalResult: TaskResult<T>
  ): Promise<TaskResult<T> | undefined> {
    return this.client.checkpointExternalDeferredSettlement(token, operationId, terminalResult);
  }

  /** Resolve and checkpoint the current generation using a separate owner capability. @internal */
  checkpointExternalDeferredSettlementForOperation<T>(
    operationId: string,
    recoveryKey: string,
    terminalResult: TaskResult<T>
  ): Promise<{ token: string; result?: TaskResult<T> } | undefined> {
    return this.client.checkpointExternalDeferredSettlementForOperation(operationId, recoveryKey, terminalResult);
  }

  /** Publish a callback only after a compatibility store has durably bound and settled it. @internal */
  publishDurablySettledWebhook(args: {
    operationId: string;
    serverTaskId: string;
    taskType: string;
    status: import('./ConversationTypes').TaskStatus;
    result?: unknown;
    error?: string;
    idempotencyKey?: string;
  }): Promise<void> {
    return this.client.publishDurablySettledWebhook(args);
  }

  /**
   * Returns the AdCP protocol version this client speaks. Mirrors
   * `SingleAgentClient.getAdcpVersion()`. See {@link SingleAgentClientConfig.adcpVersion}.
   */
  getAdcpVersion(): string {
    return this.client.getAdcpVersion();
  }

  /** @internal Original envelope pin, separate from the validation schema pin. */
  getWireAdcpVersion(): string {
    return this.client.getWireAdcpVersion();
  }

  /**
   * Negotiate one compact-first media-buy facade for this seller.
   *
   * Compact tools are preferred when advertised. Established projections
   * are selected before dispatch and expose exact provenance/loss metadata;
   * the coordinator never switches mutation tools after a transport failure.
   */
  async negotiateMediaBuyLifecycle(
    options: MediaBuyLifecycleCoordinatorOptions = {}
  ): Promise<MediaBuyLifecycleCoordinator> {
    const { MediaBuyLifecycleCoordinator } = await import('../media-buy/compatibility');
    return MediaBuyLifecycleCoordinator.negotiate(this, options);
  }

  /**
   * Create an `AgentClient` backed by a pre-connected MCP `Client` instead of
   * an HTTP endpoint. Useful for in-process compliance testing without spinning
   * up a loopback HTTP server.
   *
   * **MCP only.** This factory wraps an MCP `Client` from
   * `@modelcontextprotocol/sdk`. There is no equivalent in-process bridge for
   * A2A today — for A2A agents, run them on a loopback HTTP server and use the
   * standard `AgentClient` constructor with the agent's `agent_uri`.
   *
   * **What this gives you over `dispatchTestRequest`:**
   * All client-side pipeline stages still apply — idempotency key auto-injection,
   * request/response schema validation hooks, governance middleware, and the typed
   * `TaskResult<T>` discriminated-union response shape. None of these apply when
   * calling `dispatchTestRequest()` directly.
   *
   * **Usage:**
   * ```ts
   * import { Client } from '@modelcontextprotocol/sdk/client/index.js';
   * import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
   * import { AgentClient } from '@adcp/sdk';
   *
   * const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
   * const mcpClient = new Client({ name: 'test', version: '1.0.0' });
   * await Promise.all([
   *   mcpClient.connect(clientTransport),
   *   adcpServer.connect(serverTransport),
   * ]);
   *
   * const agent = AgentClient.fromMCPClient(mcpClient, {
   *   validation: { requests: 'strict' },
   * });
   * const result = await agent.createMediaBuy({ ... });
   * ```
   *
   * **Unsupported methods on in-process instances:** `resolveCanonicalUrl`,
   * `getWebhookUrl`, `registerWebhook`, `unregisterWebhook` — these require HTTP
   * and will throw `Error` with a descriptive message. Use `getAgentId()` /
   * `getAgentName()` for identification instead.
   *
   * @param mcpClient - An already-connected MCP `Client` (see example above).
   * @param config - Optional narrowed config. HTTP-only fields are excluded.
   */
  static fromMCPClient(mcpClient: MCPClient, config: InProcessAgentClientConfig = {}): AgentClient {
    // Reject pre-connect clients up front — MCP `Client.transport` is only set
    // after `client.connect(transport)` resolves. A pre-connect client would
    // fail later inside `listTools()`/`callTool()` with an opaque error; the
    // up-front check produces a clean failure pointing at the construction site.
    if ((mcpClient as { transport?: unknown }).transport === undefined) {
      throw new Error(
        'AgentClient.fromMCPClient: the supplied MCP Client is not connected. ' +
          'Call `await client.connect(transport)` before passing it here.'
      );
    }
    const { agentName, agentId, ...rest } = config;
    // Use randomUUID for collision resistance — the agent ID feeds session
    // routing so a debug-label collision (~65k via Math.random base36) could
    // alias two distinct in-process agents in a concurrent test fleet.
    const id = agentId ?? `in-process-${randomUUID()}`;
    // The `adcp-in-process://` scheme is parseable as a URL so existing
    // url-validation paths don't crash, but distinguishable from real http(s)
    // so the SDK skips network discovery + SSRF checks. The protocol layer
    // routes on the presence of `_inProcessMcpClient`, not the URI shape.
    const syntheticAgent: AgentConfig = {
      id,
      name: agentName ?? 'in-process',
      agent_uri: `adcp-in-process://${id}`,
      protocol: 'mcp',
      _inProcessMcpClient: mcpClient,
    };
    return new AgentClient(syntheticAgent, rest as SingleAgentClientConfig);
  }

  /**
   * Absorb the session ids the server returned on `result.metadata`:
   * retain `contextId` whenever one is present, and retain a
   * `PendingTaskHandle` (taskId + contextId + skill name) only while the
   * response was non-terminal. Terminal responses clear `pendingTask` so
   * the next call starts a fresh server-side task.
   *
   * The `deferred` case is deliberately asymmetric: deferred results don't
   * surface a new `a2aTaskId` on metadata (the caller holds a resume
   * token, not a task-id), so the partial-metadata guard preserves the
   * pre-defer handle — which is exactly what a later resume needs.
   */
  private retainSession<T>(result: TaskResult<T>): void {
    const meta = result.metadata;
    if (meta?.contextId) {
      this.currentContextId = meta.contextId;
    }
    if (NON_TERMINAL_STATES.has(meta?.status as string)) {
      if (meta?.a2aTaskId && meta?.contextId && meta?.taskName) {
        this.pendingTask = {
          taskId: meta.a2aTaskId,
          contextId: meta.contextId,
          taskName: meta.taskName,
        };
      } else if (meta?.status !== 'deferred') {
        // A completed A2A transport Task may carry an AdCP artifact whose
        // application status is still submitted/working. No live a2aTaskId
        // means the previously retained transport task is no longer safe to
        // address. Only a local deferred token intentionally preserves it.
        this.pendingTask = undefined;
      }
      // Partial metadata preserves the pre-existing handle. Two distinct
      // The deferred resume-token path intentionally preserves its existing
      // handle. Other partial/non-spec A2A metadata clears the old handle,
      // since auto-threading a partially-keyed taskId into a future call is
      // exactly the leak class #1590 narrows.
    } else {
      this.pendingTask = undefined;
    }

    const deferred = result.deferred;
    if (deferred && !this.sessionTrackedDeferredContinuations.has(deferred)) {
      const tracked = {
        ...deferred,
        resume: async (input: unknown) => {
          const resumed = await deferred.resume(input);
          this.retainSession(resumed);
          return resumed;
        },
      };
      this.sessionTrackedDeferredContinuations.add(tracked);
      result.deferred = tracked;
    }
  }

  /**
   * Merge the caller's `TaskOptions` with the retained session ids so the
   * outbound request carries whatever session continuity is in scope.
   * Caller-supplied ids win (explicit > implicit); unset caller fields fall
   * back to the retained ones.
   *
   * **Auto-threading the retained taskId is narrowed.** Per A2A 0.3.0 §3.4,
   * `Message.taskId` continues the parent task — sending it implies "this
   * message belongs to that task." We auto-thread `pendingTask.taskId` only
   * when the next call is plausibly a continuation: same skill name AND
   * same effective contextId. A different skill (different work) or a
   * switched contextId signals new work; the retained handle is stale, and
   * sending it produces "Task not found" against spec-compliant sellers.
   *
   * HITL flows (e.g., `createMediaBuy` → `input-required` → `createMediaBuy`
   * resume) match same-skill same-context and continue to thread as before.
   * Cross-skill or cross-conversation reuse of one `AgentClient` no longer
   * leaks taskIds — see #1585 / #1590 for the motivating compliance scenario.
   */
  private withSession(taskName: string, options?: TaskOptions): TaskOptions {
    const explicitSwitch = options?.contextId !== undefined && options.contextId !== this.currentContextId;
    const effectiveContextId = options?.contextId ?? this.currentContextId;
    const continuation =
      !explicitSwitch &&
      this.pendingTask !== undefined &&
      this.pendingTask.contextId === effectiveContextId &&
      this.pendingTask.taskName === taskName;
    return {
      ...options,
      contextId: effectiveContextId,
      taskId: options?.taskId ?? (continuation ? this.pendingTask?.taskId : undefined),
    };
  }

  /**
   * Handle webhook from agent (async task completion or notifications)
   *
   * @param payload - Webhook payload from agent
   * @param taskType - Task type (e.g create_media_buy) from url param or url part of the webhook delivery
   * @param operationId - Operation id (e.g used for client app to track the operation) from the param or url part of the webhook delivery
   * @param signature - Optional signature for verification (X-ADCP-Signature)
   * @param timestamp - Optional timestamp for verification (X-ADCP-Timestamp)
   * @param rawBody - Raw request body bytes used for HMAC verification
   * @param requestContext - Trusted method and public URL. Required for registered callbacks.
   * @returns Whether webhook was handled successfully
   */
  async handleWebhook(
    payload: MCPWebhookPayload | A2ATask | TaskStatusUpdateEvent,
    taskType: string,
    operationId: string,
    signature?: WebhookHeaderValue,
    timestamp?: WebhookHeaderValue,
    rawBody?: string | Buffer | Uint8Array,
    requestContext?: WebhookRequestContext
  ): Promise<boolean> {
    return this.client.handleWebhook(payload, taskType, operationId, signature, timestamp, rawBody, requestContext);
  }

  /**
   * Verify and normalize an inbound webhook without dispatching handlers.
   */
  async verifyAndParseWebhook(options: VerifyAndParseWebhookOptions): Promise<WebhookParseResult> {
    return this.client.verifyAndParseWebhook(options);
  }

  /** Create a trusted-route HTTP receiver for this specific agent. */
  createWebhookHandler(adapter: WebhookHandlerAdapter = {}) {
    return this.client.createWebhookHandler(adapter);
  }

  /**
   * Verify webhook signature using HMAC-SHA256 per AdCP spec.
   *
   * Prefer passing the raw HTTP body string for correct cross-language interop.
   * Passing a parsed object still works but re-serializes with JSON.stringify,
   * which may not match the sender's byte representation.
   *
   * @param rawBodyOrPayload - Raw HTTP body string (preferred) or parsed payload object (deprecated)
   * @param signature - X-ADCP-Signature header value (format: "sha256=...")
   * @param timestamp - X-ADCP-Timestamp header value (Unix timestamp)
   * @returns true if signature is valid
   */
  verifyWebhookSignature(
    rawBodyOrPayload: string | Buffer | Uint8Array | unknown,
    signature: WebhookHeaderValue,
    timestamp: WebhookHeaderValue
  ): boolean {
    return this.client.verifyWebhookSignature(rawBodyOrPayload, signature, timestamp);
  }

  // ====== MEDIA BUY TASKS ======

  /**
   * Discover available advertising products.
   *
   * Response products expose only canonical `format_options[]`, regardless of
   * the seller's negotiated wire version. The SDK performs any required legacy
   * translation below this public boundary.
   *
   * Projection failures surface portably on `result.data.errors[]` and are
   * also mirrored on `result.data.projection.diagnostics` (structured
   * `source: 'sdk'` markers; codes mirror the spec's error-code
   * vocabulary plus three SDK-local codes — see the projection
   * module's `ProjectionDiagnostic` type for the full set).
   *
   * Protocol tooling that must inspect raw seller emission uses the explicit
   * deprecated `getProductsLegacy()` method.
   */
  async getProducts(
    params: CanonicalGetProductsRequest,
    inputHandler?: InputHandler,
    options?: CanonicalProjectionTaskOptions
  ): Promise<TaskResult<CanonicalGetProductsResponse>> {
    const result = await this.client.getProducts(params, inputHandler, {
      ...options,
      ...this.withSession('get_products', options),
    });

    this.retainSession(result);
    return result;
  }

  /** Discover products through the compact AdCP 3.2 catalog task. */
  async listProducts(
    params: ListProductsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ListProductsResponseWithSupplyPath>> {
    const result = await this.client.executeTask(
      'list_products',
      params,
      inputHandler,
      this.withSession('list_products', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Read the seller's collection catalog using AdCP 3.3. */
  async listCollections(
    params: ListCollectionsRequest = {},
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ListCollectionsResponse>> {
    const result = await this.client.executeTask(
      'list_collections',
      params,
      inputHandler,
      this.withSession('list_collections', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Read proposals in an authorized account using AdCP 3.3. */
  async listProposals(
    params: ListProposalsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ListProposalsResponse>> {
    const result = await this.client.executeTask(
      'list_proposals',
      params,
      inputHandler,
      this.withSession('list_proposals', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Request one or more compact AdCP 3.2 proposals. */
  async requestProposals(
    params: MutatingRequestInput<RequestProposalsRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<RequestProposalsResponse>> {
    const result = await this.client.executeTask(
      'request_proposals',
      params,
      inputHandler,
      this.withSession('request_proposals', options)
    );
    guardNativeRequestProposalsCompletion(result);
    this.retainSession(result);
    return result;
  }

  /** Decline outstanding proposals. */
  async declineProposals(
    params: MutatingRequestInput<DeclineProposalsRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<DeclineProposalsResponse>> {
    const result = await this.client.executeTask(
      'decline_proposals',
      params,
      inputHandler,
      this.withSession('decline_proposals', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Buy explicit products through the compact AdCP 3.2 lifecycle. */
  async buyProducts(
    params: MutatingRequestInput<BuyProductsRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<BuyProductsResponse>> {
    const result = await this.client.executeTask(
      'buy_products',
      params,
      inputHandler,
      this.withSession('buy_products', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Accept a proposal through the compact AdCP 3.2 lifecycle. */
  async acceptProposal(
    params: MutatingRequestInput<AcceptProposalRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<AcceptProposalResponse>> {
    const result = await this.client.executeTask(
      'accept_proposal',
      params,
      inputHandler,
      this.withSession('accept_proposal', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Apply a compact lifecycle control to an existing media buy. */
  async controlMediaBuy(
    params: MutatingRequestInput<ControlMediaBuyRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ControlMediaBuyResponse>> {
    const result = await this.client.executeTask(
      'control_media_buy',
      params,
      inputHandler,
      this.withSession('control_media_buy', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Record a governance-plan adjustment with idempotent 3.2 semantics. */
  async reportPlanAdjustment(
    params: MutatingRequestInput<ReportPlanAdjustmentRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ReportPlanAdjustmentResponse>> {
    const result = await this.client.executeTask(
      'report_plan_adjustment',
      params,
      inputHandler,
      this.withSession('report_plan_adjustment', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Declaratively replace agent-anchored notification subscriptions. */
  async syncAgentNotificationConfigs(
    params: MutatingRequestInput<SyncAgentNotificationConfigsRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<SyncAgentNotificationConfigsResponse>> {
    const result = await this.client.executeTask(
      'sync_agent_notification_configs',
      params,
      inputHandler,
      this.withSession('sync_agent_notification_configs', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Read the authenticated caller's durable principal configuration. */
  async getPrincipal(
    params: GetPrincipalRequest = {},
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<GetPrincipalResponse>> {
    const result = await this.client.getPrincipal(params, inputHandler, this.withSession('get_principal', options));
    this.retainSession(result);
    return result;
  }

  /**
   * Replaces each submitted section. To add a reporting subscription, use `client.reporting.subscribe`.
   *
   * A write that would deactivate an active reporting subscription or revoke a destination by
   * omission is refused before sending unless you pass `allowDeactivation` / `allowRevocation`.
   */
  async syncPrincipal(
    params: MutatingRequestInput<SyncPrincipalRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions & SyncPrincipalGuardOptions
  ): Promise<TaskResult<SyncPrincipalResponse>> {
    const result = await this.client.syncPrincipal(params, inputHandler, this.withSession('sync_principal', options));
    this.retainSession(result);
    return result;
  }

  private reportingClient?: ReportingClient;

  /**
   * Patch-shaped reporting-subscription writes: `subscribe`, `unsubscribe`, `replaceSubscriptions`,
   * `listSubscriptions`, `preview`; reads: `reconcile`, `explain`; events: `poll`, `events`,
   * `handleWebhook` (experimental `media_buy.reporting_subscriptions`, AdCP 3.3).
   */
  get reporting(): ReportingClient {
    this.reportingClient ??= new ReportingClient(
      this as unknown as ReportingFacadeClient,
      this.config.reportingEventStore ? { eventStore: this.config.reportingEventStore } : {}
    );
    return this.reportingClient;
  }

  /**
   * Revise, atomically finalize, or (AdCP 3.3, experimental) extend the hold on
   * compact AdCP proposals.
   *
   * The SDK validates batch/cardinality rules and any explicit seller
   * capability declaration before transport, and auto-generates the
   * idempotency key when omitted.
   */
  async refineProposals(
    params: RefineProposalsInput,
    inputHandler?: InputHandler,
    options?: ProposalRefinementTaskOptions
  ): Promise<TaskResult<RefineProposalsResponse>> {
    const { proposalRefinementCapabilities, ...taskOptions } = options ?? {};
    const request = buildRefineProposalsRequest(
      params,
      proposalRefinementCapabilities,
      this.client.getWireAdcpVersion()
    );
    const result = (await this.client.executeTask(
      'refine_proposals' as never,
      request as never,
      inputHandler,
      this.withSession('refine_proposals', taskOptions)
    )) as TaskResult<RefineProposalsResponse>;
    this.retainSession(result);
    if (result.success && result.status === 'completed') {
      const data = stripRefineProposalsSdkAnnotations(result.data);
      const cachedServedVersion = this.client.getCachedServedAdcpVersion(taskOptions);
      const verified = verifyRefineProposalsResponse(request, data, {
        adcpVersion: this.client.getAdcpVersion(),
        // Task metadata repeats the response echo. Independently discovered
        // actual served evidence must constrain that seller-controlled value.
        servedAdcpVersion:
          applicableRefinementServedVersion(
            cachedServedVersion,
            request.adcp_version,
            toReleasePrecisionVersion(this.client.getWireAdcpVersion())
          ) ?? result.metadata.adcpVersion,
      });
      if (!verified.ok) throw new ProposalResponseVerificationError(verified.issues);
      return { ...result, data, ...newerTermsLog(verified.newerTerms, result.debug_logs) };
    }
    return result;
  }

  /** @deprecated Explicit raw-wire escape hatch for migration tooling. */
  async getProductsLegacy(
    params: GetProductsRequestWithListing,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<GetProductsResponse>> {
    const result = await this.client.getProductsLegacy(params, inputHandler, {
      ...this.withSession('get_products', options),
    });
    this.retainSession(result);
    return result;
  }

  /** @internal Run final legacy get_products adaptation before an application-owned atomic mutation claim. */
  async getProductsLegacyWithPreDispatch(
    params: GetProductsRequest,
    beforeDispatch: BeforeProtocolDispatchHook<GetProductsResponse>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<GetProductsResponse>> {
    const result = await this.client.getProductsLegacyWithPreDispatch(params, beforeDispatch, inputHandler, {
      ...this.withSession('get_products', options),
    });
    this.retainSession(result);
    return result;
  }

  /** @deprecated Migration-only access to a legacy named-format catalog. */
  async listCreativeFormatsLegacy(
    params: ListCreativeFormatsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ListCreativeFormatsResponse>> {
    const result = await this.client.listCreativeFormatsLegacy(params, inputHandler, {
      ...this.withSession('list_creative_formats', options),
    });

    this.retainSession(result);

    return result;
  }

  /** @deprecated Migration-only access to legacy creative transformer declarations. */
  async listTransformersLegacy(
    params: ListTransformersRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ListTransformersResponse>> {
    const result = await this.client.listTransformersLegacy(params, inputHandler, {
      ...this.withSession('list_transformers', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Create a new media buy.
   *
   * Discover canonical `format_options[]` with `getProducts()`, select a
   * `format_option_id`, and send only canonical package and creative fields.
   * Compatibility translation for an older seller happens below this method.
   *
   * ```ts
   * const { data: { products } } = await agent.getProducts({ brief: '...' });
   * const product = products[0];
   * const format = product.format_options[0];
   *
   * await agent.createMediaBuy({
   *   packages: [{
   *     package_id: 'pkg-1',
   *     product_id: product.product_id,
   *     pricing_option_id: product.pricing_options[0].pricing_option_id,
   *     format_option_refs: [{
   *       scope: 'product',
   *       format_option_id: format.format_option_id
   *     }],
   *     creatives: [{
   *       creative_id: 'hero',
   *       format_kind: format.format_kind,
   *       format_option_ref: {
   *         scope: 'product',
   *         format_option_id: format.format_option_id
   *       },
   *       assets: { image: { url: 'https://cdn.example/hero.png' } }
   *     }],
   *     budget: { currency: 'USD', total: 5000 },
   *   }],
   *   // ...
   * });
   * ```
   *
   * **Inline creative fallback.** Sellers that do not advertise a creative
   * library (`supportsSyncCreatives(await agent.getCapabilities()) === false`)
   * can still accept package-scoped creative uploads when they advertise
   * `caps.features.inlineCreativeManagement`. Use
   * `inlineCreativesForPackages(packages, creatives, { assignments })` to
   * project `sync_creatives`-style creative assets into create-media-buy
   * package payloads without rewriting a raw `sync_creatives` call. If using
   * assignments for create payloads, give each package a stable key such as
   * `context.buyer_ref`, or pass a custom `packageId` resolver.
   *
   * Existing applications that still hold old named-format payloads must opt
   * into `createMediaBuyLegacy()` explicitly.
   */
  async createMediaBuy(
    params: MutatingRequestInput<CanonicalCreateMediaBuyInput>,
    inputHandler?: InputHandler,
    options?: CreativeDeliveryTaskOptions
  ): Promise<TaskResult<CanonicalCreativeResponse<CreateMediaBuyResponse>>> {
    const result = await this.client.createMediaBuy(params, inputHandler, {
      ...this.withSession('create_media_buy', options),
    });

    this.retainSession(result);

    return result;
  }

  /**
   * @deprecated Use `createMediaBuy`; this raw compatibility surface accepts legacy creative `format_id`.
   * Projection-only options are ignored.
   */
  async createMediaBuyLegacy(
    params: MutatingRequestInput<CreateMediaBuyRequest>,
    inputHandler?: InputHandler,
    options?: CreativeDeliveryTaskOptions
  ): Promise<TaskResult<CreateMediaBuyResponse>> {
    const result = await this.client.createMediaBuyLegacy(params, inputHandler, {
      ...this.withSession('create_media_buy', options),
    });
    this.retainSession(result);
    return result;
  }

  /** @internal Run deterministic legacy-create preflight before an application-owned atomic claim hook. */
  async createMediaBuyLegacyWithPreDispatch(
    params: MutatingRequestInput<CreateMediaBuyRequest>,
    beforeDispatch: BeforeProtocolDispatchHook<CreateMediaBuyResponse>,
    inputHandler?: InputHandler,
    options?: CreativeDeliveryTaskOptions
  ): Promise<TaskResult<CreateMediaBuyResponse>> {
    const result = await this.client.createMediaBuyLegacyWithPreDispatch(params, beforeDispatch, inputHandler, {
      ...this.withSession('create_media_buy', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Update an existing media buy.
   *
   * For sellers without a creative library but with
   * `caps.features.inlineCreativeManagement`, post-create creative replacement
   * can be represented as package-scoped inline `packages[].creatives` on this
   * request. Build the package patch with `inlineCreativesForPackages()` and
   * preflight it with `preflightUpdateMediaBuy(currentBuy, patch)` so
   * `available_actions[]` allows `replace_creative` before dispatch.
   * Use `format_kind` and `format_option_ref` for every creative in the patch;
   * the SDK handles any negotiated compatibility conversion.
   */
  async updateMediaBuy(
    params: MutatingRequestInput<CanonicalUpdateMediaBuyRequest>,
    inputHandler?: InputHandler,
    options?: CreativeDeliveryTaskOptions
  ): Promise<TaskResult<CanonicalCreativeResponse<UpdateMediaBuyResponse>>> {
    const result = await this.client.updateMediaBuy(params, inputHandler, {
      ...this.withSession('update_media_buy', options),
    });

    this.retainSession(result);

    return result;
  }

  /**
   * @deprecated Use `updateMediaBuy`; this raw compatibility surface accepts legacy creative `format_id`.
   * Projection-only options are ignored.
   */
  async updateMediaBuyLegacy(
    params: MutatingRequestInput<UpdateMediaBuyRequest>,
    inputHandler?: InputHandler,
    options?: CreativeDeliveryTaskOptions
  ): Promise<TaskResult<UpdateMediaBuyResponse>> {
    const result = await this.client.updateMediaBuyLegacy(params, inputHandler, {
      ...this.withSession('update_media_buy', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Sync creative assets into the seller's reusable creative library.
   *
   * This is library-scoped: assignments can reference packages, but a raw
   * `sync_creatives` request does not contain enough media-buy context for the
   * SDK to safely rewrite it into inline package creatives. When the seller
   * lacks `creative.has_creative_library` but does advertise
   * `media_buy.features.inline_creative_management`, use
   * `inlineCreativesForPackages()` with explicit package/media-buy context and
   * send a separate `create_media_buy` or `update_media_buy` request with its
   * own idempotency key. If neither capability is advertised, creative upload
   * is not available through this SDK helper surface.
   *
   * A sync request does not carry product declarations. When compatibility
   * translation needs seller selection metadata, pass
   * `options.creativeFormatProjection.selectorContainers` with the routed
   * package/product selectors. Assignments scope each creative to its package.
   */
  async syncCreatives(
    params: MutatingRequestInput<CanonicalSyncCreativesRequest>,
    inputHandler?: InputHandler,
    options?: SyncCreativesTaskOptions
  ): Promise<TaskResult<CanonicalCreativeResponse<SyncCreativesResponse>>> {
    const result = await this.client.syncCreatives(params, inputHandler, {
      ...this.withSession('sync_creatives', options),
    });

    this.retainSession(result);

    return result;
  }

  /**
   * @deprecated Use `syncCreatives`; this raw compatibility surface accepts legacy creative `format_id`.
   * Projection-only options are ignored.
   */
  async syncCreativesLegacy(
    params: MutatingRequestInput<SyncCreativesRequest>,
    inputHandler?: InputHandler,
    options?: SyncCreativesTaskOptions
  ): Promise<TaskResult<SyncCreativesResponse>> {
    const result = await this.client.syncCreativesLegacy(params, inputHandler, {
      ...this.withSession('sync_creatives', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * List creative assets
   */
  async listCreatives(
    params: CanonicalListCreativesRequest,
    inputHandler?: InputHandler,
    options?: CanonicalProjectionTaskOptions
  ): Promise<TaskResult<CanonicalListCreativesResponse>> {
    const result = await this.client.listCreatives(params, inputHandler, {
      ...options,
      ...this.withSession('list_creatives', options),
    });

    this.retainSession(result);
    return result;
  }

  /**
   * Return the unprojected `list_creatives` wire response.
   *
   * @deprecated Compatibility-only escape hatch for migration and protocol tooling.
   */
  async listCreativesLegacy(
    params: ListCreativesRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ListCreativesResponse>> {
    const result = await this.client.listCreativesLegacy(params, inputHandler, {
      ...this.withSession('list_creatives', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Get media buy status, creative approvals, and optional delivery snapshots
   */
  async getMediaBuys(
    params: GetMediaBuysRequest,
    inputHandler?: InputHandler,
    options?: CanonicalReadTaskOptions
  ): Promise<TaskResult<CanonicalCreativeResponse<GetMediaBuysResponse>>> {
    const result = await this.client.getMediaBuys(params, inputHandler, {
      ...this.withSession('get_media_buys', options),
    });

    this.retainSession(result);

    return result;
  }

  /**
   * Get media buy delivery information
   */
  async getMediaBuyDelivery(
    params: GetMediaBuyDeliveryRequest,
    inputHandler?: InputHandler,
    options?: CanonicalReadTaskOptions
  ): Promise<TaskResult<CanonicalCreativeResponse<GetMediaBuyDeliveryResponse>>> {
    const result = await this.client.getMediaBuyDelivery(params, inputHandler, {
      ...this.withSession('get_media_buy_delivery', options),
    });

    this.retainSession(result);

    return result;
  }

  /** Retrieve canonical creative-level and variant-level delivery metrics. */
  async getCreativeDelivery(
    params: GetCreativeDeliveryRequest,
    inputHandler?: InputHandler,
    options?: CanonicalProjectionTaskOptions
  ): Promise<TaskResult<CanonicalCreativeResponse<GetCreativeDeliveryResponse>>> {
    const result = await this.client.getCreativeDelivery(params, inputHandler, {
      ...options,
      ...this.withSession('get_creative_delivery', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Provide performance feedback
   */
  async providePerformanceFeedback(
    params: MutatingRequestInput<ProvidePerformanceFeedbackRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ProvidePerformanceFeedbackResponse>> {
    const result = await this.client.providePerformanceFeedback(params, inputHandler, {
      ...this.withSession('provide_performance_feedback', options),
    });

    this.retainSession(result);

    return result;
  }

  // ====== SIGNALS TASKS ======

  /**
   * Get audience signals
   */
  async getSignals(
    params: GetSignalsRequestWithListing,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<GetSignalsResponse>> {
    const result = await this.client.getSignals(params, inputHandler, this.withSession('get_signals', options));

    this.retainSession(result);

    return result;
  }

  /**
   * Activate audience signals
   */
  async activateSignal(
    params: MutatingRequestInput<ActivateSignalRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ActivateSignalResponse>> {
    const result = await this.client.activateSignal(params, inputHandler, {
      ...this.withSession('activate_signal', options),
    });

    this.retainSession(result);

    return result;
  }

  // ====== PROTOCOL TASKS ======

  /**
   * Get AdCP capabilities (v3 tool call)
   */
  async getAdcpCapabilities(
    params: GetAdCPCapabilitiesRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<GetAdCPCapabilitiesResponse>> {
    const result = await this.client.getAdcpCapabilities(params, inputHandler, {
      ...this.withSession('get_adcp_capabilities', options),
    });

    this.retainSession(result);

    return result;
  }

  /**
   * Get normalized capabilities with v2/v3 fallback
   *
   * For v3 servers: calls get_adcp_capabilities tool
   * For v2 servers: builds synthetic capabilities from tool list
   */
  async getCapabilities(options?: Pick<TaskOptions, 'signal' | 'transport'>): Promise<AdcpCapabilities> {
    return this.client.getCapabilities(options);
  }

  /**
   * Resolve the creative wire mode used by canonical writes without sending a
   * mutation. Uses capabilities, this tool's input schema, and the client wire
   * pin. Older peers with insufficient evidence return `unknown`; a matching
   * seller-advertised product option can establish canonical delivery for an
   * individual 3.1 write. Otherwise projection requires an unambiguous legacy
   * reference. Conflicting evidence
   * or unproven support with a 3.2+ buyer pin throws `CreativeFormatCapabilityError`.
   */
  async resolveCreativeFormatWireMode(
    taskType: 'sync_creatives' | 'create_media_buy' | 'update_media_buy',
    options?: Pick<TaskOptions, 'signal' | 'transport'>
  ): Promise<CreativeFormatWireMode> {
    return this.client.resolveCreativeFormatWireMode(taskType, options);
  }

  /** Scope token for a tenant-bound, application-owned capability preflight. */
  getCapabilityEvidenceScope(): import('./SingleAgentClient').CapabilityEvidenceScope {
    return this.client.getCapabilityEvidenceScope();
  }

  /** Drop this client's discovery evidence and its shared `discoveryCache` entry. */
  invalidateDiscoveryCache(options?: Pick<TaskOptions, 'transport'>): Promise<void> {
    return this.client.invalidateDiscoveryCache(options);
  }

  /** Pre-seed the shared `discoveryCache` so peer clients skip discovery within the TTL. */
  primeDiscoveryCache(seed: import('./SingleAgentClient').AgentDiscoverySeed): Promise<boolean> {
    return this.client.primeDiscoveryCache(seed);
  }

  /** Install fresh capability evidence without making a redundant probe. */
  primeCapabilities(snapshot: import('./SingleAgentClient').CapabilityEvidenceSnapshot): boolean {
    return this.client.primeCapabilities(snapshot);
  }

  /**
   * Return the seller's declared `adcp.idempotency.replay_ttl_seconds`, or
   * throw when a v3 seller omits the (required) declaration.
   *
   */
  async getIdempotencyReplayTtlSeconds(): Promise<number | undefined> {
    return this.client.getIdempotencyReplayTtlSeconds();
  }

  /**
   * Assert that the seller's capabilities corroborate this client's pinned
   * AdCP major (per `getAdcpVersion()`). Throws `VersionUnsupportedError`
   * otherwise.
   */
  async requireSupportedMajor(taskType: string = 'request'): Promise<void> {
    return this.client.requireSupportedMajor(taskType);
  }

  /**
   * Deprecated alias for {@link requireSupportedMajor}.
   * @deprecated Use `requireSupportedMajor()` instead.
   */
  async requireV3(taskType: string = 'request'): Promise<void> {
    return this.client.requireSupportedMajor(taskType);
  }

  /** Preview a creative using canonical capability or creative-library identity. */
  async previewCreative(
    params: CanonicalPreviewCreativeRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<CanonicalPreviewCreativeResponse>> {
    const result = await this.client.previewCreative(params, inputHandler, {
      ...this.withSession('preview_creative', options),
    });
    this.retainSession(result);
    return result;
  }

  /** @deprecated Migration-only access to legacy `format_id`-based creative preview. */
  async previewCreativeLegacy(
    params: PreviewCreativeRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<PreviewCreativeResponse>> {
    const result = await this.client.previewCreativeLegacy(params, inputHandler, {
      ...this.withSession('preview_creative', options),
    });
    this.retainSession(result);
    return result;
  }

  /** @deprecated Migration-only access to legacy `target_format_id`-based creative building. */
  async buildCreativeLegacy(
    params: MutatingRequestInput<BuildCreativeRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<BuildCreativeResponse>> {
    const result = await this.client.buildCreativeLegacy(params, inputHandler, {
      ...this.withSession('build_creative', options),
    });
    this.retainSession(result);
    return result;
  }

  // ====== ACCOUNT & AUDIENCE TASKS ======

  /** Read the durable change feed for one account. */
  async listAccountChanges(
    params: ListAccountChangesRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ListAccountChangesResponse>> {
    const result = await this.client.listAccountChanges(params, inputHandler, {
      ...this.withSession('list_account_changes', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * List accounts
   */
  async listAccounts(
    params: ListAccountsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ListAccountsResponse>> {
    const result = await this.client.listAccounts(params, inputHandler, {
      ...this.withSession('list_accounts', options),
    });
    this.retainSession(result);
    return result;
  }

  /** Resolve the seller's account contract into a reusable wire account reference. */
  async resolveAccount(
    hints: ResolveAccountOptions & { includeDetails: true },
    options?: TaskOptions
  ): Promise<ResolveAccountResult>;
  async resolveAccount(
    hints?: ResolveAccountOptions & { includeDetails?: false },
    options?: TaskOptions
  ): Promise<AccountReference>;
  async resolveAccount(
    hints: ResolveAccountOptions & { includeDetails?: boolean },
    options?: TaskOptions
  ): Promise<AccountReference | ResolveAccountResult>;
  async resolveAccount(
    hints: ResolveAccountOptions & { includeDetails?: boolean } = {},
    options?: TaskOptions
  ): Promise<AccountReference | ResolveAccountResult> {
    return this.client.resolveAccount(hints, this.withSession('resolve_account', options), result =>
      this.retainSession(result)
    );
  }

  /**
   * Sync accounts
   */
  async syncAccounts(
    params: MutatingRequestInput<SyncAccountsRequest>,
    inputHandler?: InputHandler,
    options?: SyncAccountsTaskOptions
  ): Promise<TaskResult<SyncAccountsResponse>> {
    const result = await this.client.syncAccounts(params, inputHandler, {
      ...this.withSession('sync_accounts', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Sync audiences
   */
  async syncAudiences(
    params: MutatingRequestInput<SyncAudiencesRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<SyncAudiencesResponse>> {
    const result = await this.client.syncAudiences(params, inputHandler, {
      ...this.withSession('sync_audiences', options),
    });
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP acquire_rights tool. */
  async acquireRights(
    params: MutatingRequestInput<CoreTypes.AcquireRightsRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<CoreTypes.AcquireRightsResponse>> {
    const result = await this.client.executeTask(
      'acquire_rights',
      params,
      inputHandler,
      this.withSession('acquire_rights', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Generate, transform, refine, retrieve, or adapt creative manifests for advertised creative capabilities. */
  async buildCreative(
    params: MutatingRequestInput<ToolTypes.BuildCreativeRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.BuildCreativeResponse>> {
    const result = await this.client.executeTask(
      'build_creative',
      params,
      inputHandler,
      this.withSession('build_creative', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP calibrate_content tool. */
  async calibrateContent(
    params: MutatingRequestInput<ToolTypes.CalibrateContentRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.CalibrateContentResponse>> {
    const result = await this.client.executeTask(
      'calibrate_content',
      params,
      inputHandler,
      this.withSession('calibrate_content', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP check_governance tool. */
  async checkGovernance(
    params: ToolTypes.CheckGovernanceRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.CheckGovernanceResponse>> {
    const result = await this.client.executeTask(
      'check_governance',
      params,
      inputHandler,
      this.withSession('check_governance', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Control a seller compliance scenario. Intended for conformance testing. */
  async complyTestController(
    params: ToolTypes.ComplyTestControllerRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.ComplyTestControllerResponse>> {
    const result = await this.client.executeTask(
      'comply_test_controller',
      params,
      inputHandler,
      this.withSession('comply_test_controller', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP create_collection_list tool. */
  async createCollectionList(
    params: MutatingRequestInput<ToolTypes.CreateCollectionListRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.CreateCollectionListResponse>> {
    const result = await this.client.executeTask(
      'create_collection_list',
      params,
      inputHandler,
      this.withSession('create_collection_list', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP create_content_standards tool. */
  async createContentStandards(
    params: MutatingRequestInput<ToolTypes.CreateContentStandardsRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.CreateContentStandardsResponse>> {
    const result = await this.client.executeTask(
      'create_content_standards',
      params,
      inputHandler,
      this.withSession('create_content_standards', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP delete_collection_list tool. */
  async deleteCollectionList(
    params: MutatingRequestInput<ToolTypes.DeleteCollectionListRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.DeleteCollectionListResponse>> {
    const result = await this.client.executeTask(
      'delete_collection_list',
      params,
      inputHandler,
      this.withSession('delete_collection_list', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Retrieve spend, credit or balance status, and invoice history for an operator-billed account. */
  async getAccountFinancials(
    params: ToolTypes.GetAccountFinancialsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.GetAccountFinancialsResponse>> {
    const result = await this.client.executeTask(
      'get_account_financials',
      params,
      inputHandler,
      this.withSession('get_account_financials', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP get_brand_identity tool. */
  async getBrandIdentity(
    params: CoreTypes.GetBrandIdentityRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<CoreTypes.GetBrandIdentityResponse>> {
    const result = await this.client.executeTask(
      'get_brand_identity',
      params,
      inputHandler,
      this.withSession('get_brand_identity', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP get_collection_list tool. */
  async getCollectionList(
    params: ToolTypes.GetCollectionListRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.GetCollectionListResponse>> {
    const result = await this.client.executeTask(
      'get_collection_list',
      params,
      inputHandler,
      this.withSession('get_collection_list', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP get_content_standards tool. */
  async getContentStandards(
    params: ToolTypes.GetContentStandardsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.GetContentStandardsResponse>> {
    const result = await this.client.executeTask(
      'get_content_standards',
      params,
      inputHandler,
      this.withSession('get_content_standards', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Evaluate a creative manifest and return scored safety, content, quality, and governance features. */
  async getCreativeFeatures(
    params: ToolTypes.GetCreativeFeaturesRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.GetCreativeFeaturesResponse>> {
    const result = await this.client.executeTask(
      'get_creative_features',
      params,
      inputHandler,
      this.withSession('get_creative_features', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP get_media_buy_artifacts tool. */
  async getMediaBuyArtifacts(
    params: ToolTypes.GetMediaBuyArtifactsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.GetMediaBuyArtifactsResponse>> {
    const result = await this.client.executeTask(
      'get_media_buy_artifacts',
      params,
      inputHandler,
      this.withSession('get_media_buy_artifacts', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP get_plan_audit_logs tool. */
  async getPlanAuditLogs(
    params: ToolTypes.GetPlanAuditLogsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions & { agent?: AgentConfig }
  ): Promise<TaskResult<ToolTypes.GetPlanAuditLogsResponse>> {
    const result = await this.client.getPlanAuditLogs(
      params,
      inputHandler,
      this.withSession('get_plan_audit_logs', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Check reporting health, enumerate expected periods and all retained revisions, or resolve one exact reporting revision. */
  async getReportingStatus(
    params: ToolTypes.GetReportingStatusRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.GetReportingStatusResponse>> {
    const result = await this.client.executeTask(
      'get_reporting_status',
      params,
      inputHandler,
      this.withSession('get_reporting_status', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP get_rights tool. */
  async getRights(
    params: CoreTypes.GetRightsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<CoreTypes.GetRightsResponse>> {
    const result = await this.client.executeTask(
      'get_rights',
      params,
      inputHandler,
      this.withSession('get_rights', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP list_collection_lists tool. */
  async listCollectionLists(
    params: ToolTypes.ListCollectionListsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.ListCollectionListsResponse>> {
    const result = await this.client.executeTask(
      'list_collection_lists',
      params,
      inputHandler,
      this.withSession('list_collection_lists', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP list_content_standards tool. */
  async listContentStandards(
    params: ToolTypes.ListContentStandardsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.ListContentStandardsResponse>> {
    const result = await this.client.executeTask(
      'list_content_standards',
      params,
      inputHandler,
      this.withSession('list_content_standards', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP list_creative_formats tool. */
  async listCreativeFormats(
    params: ToolTypes.ListCreativeFormatsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.ListCreativeFormatsResponse>> {
    const result = await this.client.executeTask(
      'list_creative_formats',
      params,
      inputHandler,
      this.withSession('list_creative_formats', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Discover account-scoped creative transformers and their selectable configuration options. */
  async listTransformers(
    params: ToolTypes.ListTransformersRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.ListTransformersResponse>> {
    const result = await this.client.executeTask(
      'list_transformers',
      params,
      inputHandler,
      this.withSession('list_transformers', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Log batches of marketing events against a configured event source for measurement and attribution. */
  async logEvent(
    params: MutatingRequestInput<ToolTypes.LogEventRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.LogEventResponse>> {
    const result = await this.client.executeTask(
      'log_event',
      params,
      inputHandler,
      this.withSession('log_event', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP report_plan_outcome tool. */
  async reportPlanOutcome(
    params: MutatingRequestInput<ToolTypes.ReportPlanOutcomeRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.ReportPlanOutcomeResponse>> {
    const result = await this.client.executeTask(
      'report_plan_outcome',
      params,
      inputHandler,
      this.withSession('report_plan_outcome', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Report vendor-service consumption and final measurements for revenue tracking and billing reconciliation. */
  async reportUsage(
    params: MutatingRequestInput<ToolTypes.ReportUsageRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.ReportUsageResponse>> {
    const result = await this.client.executeTask(
      'report_usage',
      params,
      inputHandler,
      this.withSession('report_usage', options)
    );
    this.retainSession(result);
    return result;
  }

  /**
   * Open or change an advertiser account through the seller's account-request
   * lifecycle (experimental `account.requests`, AdCP 3.3). Read requests back
   * through `listAccounts({ include_requests: true })`.
   */
  async requestAccount(
    params: MutatingRequestInput<ToolTypes.RequestAccountRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.RequestAccountResponse>> {
    const result = await this.client.requestAccount(params, inputHandler, this.withSession('request_account', options));
    this.retainSession(result);
    return result;
  }

  /** Raise a seller-action issue report against an authorized media buy (AdCP 3.3). */
  async reportMediaBuyIssue(
    params: MutatingRequestInput<ToolTypes.ReportMediaBuyIssueRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.ReportMediaBuyIssueResponse>> {
    const result = await this.client.reportMediaBuyIssue(
      params,
      inputHandler,
      this.withSession('report_media_buy_issue', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Read the latest seller-owned state of one media-buy issue (AdCP 3.3). */
  async getMediaBuyIssue(
    params: ToolTypes.GetMediaBuyIssueRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.GetMediaBuyIssueResponse>> {
    const result = await this.client.getMediaBuyIssue(
      params,
      inputHandler,
      this.withSession('get_media_buy_issue', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP search_brands tool. */
  async searchBrands(
    params: CoreTypes.SearchBrandsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<CoreTypes.SearchBrandsResponse>> {
    const result = await this.client.executeTask(
      'search_brands',
      params,
      inputHandler,
      this.withSession('search_brands', options)
    );
    this.retainSession(result);
    return result;
  }

  /** List or synchronize buyer-managed account catalog feeds, suppress or restore specific items, and read current availability state. */
  async syncCatalogs(
    params: MutatingRequestInput<ToolTypes.SyncCatalogsRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.SyncCatalogsResponse>> {
    const result = await this.client.executeTask(
      'sync_catalogs',
      params,
      inputHandler,
      this.withSession('sync_catalogs', options)
    );
    this.retainSession(result);
    return result;
  }

  /** List or synchronize account event sources with upsert and optional replacement semantics. */
  async syncEventSources(
    params: MutatingRequestInput<ToolTypes.SyncEventSourcesRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.SyncEventSourcesResponse>> {
    const result = await this.client.executeTask(
      'sync_event_sources',
      params,
      inputHandler,
      this.withSession('sync_event_sources', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Bind or replace the governance agent used for approval across specific advertiser accounts. */
  async syncGovernance(
    params: MutatingRequestInput<ToolTypes.SyncGovernanceRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.SyncGovernanceResponse>> {
    const result = await this.client.executeTask(
      'sync_governance',
      params,
      inputHandler,
      this.withSession('sync_governance', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP sync_plans tool. */
  async syncPlans(
    params: MutatingRequestInput<ToolTypes.SyncPlansRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions & { agent?: AgentConfig }
  ): Promise<TaskResult<ToolTypes.SyncPlansResponse>> {
    const result = await this.client.syncPlans(params, inputHandler, this.withSession('sync_plans', options));
    this.retainSession(result);
    return result;
  }

  /** Record a consumer's independently verified reporting totals and destination evidence in the seller ledger. */
  async syncReportingReceipts(
    params: MutatingRequestInput<ToolTypes.SyncReportingReceiptsRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.SyncReportingReceiptsResponse>> {
    const result = await this.client.executeTask(
      'sync_reporting_receipts',
      params,
      inputHandler,
      this.withSession('sync_reporting_receipts', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Tell a seller whether expected reporting was received, omitted, missing, unreadable, or contradictory. */
  async syncReportingStatus(
    params: MutatingRequestInput<ToolTypes.SyncReportingStatusRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.SyncReportingStatusResponse>> {
    const result = await this.client.executeTask(
      'sync_reporting_status',
      params,
      inputHandler,
      this.withSession('sync_reporting_status', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP update_collection_list tool. */
  async updateCollectionList(
    params: MutatingRequestInput<ToolTypes.UpdateCollectionListRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.UpdateCollectionListResponse>> {
    const result = await this.client.executeTask(
      'update_collection_list',
      params,
      inputHandler,
      this.withSession('update_collection_list', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP update_content_standards tool. */
  async updateContentStandards(
    params: MutatingRequestInput<ToolTypes.UpdateContentStandardsRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.UpdateContentStandardsResponse>> {
    const result = await this.client.executeTask(
      'update_content_standards',
      params,
      inputHandler,
      this.withSession('update_content_standards', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP update_rights tool. */
  async updateRights(
    params: MutatingRequestInput<CoreTypes.UpdateRightsRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<CoreTypes.UpdateRightsResponse>> {
    const result = await this.client.executeTask(
      'update_rights',
      params,
      inputHandler,
      this.withSession('update_rights', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP validate_content_delivery tool. */
  async validateContentDelivery(
    params: ToolTypes.ValidateContentDeliveryRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.ValidateContentDeliveryResponse>> {
    const result = await this.client.executeTask(
      'validate_content_delivery',
      params,
      inputHandler,
      this.withSession('validate_content_delivery', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Preflight a creative manifest against canonical formats, products, third-party formats, or agent capabilities. */
  async validateInput(
    params: ToolTypes.ValidateInputRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.ValidateInputResponse>> {
    const result = await this.client.executeTask(
      'validate_input',
      params,
      inputHandler,
      this.withSession('validate_input', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP validate_property_delivery tool. */
  async validatePropertyDelivery(
    params: CoreTypes.ValidatePropertyDeliveryRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<CoreTypes.ValidatePropertyDeliveryResponse>> {
    const result = await this.client.executeTask(
      'validate_property_delivery',
      params,
      inputHandler,
      this.withSession('validate_property_delivery', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP verify_brand_claim tool. */
  async verifyBrandClaim(
    params: CoreTypes.VerifyBrandClaimRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<CoreTypes.VerifyBrandClaimResponse>> {
    const result = await this.client.executeTask(
      'verify_brand_claim',
      params,
      inputHandler,
      this.withSession('verify_brand_claim', options)
    );
    this.retainSession(result);
    return result;
  }

  /** Execute the AdCP verify_brand_claims tool. */
  async verifyBrandClaims(
    params: CoreTypes.VerifyBrandClaimsRequestBulk,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<CoreTypes.VerifyBrandClaimsResponseBulk>> {
    const result = await this.client.executeTask(
      'verify_brand_claims',
      params,
      inputHandler,
      this.withSession('verify_brand_claims', options)
    );
    this.retainSession(result);
    return result;
  }

  // ====== GOVERNANCE TASKS ======

  /**
   * Create a property list
   */
  async createPropertyList(
    params: MutatingRequestInput<CreatePropertyListRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<CreatePropertyListResponse>> {
    const result = await this.client.createPropertyList(params, inputHandler, {
      ...this.withSession('create_property_list', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Get a property list
   */
  async getPropertyList(
    params: GetPropertyListRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<GetPropertyListResponse>> {
    const result = await this.client.getPropertyList(params, inputHandler, {
      ...this.withSession('get_property_list', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Update a property list
   */
  async updatePropertyList(
    params: MutatingRequestInput<UpdatePropertyListRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<UpdatePropertyListResponse>> {
    const result = await this.client.updatePropertyList(params, inputHandler, {
      ...this.withSession('update_property_list', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * List property lists
   */
  async listPropertyLists(
    params: ListPropertyListsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ListPropertyListsResponse>> {
    const result = await this.client.listPropertyLists(params, inputHandler, {
      ...this.withSession('list_property_lists', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Delete a property list
   */
  async deletePropertyList(
    params: MutatingRequestInput<DeletePropertyListRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<DeletePropertyListResponse>> {
    const result = await this.client.deletePropertyList(params, inputHandler, {
      ...this.withSession('delete_property_list', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * List content standards
   */
  async listContentStandardsLegacy(
    params: ListContentStandardsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ListContentStandardsResponse>> {
    const result = await this.client.listContentStandardsLegacy(params, inputHandler, {
      ...this.withSession('list_content_standards', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Get content standards
   */
  async getContentStandardsLegacy(
    params: GetContentStandardsRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<GetContentStandardsResponse>> {
    const result = await this.client.getContentStandardsLegacy(params, inputHandler, {
      ...this.withSession('get_content_standards', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Calibrate content against standards
   */
  async calibrateContentLegacy(
    params: MutatingRequestInput<CalibrateContentRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<CalibrateContentResponse>> {
    const result = await this.client.calibrateContentLegacy(params, inputHandler, {
      ...this.withSession('calibrate_content', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Validate content delivery
   */
  async validateContentDeliveryLegacy(
    params: ValidateContentDeliveryRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ValidateContentDeliveryResponse>> {
    const result = await this.client.validateContentDeliveryLegacy(params, inputHandler, {
      ...this.withSession('validate_content_delivery', options),
    });
    this.retainSession(result);
    return result;
  }

  // ====== SPONSORED INTELLIGENCE TASKS ======

  /**
   * Get an SI offering
   */
  async siGetOffering(
    params: SIGetOfferingRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<SIGetOfferingResponse>> {
    const result = await this.client.siGetOffering(params, inputHandler, {
      ...this.withSession('si_get_offering', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Initiate an SI session
   */
  async siInitiateSession(
    params: MutatingRequestInput<SIInitiateSessionRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<SIInitiateSessionResponse>> {
    const result = await this.client.siInitiateSession(params, inputHandler, {
      ...this.withSession('si_initiate_session', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Send a message in an SI session
   */
  async siSendMessage(
    params: MutatingRequestInput<SISendMessageRequest>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<SISendMessageResponse>> {
    const result = await this.client.siSendMessage(params, inputHandler, {
      ...this.withSession('si_send_message', options),
    });
    this.retainSession(result);
    return result;
  }

  /**
   * Terminate an SI session
   */
  async siTerminateSession(
    params: SITerminateSessionRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<SITerminateSessionResponse>> {
    const result = await this.client.siTerminateSession(params, inputHandler, {
      ...this.withSession('si_terminate_session', options),
    });
    this.retainSession(result);
    return result;
  }

  // ====== CONVERSATION MANAGEMENT ======

  /**
   * Continue the conversation with a natural language message
   *
   * @param message - Natural language message to send to the agent
   * @param inputHandler - Handler for any clarification requests
   *
   * @example
   * ```typescript
   * const agent = multiClient.agent('my-agent');
   * await agent.getProducts({ brief: 'Tech products' });
   *
   * // Continue the conversation
   * const refined = await agent.continueConversation(
   *   'Focus only on laptops under $1000'
   * );
   * ```
   */
  async continueConversation<T = any>(
    message: string,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<T>> {
    if (!this.currentContextId) {
      throw new Error('No active conversation to continue. Start with a task method first.');
    }

    const result = await this.client.continueConversation<T>(message, this.currentContextId, inputHandler);

    this.retainSession(result);

    return result;
  }

  /**
   * Resume an exact deferred continuation through this agent's configured
   * durable storage and settlement coordinator.
   *
   * Reconstruct the {@link AgentClient} and negotiate any owning lifecycle
   * coordinator before calling this method after a process restart. Delegating
   * through the owned {@link SingleAgentClient} preserves trusted-agent
   * resolution, committed-settlement recovery, response finalization, and
   * completion handlers. The resumed result also updates this wrapper's A2A
   * conversation and pending-task bookkeeping like task-specific methods do.
   *
   * @param token - Opaque deferred continuation token returned by the SDK
   * @param input - Human- or application-provided answer for the paused task
   */
  async resumeDeferredTask<T = any>(token: string, input: unknown): Promise<TaskResult<T>> {
    const result = await this.client.resumeDeferredTask<T>(token, input);
    this.retainSession(result);
    return result;
  }

  /**
   * Get the full conversation history
   */
  getHistory(): Message[] | undefined {
    if (!this.currentContextId) {
      return undefined;
    }
    return this.client.getConversationHistory(this.currentContextId);
  }

  /**
   * Clear the conversation context (start fresh).
   *
   * Equivalent to `resetContext()` — clears both the retained `contextId`
   * and any pending server-side `taskId`, and drops cached history.
   */
  clearContext(): void {
    this.resetContext();
  }

  /**
   * Reset conversation state. Call with no args to start a fresh
   * conversation; pass a seed to rehydrate a persisted session id (e.g.,
   * across a process restart).
   *
   * Always clears the retained pending-task handle — a persisted `contextId`
   * places the next send into the same server-side session, but any old
   * `taskId` is stale.
   */
  resetContext(seed?: string): void {
    if (this.currentContextId) {
      this.client.clearConversationHistory(this.currentContextId);
    }
    this.currentContextId = seed;
    this.pendingTask = undefined;
  }

  /**
   * Get the current conversation context ID
   */
  getContextId(): string | undefined {
    return this.currentContextId;
  }

  /**
   * Get the live A2A transport `Task.id` from the last resumable
   * non-terminal response, if any. This is the identifier eligible for
   * `Message.taskId` threading; it is not the AdCP work handle used by
   * `tasks/get` (see `TaskResult.metadata.serverTaskId`). Cleared when the
   * A2A task reaches a terminal state.
   *
   * Process-restart rehydration intentionally accepts only a context ID via
   * `resetContext(id)`: a previously live transport task may be stale after
   * restart and is not restored automatically.
   */
  getPendingTaskId(): string | undefined {
    return this.pendingTask?.taskId;
  }

  /**
   * Set a specific conversation context ID
   */
  setContextId(contextId: string): void {
    this.currentContextId = contextId;
  }

  // ====== AGENT INFORMATION ======

  /**
   * Get the agent configuration
   */
  getAgent(): AgentConfig {
    return this.client.getAgent();
  }

  /**
   * Get the agent ID
   */
  getAgentId(): string {
    return this.client.getAgentId();
  }

  /**
   * Get the agent name
   */
  getAgentName(): string {
    return this.client.getAgentName();
  }

  /**
   * Get the agent protocol
   */
  getProtocol(): 'mcp' | 'a2a' {
    return this.client.getProtocol();
  }

  /** Resolved MCP endpoint already used by this client; never performs discovery. */
  getDiscoveredMcpEndpoint(): string | undefined {
    return this.client.getDiscoveredMcpEndpoint();
  }

  /**
   * Get the canonical base URL for this agent
   *
   * Returns the canonical URL if already resolved, or computes it synchronously.
   * For guaranteed canonical URL (especially for A2A), use resolveCanonicalUrl() first.
   */
  getCanonicalUrl(): string {
    return this.client.getCanonicalUrl();
  }

  /**
   * Resolve and return the canonical base URL for this agent
   *
   * For A2A: Fetches the agent card and uses its 'url' field
   * For MCP: Performs endpoint discovery and strips /mcp suffix
   *
   * **Not supported on in-process instances** (created via `fromMCPClient`).
   * Use `getAgentId()` / `getAgentName()` for identification instead.
   */
  async resolveCanonicalUrl(): Promise<string> {
    if (this._isInProcess) {
      throw new Error(
        'resolveCanonicalUrl() is not supported on in-process AgentClient instances. ' +
          'Use getAgentId() or getAgentName() to identify this client.'
      );
    }
    return this.client.resolveCanonicalUrl();
  }

  /**
   * Check if this agent is the same as another agent by canonical URL
   */
  isSameAgent(other: AgentConfig | AgentClient): boolean {
    if (other instanceof AgentClient) {
      // Compare using the other client's agent config
      return this.client.isSameAgent(other.getAgent());
    }
    return this.client.isSameAgent(other);
  }

  /**
   * Async version that resolves canonical URLs first for more accurate comparison
   */
  async isSameAgentResolved(other: AgentConfig | AgentClient): Promise<boolean> {
    const otherIsInProcess = other instanceof AgentClient && other._isInProcess;
    if (this._isInProcess || otherIsInProcess) {
      // In-process agents have no canonical URL to resolve — compare sentinel IDs instead.
      const thisId = this.getAgentId();
      const otherId = other instanceof AgentClient ? other.getAgentId() : other.id;
      return thisId === otherId;
    }
    if (other instanceof AgentClient) {
      // Resolve both sides first
      await this.resolveCanonicalUrl();
      await other.resolveCanonicalUrl();
      // Then compare using the resolved agent config
      return this.client.isSameAgent(other.getAgent());
    }
    return this.client.isSameAgentResolved(other);
  }

  /**
   * Get the fully resolved agent configuration with canonical URL
   */
  async getResolvedAgent(): Promise<AgentConfig> {
    return this.client.getResolvedAgent();
  }

  /**
   * Get agent information including capabilities
   */
  async getAgentInfo(options?: Pick<TaskOptions, 'signal' | 'transport'>) {
    return this.client.getAgentInfo(options);
  }

  /**
   * Check if there's an active conversation
   */
  hasActiveConversation(): boolean {
    return this.currentContextId !== undefined;
  }

  /**
   * Get active tasks for this agent
   */
  getActiveTasks() {
    return this.client.getActiveTasks().map(assertNativeRequestProposalsTask);
  }

  // ====== GENERIC TASK EXECUTION ======

  /**
   * Rebuild a polling handle for a persisted seller task. Reuse operationId
   * from the original TaskResult.metadata.taskId to correlate its lifecycle.
   * The handle provides track() and waitForCompletion(); polling itself does
   * not create new protocol activity records. Results retain seller tool shapes.
   */
  trackTask<T = unknown>(request: TrackTaskRequest): Promise<TrackedTask<T>> {
    return this.client.trackTask<T>(request);
  }

  /**
   * Execute any ADCP task by name with full type safety
   *
   * @example
   * ```typescript
   * // ✅ TYPE-SAFE: Automatic response type inference
   * const result = await agent.executeTask('get_products', params);
   * // result is TaskResult<CanonicalGetProductsResponse> - no casting needed!
   *
   * // ✅ CUSTOM TYPES: For non-standard tasks
   * const customResult = await agent.executeCustomTask<MyCustomResponse>('custom_task', params);
   * ```
   */
  async executeTask<K extends AdcpTaskName>(
    taskName: K,
    params: TaskRequestFor<K>,
    inputHandler?: InputHandler,
    options?: TaskOptions & { agent?: K extends 'sync_plans' | 'get_plan_audit_logs' ? AgentConfig : never }
  ): Promise<TaskResult<TaskResponseTypeMap[K]>>;

  async executeTask(
    taskName: string,
    params: Record<string, unknown>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<unknown>> {
    switch (taskName) {
      case 'get_products':
        return this.getProducts(params as CanonicalGetProductsRequest, inputHandler, options);
      case 'request_proposals':
        return (await this.requestProposals(
          params as MutatingRequestInput<RequestProposalsRequest>,
          inputHandler,
          options
        )) as TaskResult<unknown>;
      case 'refine_proposals':
        return (await this.refineProposals(
          params as RefineProposalsInput,
          inputHandler,
          options
        )) as TaskResult<unknown>;
      case 'create_media_buy':
        return (await this.createMediaBuy(
          params as MutatingRequestInput<CanonicalCreateMediaBuyInput>,
          inputHandler,
          options
        )) as TaskResult<unknown>;
      case 'update_media_buy':
        return (await this.updateMediaBuy(
          params as MutatingRequestInput<CanonicalUpdateMediaBuyRequest>,
          inputHandler,
          options
        )) as TaskResult<unknown>;
      case 'sync_creatives':
        return (await this.syncCreatives(
          params as MutatingRequestInput<CanonicalSyncCreativesRequest>,
          inputHandler,
          options
        )) as TaskResult<unknown>;
      case 'list_creatives':
        return this.listCreatives(params as CanonicalListCreativesRequest, inputHandler, options);
      case 'get_media_buys':
        return this.getMediaBuys(params as GetMediaBuysRequest, inputHandler, options);
      case 'get_media_buy_delivery':
        return this.getMediaBuyDelivery(params as GetMediaBuyDeliveryRequest, inputHandler, options);
      case 'get_creative_delivery':
        return this.getCreativeDelivery(params as GetCreativeDeliveryRequest, inputHandler, options);
      case 'preview_creative':
        return this.previewCreative(params as CanonicalPreviewCreativeRequest, inputHandler, options);
      case 'sync_plans':
        return this.syncPlans(params as MutatingRequestInput<SyncPlansRequest>, inputHandler, options);
      case 'get_plan_audit_logs':
        return this.getPlanAuditLogs(params as GetPlanAuditLogsRequest, inputHandler, options);
      case 'get_principal':
        return this.getPrincipal(params as GetPrincipalRequest, inputHandler, options);
      case 'sync_principal':
        return this.syncPrincipal(params as MutatingRequestInput<SyncPrincipalRequest>, inputHandler, options);
    }
    const result = await this.client.executeTaskLegacy(taskName, params, inputHandler, {
      ...this.withSession(taskName, options),
    });

    this.retainSession(result);

    return result;
  }

  /** Execute an extension task that is not part of the standard AdCP task set. */
  async executeCustomTask<T = unknown>(
    taskName: string,
    params: Record<string, unknown>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<T>> {
    const result = await this.client.executeCustomTask<T>(taskName, params, inputHandler, {
      ...this.withSession(taskName, options),
    });

    this.retainSession(result);
    return result;
  }

  /**
   * Explicit raw-task compatibility escape hatch for conformance and migration tooling.
   * @deprecated Application code should use typed primary methods or `executeTask()`.
   */
  async executeTaskLegacy<T = unknown>(
    taskName: string,
    params: Record<string, unknown>,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<T>> {
    const result = await this.client.executeTaskLegacy<T>(taskName, params, inputHandler, {
      ...this.withSession(taskName, options),
    });
    this.retainSession(result);
    return result;
  }

  // ====== TASK MANAGEMENT DELEGATION ======

  /**
   * List all tasks for this agent
   */
  /** Query the seller's typed AdCP list_tasks tool. Pass {} for an unfiltered query. */
  listTasks(
    params: ToolTypes.ListTasksRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskResult<ToolTypes.ListTasksResponse>>;
  /** List local tasks only. Pass {} to query the seller's list_tasks tool. */
  listTasks(): Promise<TaskInfo[]>;
  async listTasks(
    params?: ToolTypes.ListTasksRequest,
    inputHandler?: InputHandler,
    options?: TaskOptions
  ): Promise<TaskInfo[] | TaskResult<ToolTypes.ListTasksResponse>> {
    if (params !== undefined) return this.executeTask('list_tasks', params, inputHandler, options);
    return (await this.client.listTasks()).map(assertNativeRequestProposalsTask);
  }

  /**
   * Get detailed information about a specific task
   */
  async getTaskInfo(taskId: string): Promise<TaskInfo | null> {
    const task = await this.client.getTaskInfo(taskId);
    return task ? assertNativeRequestProposalsTask(task) : null;
  }

  /**
   * Subscribe to task notifications for this agent
   */
  onTaskUpdate(callback: (task: TaskInfo) => void): () => void {
    return this.client.onTaskUpdate(task => callback(assertNativeRequestProposalsTask(task)));
  }

  /**
   * Subscribe to all task events
   */
  onTaskEvents(callbacks: {
    onTaskCreated?: (task: TaskInfo) => void;
    onTaskUpdated?: (task: TaskInfo) => void;
    onTaskCompleted?: (task: TaskInfo) => void;
    onTaskFailed?: (task: TaskInfo, error: string) => void;
  }): () => void {
    const safe = (task: TaskInfo): TaskInfo => assertNativeRequestProposalsTask(task);
    return this.client.onTaskEvents({
      ...(callbacks.onTaskCreated && { onTaskCreated: task => callbacks.onTaskCreated!(safe(task)) }),
      ...(callbacks.onTaskUpdated && { onTaskUpdated: task => callbacks.onTaskUpdated!(safe(task)) }),
      ...(callbacks.onTaskCompleted && { onTaskCompleted: task => callbacks.onTaskCompleted!(safe(task)) }),
      ...(callbacks.onTaskFailed && {
        onTaskFailed: (task, error) => callbacks.onTaskFailed!(safe(task), error),
      }),
    });
  }

  /**
   * Generate webhook URL for a specific task and operation.
   *
   * **Not supported on in-process instances** (created via `fromMCPClient`).
   * In-process clients have no HTTP listener to receive webhook callbacks.
   */
  getWebhookUrl(taskType: string, operationId: string): string {
    if (this._isInProcess) {
      throw new Error(
        'getWebhookUrl() is not supported on in-process AgentClient instances. ' +
          'In-process clients have no HTTP listener for webhook delivery.'
      );
    }
    return this.client.getWebhookUrl(taskType, operationId);
  }

  /**
   * Register webhook for task notifications.
   *
   * **Not supported on in-process instances** (created via `fromMCPClient`).
   */
  async registerWebhook(webhookUrl: string, taskTypes?: string[]): Promise<void> {
    if (this._isInProcess) {
      throw new Error(
        'registerWebhook() is not supported on in-process AgentClient instances. ' +
          'In-process clients have no HTTP listener for webhook delivery.'
      );
    }
    return this.client.registerWebhook(webhookUrl, taskTypes);
  }

  /**
   * Unregister webhook notifications.
   *
   * **Not supported on in-process instances** (created via `fromMCPClient`).
   */
  async unregisterWebhook(): Promise<void> {
    if (this._isInProcess) {
      throw new Error(
        'unregisterWebhook() is not supported on in-process AgentClient instances. ' +
          'In-process clients have no HTTP listener for webhook delivery.'
      );
    }
    return this.client.unregisterWebhook();
  }
}
