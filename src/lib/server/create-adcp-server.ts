import { isPre31AdcpVersion } from '../utils/adcp-version-config';
import { parseAdcpRelease as parseFullAdcpRelease } from '../adapters/version/negotiate';
import { assertWebBotAuthSigningKey, getWebBotAuthLegacyOriginGate } from '../signing/web-bot-auth';
import {
  downgradeResponse,
  isAdcp4OrLater,
  responseInServedRelease,
  getVersionAdapter,
  translationSteps,
  upgradeRequest,
  type VersionDrift,
} from '../adapters/version';
import { DRAFT_TOOLS } from '../adapters/version/as-hashed';
import { hasRoomFor } from '../adapters/version/schema-projection';
import { withStandIns } from '../adapters/version/as-hashed';
import { mayWithholdTerms, type ServedResponse } from '../adapters/version/translate';
import type { WithheldNotice } from '../adapters/version/readers';
import {
  noteStoredTaskResult,
  projectTaskResultForRelease,
  storedTaskResultOf,
} from './decisioning/runtime/task-result-release';
import {
  isIdentity33SchemaScope,
  withIdentity33SchemaScope,
  bindIdentity33SchemaScope,
} from '../validation/schema-loader';
import {
  projectCapabilitiesForRelease,
  projectExperimentalFeaturesForRelease,
} from './capabilities-release-projection';
import { projectErrorsForRelease } from './error-release-projection';
import { convertErrorToRelease } from '../adapters/version/translate';
import {
  LISTING_RENAMES_4_0,
  GENERATED_LISTING_VOCABULARY,
  createListingRenameReport,
  listingRenameDrift,
  listingVocabularyForRelease,
  renameListingVocabulary,
  type ListingRenameReport,
  type ListingBuyingMode,
  type ListingDiscoveryMode,
} from '../adapters/version/listing-renames-4-0';
import { validateAgentOnboarding } from '../identity-3.3/lifecycle';
import { isIdentity33UnboundContext } from '../identity-3.3/server';
import {
  WEB_BOT_AUTH_DRAFT_REVISION,
  getWebBotAuthAuthorizationFailure,
  webBotAuthToolFailure,
  selectSignatureProfile,
  verifyWebBotAuth,
  advertisesOnlyWebBotAuth,
  unsignedWebBotAuthError,
  webBotAuthAcceptSignature,
  isWebBotAuthRevocationChecked,
  webBotAuthUnavailableResponse,
  WebBotAuthUnavailableError,
  deferWebBotAuthPrincipalFailure,
  webBotAuthPrincipalFailureError,
  type WebBotAuthAuthorizationFailure,
  WebBotAuthError,
} from '../signing/web-bot-auth';
import { validateIdentity33Payload } from '../identity-3.3/validation';
import { IdentityAuthorizationError, TrustRecordUnavailableError } from '../identity-3.3/trust';
/**
 * Declarative AdCP server builder.
 *
 * `createAdcpServer` wires domain-grouped handler functions to Zod input
 * schemas, response builders, and account resolution.
 * Handlers only run when preconditions pass. `get_adcp_capabilities` is
 * auto-generated from the tools you register.
 *
 * For governance on financial tools (create_media_buy, update_media_buy,
 * activate_signal), use the composable `checkGovernance()` helper inside
 * your handler — see `governance.ts`.
 *
 * @example
 * ```typescript
 * import {
 *   createAdcpServer,
 *   createIdempotencyStore,
 *   memoryBackend,
 *   serve,
 * } from '@adcp/sdk/server/legacy/v5';
 *
 * // Single-process example. Use pgBackend(pool) or redisBackend(client) for
 * // durable, replica-safe production replay.
 * const idempotency = createIdempotencyStore({ backend: memoryBackend(), ttlSeconds: 86400 });
 *
 * serve(() => createAdcpServer({
 *   name: 'My Publisher',
 *   version: '1.0.0',
 *   idempotency,
 *
 *   // Second argument carries `toolName` and (when `authenticate` is wired
 *   // on `serve()`) the caller's `authInfo`. Adapters that front an
 *   // upstream platform API can use the caller's token here to resolve
 *   // the platform account in one pass.
 *   resolveAccount: async (ref, { authInfo }) => db.findAccount(ref, authInfo),
 *
 *   mediaBuy: {
 *     getProducts: async (params, ctx) => ({ products: catalog.search(params) }),
 *     createMediaBuy: async (params, ctx) => ({
 *       media_buy_id: `mb_${Date.now()}`,
 *       packages: [],
 *     }),
 *   },
 * }));
 * ```
 */

import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ADCP_WIRE_VERSION_ALIASES } from '../utils/adcp-version-aliases';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import {
  COMPATIBLE_ADCP_VERSIONS,
  parseAdcpMajorVersion,
  toReleasePrecisionVersion,
  type AdcpVersion,
} from '../version';
import {
  isAdcpVersionAtLeast,
  isMovingAdcpPrereleaseFamilyAlias,
  resolveAdcpVersion,
} from '../utils/adcp-version-config';
import { reportingSubscriptionReleaseFieldsV1 } from './reporting-subscription-release';
import {
  creativeStartPolicyOptInFields,
  declaresCreativeStartPolicy,
  undeclaredCreativeStartPolicyRefusal,
} from '../media-buy/creative-start-policy';
import { ConfigurationError } from '../errors';
import {
  definesToolRequest,
  getToolSchemaDocument,
  hasSchemaBundle,
  resolveBundleKey,
  getMcpProfileInputSchema,
  getToolRequestTopLevelFields,
} from '../validation/schema-loader';
import { TOOL_INPUT_SHAPES } from '../schemas';
import { TaskTypeValues } from '../types/enums.generated';
import { bundleSupportsAdcpVersionField } from '../protocols';
import { getErrorArmDescriptor, type ErrorArmDescriptor } from './error-arm-tools';
import type { BaseToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodRawShapeCompat, AnySchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
  ToolAnnotations,
} from '@modelcontextprotocol/sdk/types.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { applyStructuredContentTextFallback, type StructuredContentTextFallback } from './structured-content-fallback';
import {
  ADCP_CAPABILITIES,
  ADCP_STATE_STORE,
  wrapMcpServer,
  setSdkServerInstructions,
  setMcpAppResources,
  setMcpToolProfile,
  setDiscoveryVersionResolver,
  setToolVersionAvailabilityResolver,
  wrapInitializeHandler,
  wrapSdkRequestHandler,
  type AdcpServer,
  type AdcpServerInternal,
} from './adcp-server';
import {
  isMcpAppToolMeta,
  mcpAppResourceUri,
  normalizeMcpAppResources,
  readMcpAppResource,
  registerMcpAppResource,
  registerMcpAppTool,
  type AdcpMcpResourceDefinition,
  type McpAppToolMeta,
} from './mcp-app';
import {
  PASSTHROUGH_INPUT_SCHEMA,
  configureDeclaredInputErrors,
  parseDeclaredToolInput,
  validateToolInputAtAdcpLayer,
  type DeclaredInputRejection,
  type DeclaredToolReleaseServer,
} from './declared-input-schema';
import { ADCP_TASK_MESSAGE_QUEUE, createTaskCapableServer, InMemoryTaskStore } from './tasks';
import type { TaskStore, TaskMessageQueue } from './tasks';
import { adcpError, applyAdcpErrorAllowlist, sanitizeStructuredAdcpError } from './errors';
import type { BuyerAgent, BuyerAgentRegistry } from './decisioning/buyer-agent';
import type { ResolvedAuthInfo } from './decisioning/account';
import {
  _sanitizeStoredTaskResultForWire,
  sanitizeTaskProgressForStorage,
  type TaskRecord,
  type TaskRegistry,
} from './decisioning/runtime/task-registry';
import { protocolForTool } from './decisioning/runtime/protocol-for-tool';
import { AdcpError } from './decisioning/async-outcome';
import { redactCredentialPatterns } from './redact';
import {
  scanArgsForCredentials,
  resolveCredentialPolicyForTool,
  validateCredentialPolicy,
  type CredentialPolicy,
} from './credential-policy';
import { ADCP_ERROR_FIELD_ALLOWLIST } from './envelope-allowlist';
import { InMemoryStateStore } from './state-store';
import type { AdcpStateStore } from './state-store';
import { AuthError, getServeRequestContext, type AuthPrincipal } from './auth';
import { principalForVerifiedSigner } from './auth-signature';
import {
  capabilitiesResponse,
  productsResponse,
  mediaBuyResponse,
  deliveryResponse,
  listAccountsResponse,
  listCreativeFormatsResponse,
  updateMediaBuyResponse,
  getMediaBuysResponse,
  performanceFeedbackResponse,
  buildCreativeResponse,
  buildCreativeMultiResponse,
  creativeDeliveryResponse,
  listCreativesResponse,
  syncCreativesResponse,
  getSignalsResponse,
  activateSignalResponse,
  acquireRightsResponse,
  updateRightsResponse,
  syncAccountsResponse,
  syncGovernanceResponse,
  requestAccountResponse,
  reportUsageResponse,
  toStructuredContent,
  _getExplicitResponseSummary,
  type McpToolResponse,
} from './responses';
import { withResponseGovernanceAgents } from './governance-agent-response';

import { TOOL_REQUEST_SCHEMAS } from '../utils/tool-request-schemas';
import { defineProposalRefinementCapabilities } from '../negotiation/seller';
import {
  ProposalRefinementValidationError,
  refinementDimensions,
  validateRefineProposalsRequest,
} from '../negotiation/buyer';
import { validateRefineProposalsResponseShape } from '../negotiation/verification';
import type {
  ProposalRefinementCapabilities,
  RefineProposalsRequest,
  RefineProposalsResponse,
} from '../negotiation/types';
import type { ProposalRefinementScope } from '../negotiation/seller';

// NOTE on `outputSchema`: the MCP SDK's client-side `callTool` validates
// `result.structuredContent` against the registered `outputSchema`
// whenever structuredContent is present — regardless of `isError`. See
// `node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js` line
// 504. AdCP's `adcpError()` envelope carries
// `structuredContent: { adcp_error: {...} }` with `isError: true`, which
// would fail every client-side outputSchema check (the error shape
// doesn't match the success schema). Until the SDK gates that client
// check on `!isError` too, we do not declare `outputSchema` on
// framework-registered tools — response drift is caught by the
// dispatcher's AJV validator (#727) instead, and custom tools opt in
// explicitly via `customTools[*].outputSchema`.

function hasIdempotencyClearAll(store: IdempotencyStore): boolean {
  // `clearAll` is optional on `IdempotencyStore` — only present when the
  // configured backend opts in (memory backend does; pg backend does not).
  return typeof store.clearAll === 'function';
}

// Built-in request claims use the full replay window as their base fence.
// Renew periodically while a handler is active so genuinely long-running
// work retains that full window from its latest liveness point; the base
// fence itself still prevents a transient renewal outage from reopening the
// mutation.
const IDEMPOTENCY_CLAIM_RENEW_INTERVAL_MS = 60_000;
import { isAccountProvisioningTask } from './account-provisioning';
import { warnAccountReferenceDeprecation } from './account-reference-warnings';
import { isMutatingTask, requestUsesIdempotency, IDEMPOTENCY_KEY_PATTERN, MUTATING_TASKS } from '../utils/idempotency';
import { omitsEnvelopeStatusForRelease } from '../utils/envelope-status-compat';
import { findPlatformIdMismatch, projectPlatformIdsForRelease, toolHasPlatformIdRows } from '../utils/platform-id';
import { validateRequest, validateResponse, formatIssues, type ValidationIssue } from '../validation/schema-validator';
import { validateSyncReportingStatusEnvelope } from '../validation/sync-reporting-status-envelope';
import { buildAdcpValidationErrorPayload } from '../validation/schema-errors';
import { validationDiagnosticsTruncated } from '../validation/diagnostic-limits';
import { hashPayload, IdempotencyClaimOwnershipError, type IdempotencyStore } from './idempotency';
import {
  createWebhookEmitter,
  type WebhookEmitParams,
  type WebhookEmitResult,
  type WebhookEmitterOptions,
} from './webhook-emitter';
import { createExpressVerifier, type ExpressLike } from '../signing/middleware';
import { resolveRequestOperation } from '../signing/operation-resolution';
import { isSandboxOrMockAccount } from './account-mode';
import {
  isSandboxRequest as isSandboxRequestForSeeding,
  mergeSeededProductsIntoResponse,
  mergeSeededCreativesIntoResponse,
  mergeSeededMediaBuysIntoResponse,
  mergeSeededMediaBuyDeliveryIntoResponse,
  mergeSeededAccountsIntoResponse,
  mergeSeededCreativeFormatsIntoResponse,
  mergeSeededPropertyListsIntoResponse,
  mergeSeededCollectionListsIntoResponse,
  mergeSeededContentStandardsIntoResponse,
  mergeSeededSignalsIntoResponse,
  mergeSeededCreativeDeliveryIntoResponse,
  mergeSeededCreativeFeaturesIntoResponse,
  mergeSeededRightsIntoResponse,
  replaceAccountFinancialsIfSeeded,
  replacePropertyListIfSeeded,
  replaceCollectionListIfSeeded,
  replaceContentStandardsIfSeeded,
  replaceBrandIdentityIfSeeded,
  replaceSiOfferingIfSeeded,
  filterValidSeededProducts,
  filterValidSeededCreatives,
  filterValidSeededMediaBuys,
  filterValidSeededMediaBuyDeliveries,
  filterValidSeededAccounts,
  filterValidSeededAccountFinancials,
  filterValidSeededCreativeFormats,
  filterValidSeededPropertyLists,
  filterValidSeededCollectionLists,
  filterValidSeededContentStandards,
  filterValidSeededSignals,
  filterValidSeededCreativeDelivery,
  filterValidSeededCreativeFeatures,
  filterValidSeededBrandIdentity,
  filterValidSeededRights,
  filterValidSeededSiOffering,
  type TestControllerBridge,
  type TestControllerBridgeContext,
} from './test-controller-bridge';
import type { JwksResolver } from '../signing/jwks';
import { registerSignedRequestTransportGuard } from './signed-request-transport';
import type { ReplayStore } from '../signing/replay';
import type { RevocationStore } from '../signing/revocation';
import type { ContentDigestPolicy } from '../signing/types';
import { ADCP_VERSION, DEFAULT_ADCP_VERSION, LIBRARY_VERSION } from '../version';
import type { Adcp3MajorVersions } from '../types/adcp-3x-fields';

// Type-only imports for AdcpToolMap handler signatures (z.input<typeof ...>)
import type {
  GetProductsRequestSchema,
  ListProductsRequestSchema,
  ListCollectionsRequestSchema,
  ListProposalsRequestSchema,
  RequestProposalsRequestSchema,
  DeclineProposalsRequestSchema,
  BuyProductsRequestSchema,
  AcceptProposalRequestSchema,
  ControlMediaBuyRequestSchema,
  CreateMediaBuyRequestSchema,
  UpdateMediaBuyRequestSchema,
  GetMediaBuysRequestSchema,
  GetMediaBuyDeliveryRequestSchema,
  GetReportingStatusRequestSchema,
  SyncReportingReceiptsRequestSchema,
  ProvidePerformanceFeedbackRequestSchema,
  GetTaskStatusRequestSchema,
  ListTasksRequestSchema,
  SyncAgentNotificationConfigsRequestSchema,
  GetPrincipalRequestSchema,
  SyncPrincipalRequestSchema,
  ListCreativeFormatsRequestSchema,
  ListTransformersRequestSchema,
  BuildCreativeRequestSchema,
  GetCreativeDeliveryRequestSchema,
  ListCreativesRequestSchema,
  SyncCreativesRequestSchema,
  GetSignalsRequestSchema,
  ActivateSignalRequestSchema,
  ListAccountChangesRequestSchema,
  ListAccountsRequestSchema,
  SyncAccountsRequestSchema,
  SyncGovernanceRequestSchema,
  GetAccountFinancialsRequestSchema,
  ReportUsageRequestSchema,
  SyncEventSourcesRequestSchema,
  LogEventRequestSchema,
  SyncAudiencesRequestSchema,
  SyncCatalogsRequestSchema,
  CreatePropertyListRequestSchema,
  UpdatePropertyListRequestSchema,
  GetPropertyListRequestSchema,
  ListPropertyListsRequestSchema,
  DeletePropertyListRequestSchema,
  CreateCollectionListRequestSchema,
  UpdateCollectionListRequestSchema,
  GetCollectionListRequestSchema,
  ListCollectionListsRequestSchema,
  DeleteCollectionListRequestSchema,
  ListContentStandardsRequestSchema,
  GetContentStandardsRequestSchema,
  CreateContentStandardsRequestSchema,
  UpdateContentStandardsRequestSchema,
  CalibrateContentRequestSchema,
  ValidateContentDeliveryRequestSchema,
  GetMediaBuyArtifactsRequestSchema,
  GetCreativeFeaturesRequestSchema,
  SyncPlansRequestSchema,
  CheckGovernanceRequestSchema,
  ReportPlanOutcomeRequestSchema,
  ReportPlanAdjustmentRequestSchema,
  GetPlanAuditLogsRequestSchema,
  SIGetOfferingRequestSchema,
  SIInitiateSessionRequestSchema,
  SISendMessageRequestSchema,
  SITerminateSessionRequestSchema,
  PreviewCreativeRequestSchema,
  GetBrandIdentityRequestSchema,
  GetRightsRequestSchema,
  AcquireRightsRequestSchema,
  UpdateRightsRequestSchema,
  ReportMediaBuyIssueRequestSchema,
  GetMediaBuyIssueRequestSchema,
  RequestAccountRequestSchema,
} from '../types/schemas.generated';
import { AccountReferenceSchema } from '../types/schemas.generated';

import type {
  AcquireRightsAcquired,
  AcquireRightsPendingApproval,
  AcquireRightsRejected,
  UpdateRightsResponse,
  UpdateRightsSuccess,
  GetBrandIdentitySuccess,
  GetRightsSuccess,
} from '../types/core.generated';
import type {
  GetProductsResponse,
  ListProductsResponse,
  ListCollectionsResponse,
  ListProposalsResponse,
  RequestProposalsResponse,
  DeclineProposalsResponse,
  BuyProductsResponse,
  AcceptProposalResponse,
  ControlMediaBuyResponse,
  CreateMediaBuyResponse,
  UpdateMediaBuySuccess,
  UpdateMediaBuyResponse,
  GetMediaBuysResponse,
  GetMediaBuyDeliveryResponse,
  GetReportingStatusResponse,
  SyncReportingStatusRequest,
  SyncReportingStatusResponse,
  SyncReportingReceiptsResponse,
  GetTaskStatusResponse,
  ListTasksResponse,
  SyncAgentNotificationConfigsResponse,
  GetPrincipalResponse,
  SyncPrincipalResponse,
  ListAccountsResponse,
  ListCreativeFormatsResponse,
  ListTransformersResponse,
  ProvidePerformanceFeedbackSuccess,
  ProvidePerformanceFeedbackResponse,
  BuildCreativeSuccess,
  BuildCreativeMultiSuccess,
  BuildCreativeVariantSuccess,
  BuildCreativeResponse,
  GetCreativeDeliveryResponse,
  ListCreativesResponse,
  SyncCreativesError,
  SyncCreativesSuccess,
  SyncCreativesResponse,
  GetSignalsResponse,
  ActivateSignalSuccess,
  ActivateSignalResponse,
  ListAccountChangesResponse,
  ReportMediaBuyIssueResponse,
  GetMediaBuyIssueResponse,
  RequestAccountResponse,
  GetAdCPCapabilitiesResponse,
  AccountRequestsSupported,
  CreatePropertyListResponse,
  UpdatePropertyListResponse,
  GetPropertyListResponse,
  ListPropertyListsResponse,
  DeletePropertyListResponse,
  CreateCollectionListResponse,
  UpdateCollectionListResponse,
  GetCollectionListResponse,
  ListCollectionListsResponse,
  DeleteCollectionListResponse,
  SyncPlansResponse,
  CheckGovernanceResponse,
  ReportPlanOutcomeResponse,
  ReportPlanAdjustmentResponse,
  GetPlanAuditLogsResponse,
  SIGetOfferingResponse,
  SIInitiateSessionResponse,
  SISendMessageResponse,
  SITerminateSessionResponse,
  SyncEventSourcesSuccess,
  SyncEventSourcesResponse,
  LogEventSuccess,
  LogEventResponse,
  SyncAudiencesSuccess,
  SyncAudiencesResponse,
  SyncCatalogsSuccess,
  SyncCatalogsResponse,
  SyncAccountsSuccess,
  SyncAccountsResponse,
  SyncGovernanceSuccess,
  SyncGovernanceResponse,
  GetAccountFinancialsSuccess,
  GetAccountFinancialsResponse,
  GetCreativeFeaturesResponse,
  ReportUsageResponse,
  PreviewCreativeResponse,
  AccountReference,
  BrandReference,
  ListContentStandardsResponse,
  GetContentStandardsResponse,
  CreateContentStandardsResponse,
  UpdateContentStandardsResponse,
  CalibrateContentResponse,
  ValidateContentDeliveryResponse,
  GetMediaBuyArtifactsResponse,
  ListTasksRequest,
  TaskStatus,
  TaskType,
  AdCPProtocol as WireAdcpProtocol,
} from '../types/tools.generated';

import type { AdcpProtocol, MediaBuyFeatures, AccountCapabilities, CreativeCapabilities } from '../utils/capabilities';
import type { MediaChannel } from '../types/tools.generated';
import type { RequireCacheScopeWhenProducts, ServerPayload } from '../types/server-payload';
import type { CreateMediaBuyPayload as CreateMediaBuyServerPayload } from '../types/server-payload-aliases';
import {
  DEFAULT_UNKNOWN_ERROR_RECOVERY,
  STANDARD_ERROR_CODES,
  isStandardErrorCode,
  type ErrorRecovery,
} from '../types/error-codes';

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

export interface AdcpLogger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

/**
 * Module-singleton default `InMemoryStateStore`. Adopters who use the
 * factory pattern `serve(() => createAdcpServer({...}))` get a fresh
 * `createAdcpServer` invocation per request — without this singleton, the
 * destructured default `stateStore = new InMemoryStateStore()` would mint
 * a brand-new in-memory store per request, silently dropping every
 * `ctx.store.put(...)` between calls. Empirically reproduced in matrix
 * v3: an LLM-built SI agent that put session state in `ctx.store` on
 * `si_initiate_session` failed to find it on the next request's
 * `si_send_message`.
 *
 * Sharing one default store across the process is what every other Node
 * framework's "memory store" already does, and it's what the skills
 * (creative, SI, etc.) explicitly promise: "framework provides
 * InMemoryStateStore by default — no need for module-level Maps".
 *
 * Multi-tenant adopters and production deployments pass their own store
 * (`PostgresStateStore`, etc.); the default is for development and
 * single-tenant agents only.
 *
 * Tests that need isolation pass an explicit `stateStore: new
 * InMemoryStateStore()`. The module-level default does not break
 * existing test isolation because tests have always opted-in to a fresh
 * store per case.
 */
const DEFAULT_STATE_STORE = new InMemoryStateStore();

const noopLogger: AdcpLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

// ---------------------------------------------------------------------------
// Handler context
// ---------------------------------------------------------------------------

/** Trusted caller namespace for agent-level and governance mutations. */
export interface CallerMutationScope {
  tenant_id: string;
  principal_id: string;
  /** Optional account boundary when the mutation is account-owned. */
  account_id?: string;
  /** Optional authenticated classification passed to principal lifecycle handlers after replay resolution. */
  principal_kind?: string;
  /** Optional durable principal record identity passed to principal lifecycle handlers. */
  principal_record_id?: string;
}

/**
 * Context passed to every handler.
 *
 * If the tool has an account ref and `resolveAccount` is configured,
 * `account` is the resolved account object (guaranteed non-null —
 * the handler only runs if resolution succeeds).
 *
 * If `resolveSessionKey` is configured, `sessionKey` is the scoping key
 * derived from the request — usually tenant/brand/publisher-account id.
 * Handlers can pass it to `scopedStore(ctx.store, ctx.sessionKey!)` to get
 * a session-scoped view that works on any `AdcpStateStore` implementation.
 */
export interface HandlerContext<TAccount = unknown> {
  account?: TAccount;
  /** Transport cancellation signal for the current request. */
  signal?: AbortSignal;
  /**
   * AdCP release selected for this request after applying the buyer pin to
   * `capabilities.adcp.supported_versions`. This may be older than the
   * server's configured maximum release when the seller downshifts. The
   * framework always supplies it for dispatched calls; optionality preserves
   * compatibility with legacy code that manually constructs this context.
   */
  readonly servedAdcpVersion?: string;
  /**
   * Resolved buyer agent for this request, populated by `BuyerAgentRegistry`
   * when an `agentRegistry` is configured on the server (Phase 1 of #1269).
   * Carries the durable commercial relationship — status, billing
   * capabilities, default account terms — distinct from the per-request
   * credential. Undefined when no registry is configured OR when the
   * registry returned `null` for the request's credential.
   */
  agent?: BuyerAgent;
  /** Session scoping key derived from the request. Populated when `resolveSessionKey` is configured. */
  sessionKey?: string;
  /** State store for persisting domain objects (media buys, accounts, creatives). */
  store: AdcpStateStore;
  /**
   * Authentication info for the caller, when `ServeOptions.authenticate` is
   * configured. Populated from the MCP SDK's `extra.authInfo`, which
   * `serve()` sets from the auth principal. Use this to enforce
   * per-principal authorization in handlers.
   *
   * Stage 3 of #1269 added the kind-discriminated `credential` and the
   * `operator` fields. The legacy `token` / `clientId` / `scopes` are
   * preserved as optional fields through the deprecation cycle; new code
   * should read `credential` and switch on its `kind`.
   *
   * Buyer-agent identity post-resolution is on `ctx.agent` (the resolved
   * `BuyerAgent` record), NOT here — this surface only carries
   * authentication information about the credential, not the registry
   * lookup result.
   */
  authInfo?: ResolvedAuthInfo;
  /** Trusted proposal namespace resolved by `proposalNegotiation.resolveScope`. */
  proposalRefinementScope?: Readonly<ProposalRefinementScope>;
  /** Trusted namespace for caller-scoped 3.2 mutations. Persist records under this tuple. */
  callerMutationScope?: Readonly<CallerMutationScope>;
  /**
   * Emit a signed webhook to a buyer's `push_notification_config.url`.
   * Populated when `AdcpServerConfig.webhooks` is configured. Handles
   * RFC 9421 signing, stable `idempotency_key` across retries, and
   * retry/backoff per adcp#2417 + adcp#2423 + adcp#2478.
   *
   * Typical call from inside a completion handler:
   *
   *     await ctx.emitWebhook({
   *       url: push_notification_config.url,
   *       payload: { operation_id, task_id, task_type: 'create_media_buy', status: 'completed', timestamp, result },
   *       delivery_id: `create_media_buy.${media_buy_id}.completed`,
   *     });
   */
  emitWebhook?: (params: WebhookEmitParams) => Promise<WebhookEmitResult>;
}

/** Request metadata passed to `resolveSessionKey` so the hook can derive a key from any field. */
export interface SessionKeyContext<TAccount = unknown> {
  toolName: AdcpServerToolName;
  params: Record<string, unknown>;
  /** Immutable SDK-selected AdCP release for this request. */
  readonly servedAdcpVersion?: string;
  account?: TAccount;
  /** Resolved buyer agent (Phase 1 of #1269), when `agentRegistry` is configured. */
  agent?: BuyerAgent;
}

/**
 * Request context passed to `resolveAccount` so the resolver can inspect the
 * authenticated principal at resolution time. This matters for adapters that
 * front an upstream platform API (Snap, Meta, TikTok, retail media networks)
 * where the upstream account lookup requires the caller's platform OAuth
 * token — forwarding `authInfo` into `resolveAccount` lets the resolver put
 * platform identifiers (ad_account_id, upstream token state) directly on the
 * resolved `TAccount` rather than re-resolving inside every handler.
 */
export interface ResolveAccountContext {
  /** Whether this task may create/activate accounts or accept default terms. */
  readonly provisioning?: boolean;
  /** The AdCP tool being called. */
  toolName: AdcpServerToolName;
  /** Immutable SDK-selected AdCP release for this request. */
  readonly servedAdcpVersion?: string;
  /**
   * Authentication info for the caller, populated from `extra.authInfo` on the
   * MCP request. Undefined when no `authenticate` is configured on `serve()`.
   */
  authInfo?: HandlerContext['authInfo'];
  /**
   * Resolved buyer agent (Phase 1 of #1269), when an `agentRegistry` is
   * configured on the server. Adopters whose `accounts.resolve` shape varies
   * with the buyer agent's commercial relationship (e.g., agency-mediated
   * vs. direct billing) read it here without re-resolving from `authInfo`.
   * Undefined when no registry is configured OR when the registry returned
   * null for the request's credential.
   */
  agent?: BuyerAgent;
  /**
   * Original tool arguments. Account resolvers that need request-scope
   * metadata for test overlays or dry-run/delete-missing behavior should read
   * it here rather than re-parsing transport envelopes.
   */
  input?: Readonly<Record<string, unknown>>;
}

/**
 * Narrow `ctx.sessionKey` from `string | undefined` to `string`. Use this in
 * handlers that require session scoping so you don't litter `!` assertions:
 *
 * ```ts
 * const sessionKey = requireSessionKey(ctx);
 * const sessionStore = scopedStore(ctx.store, sessionKey);
 * ```
 *
 * Throws a `SERVICE_UNAVAILABLE`-style error if `sessionKey` is missing — typically
 * meaning `resolveSessionKey` isn't configured or returned `undefined` for this tool.
 */
export function requireSessionKey<TAccount = unknown>(ctx: HandlerContext<TAccount>): string {
  if (ctx.sessionKey == null) {
    throw new Error(
      'ctx.sessionKey is undefined. Configure resolveSessionKey on createAdcpServer, or guard per-tool before calling requireSessionKey.'
    );
  }
  return ctx.sessionKey;
}

// ---------------------------------------------------------------------------
// Tool → type mapping (kept from v1 for type-level handler signatures)
// ---------------------------------------------------------------------------

/**
 * Per-tool param / result / response types.
 *
 * `result` is the server-handler payload — normally the narrow success arm
 * consumed by the framework's response builders (`mediaBuyResponse`,
 * `syncCreativesResponse`, ...), plus a structured Error arm when the tool
 * supports returning one directly.
 * `response` is the full AdCP response union (Success | Error | Submitted).
 * Handlers can return either shape: adapter patterns that produce
 * `Result<FooResponse, ...>` now type-check without `as any`, and the
 * dispatcher narrows Error / Submitted arms at runtime so the response
 * builder only fires on the Success arm.
 */
export interface AdcpToolMap {
  report_media_buy_issue: {
    params: z.input<typeof ReportMediaBuyIssueRequestSchema>;
    result: ServerPayload<ReportMediaBuyIssueResponse>;
    response: ReportMediaBuyIssueResponse;
  };
  get_media_buy_issue: {
    params: z.input<typeof GetMediaBuyIssueRequestSchema>;
    result: ServerPayload<GetMediaBuyIssueResponse>;
    response: GetMediaBuyIssueResponse;
  };
  request_account: {
    params: z.input<typeof RequestAccountRequestSchema>;
    result: ServerPayload<RequestAccountResponse>;
    response: RequestAccountResponse;
  };
  list_collections: {
    params: z.input<typeof ListCollectionsRequestSchema>;
    result: ServerPayload<ListCollectionsResponse>;
    response: ListCollectionsResponse;
  };
  list_proposals: {
    params: z.input<typeof ListProposalsRequestSchema>;
    result: ServerPayload<ListProposalsResponse>;
    response: ListProposalsResponse;
  };
  list_products: {
    params: z.input<typeof ListProductsRequestSchema>;
    result: ServerPayload<ListProductsResponse>;
    response: ListProductsResponse;
  };
  request_proposals: {
    params: z.input<typeof RequestProposalsRequestSchema>;
    result: ServerPayload<RequestProposalsResponse>;
    response: RequestProposalsResponse;
  };
  refine_proposals: {
    params: RefineProposalsRequest;
    result: RefineProposalsResponse;
    response: RefineProposalsResponse;
  };
  decline_proposals: {
    params: z.input<typeof DeclineProposalsRequestSchema>;
    result: ServerPayload<DeclineProposalsResponse>;
    response: DeclineProposalsResponse;
  };
  buy_products: {
    params: z.input<typeof BuyProductsRequestSchema>;
    result: ServerPayload<BuyProductsResponse>;
    response: BuyProductsResponse;
  };
  accept_proposal: {
    params: z.input<typeof AcceptProposalRequestSchema>;
    result: ServerPayload<AcceptProposalResponse>;
    response: AcceptProposalResponse;
  };
  control_media_buy: {
    params: z.input<typeof ControlMediaBuyRequestSchema>;
    result: ServerPayload<ControlMediaBuyResponse>;
    response: ControlMediaBuyResponse;
  };
  get_products: {
    params: z.input<typeof GetProductsRequestSchema>;
    result: RequireCacheScopeWhenProducts<ServerPayload<GetProductsResponse>>;
    response: GetProductsResponse;
  };
  create_media_buy: {
    params: z.input<typeof CreateMediaBuyRequestSchema>;
    result: CreateMediaBuyServerPayload;
    response: CreateMediaBuyResponse;
  };
  update_media_buy: {
    params: z.input<typeof UpdateMediaBuyRequestSchema>;
    result: ServerPayload<UpdateMediaBuySuccess>;
    response: UpdateMediaBuyResponse;
  };
  get_media_buys: {
    params: z.input<typeof GetMediaBuysRequestSchema>;
    result: ServerPayload<GetMediaBuysResponse>;
    response: GetMediaBuysResponse;
  };
  get_media_buy_delivery: {
    params: z.input<typeof GetMediaBuyDeliveryRequestSchema>;
    result: ServerPayload<GetMediaBuyDeliveryResponse>;
    response: GetMediaBuyDeliveryResponse;
  };
  get_reporting_status: {
    params: z.input<typeof GetReportingStatusRequestSchema>;
    result: ServerPayload<GetReportingStatusResponse>;
    response: GetReportingStatusResponse;
  };
  sync_reporting_status: {
    params: Omit<SyncReportingStatusRequest, 'statuses'> & { statuses: unknown[] };
    result: ServerPayload<SyncReportingStatusResponse>;
    response: SyncReportingStatusResponse;
  };
  sync_reporting_receipts: {
    params: z.input<typeof SyncReportingReceiptsRequestSchema>;
    result: ServerPayload<SyncReportingReceiptsResponse>;
    response: SyncReportingReceiptsResponse;
  };
  provide_performance_feedback: {
    params: z.input<typeof ProvidePerformanceFeedbackRequestSchema>;
    result: ServerPayload<ProvidePerformanceFeedbackSuccess>;
    response: ProvidePerformanceFeedbackResponse;
  };
  get_task_status: {
    params: z.input<typeof GetTaskStatusRequestSchema>;
    result: ServerPayload<GetTaskStatusResponse>;
    response: GetTaskStatusResponse;
  };
  list_tasks: {
    params: z.input<typeof ListTasksRequestSchema>;
    result: ServerPayload<ListTasksResponse>;
    response: ListTasksResponse;
  };
  sync_agent_notification_configs: {
    params: z.input<typeof SyncAgentNotificationConfigsRequestSchema>;
    result: ServerPayload<SyncAgentNotificationConfigsResponse>;
    response: SyncAgentNotificationConfigsResponse;
  };
  get_principal: {
    params: z.input<typeof GetPrincipalRequestSchema>;
    result: ServerPayload<GetPrincipalResponse>;
    response: GetPrincipalResponse;
  };
  sync_principal: {
    params: z.input<typeof SyncPrincipalRequestSchema>;
    result: ServerPayload<SyncPrincipalResponse>;
    response: SyncPrincipalResponse;
  };
  list_creative_formats: {
    params: z.input<typeof ListCreativeFormatsRequestSchema>;
    result: ServerPayload<ListCreativeFormatsResponse>;
    response: ListCreativeFormatsResponse;
  };
  list_transformers: {
    params: z.input<typeof ListTransformersRequestSchema>;
    result: ServerPayload<ListTransformersResponse>;
    response: ListTransformersResponse;
  };
  build_creative: {
    params: z.input<typeof BuildCreativeRequestSchema>;
    result:
      | ServerPayload<BuildCreativeSuccess>
      | ServerPayload<BuildCreativeMultiSuccess>
      | ServerPayload<BuildCreativeVariantSuccess>;
    response: BuildCreativeResponse;
  };
  preview_creative: {
    params: z.input<typeof PreviewCreativeRequestSchema>;
    result: ServerPayload<PreviewCreativeResponse>;
    response: PreviewCreativeResponse;
  };
  get_creative_delivery: {
    params: z.input<typeof GetCreativeDeliveryRequestSchema>;
    result: ServerPayload<GetCreativeDeliveryResponse>;
    response: GetCreativeDeliveryResponse;
  };
  list_creatives: {
    params: z.input<typeof ListCreativesRequestSchema>;
    result: ServerPayload<ListCreativesResponse>;
    response: ListCreativesResponse;
  };
  sync_creatives: {
    params: z.input<typeof SyncCreativesRequestSchema>;
    result: ServerPayload<SyncCreativesSuccess> | ServerPayload<SyncCreativesError>;
    response: SyncCreativesResponse;
  };
  get_signals: {
    params: z.input<typeof GetSignalsRequestSchema>;
    result: ServerPayload<GetSignalsResponse>;
    response: GetSignalsResponse;
  };
  activate_signal: {
    params: z.input<typeof ActivateSignalRequestSchema>;
    result: ServerPayload<ActivateSignalSuccess>;
    response: ActivateSignalResponse;
  };
  list_account_changes: {
    params: z.input<typeof ListAccountChangesRequestSchema>;
    result: ServerPayload<ListAccountChangesResponse>;
    response: ListAccountChangesResponse;
  };
  list_accounts: {
    params: z.input<typeof ListAccountsRequestSchema>;
    result: ServerPayload<ListAccountsResponse>;
    response: ListAccountsResponse;
  };
  sync_accounts: {
    params: z.input<typeof SyncAccountsRequestSchema>;
    result: ServerPayload<SyncAccountsSuccess>;
    response: SyncAccountsResponse;
  };
  sync_governance: {
    params: z.input<typeof SyncGovernanceRequestSchema>;
    result: ServerPayload<SyncGovernanceSuccess>;
    response: SyncGovernanceResponse;
  };
  get_account_financials: {
    params: z.input<typeof GetAccountFinancialsRequestSchema>;
    result: ServerPayload<GetAccountFinancialsSuccess>;
    response: GetAccountFinancialsResponse;
  };
  report_usage: {
    params: z.input<typeof ReportUsageRequestSchema>;
    result: ServerPayload<ReportUsageResponse>;
    response: ReportUsageResponse;
  };
  sync_event_sources: {
    params: z.input<typeof SyncEventSourcesRequestSchema>;
    result: ServerPayload<SyncEventSourcesSuccess>;
    response: SyncEventSourcesResponse;
  };
  log_event: {
    params: z.input<typeof LogEventRequestSchema>;
    result: ServerPayload<LogEventSuccess>;
    response: LogEventResponse;
  };
  sync_audiences: {
    params: z.input<typeof SyncAudiencesRequestSchema>;
    result: ServerPayload<SyncAudiencesSuccess>;
    response: SyncAudiencesResponse;
  };
  sync_catalogs: {
    params: z.input<typeof SyncCatalogsRequestSchema>;
    result: ServerPayload<SyncCatalogsSuccess>;
    response: SyncCatalogsResponse;
  };
  create_property_list: {
    params: z.input<typeof CreatePropertyListRequestSchema>;
    result: ServerPayload<CreatePropertyListResponse>;
    response: CreatePropertyListResponse;
  };
  update_property_list: {
    params: z.input<typeof UpdatePropertyListRequestSchema>;
    result: ServerPayload<UpdatePropertyListResponse>;
    response: UpdatePropertyListResponse;
  };
  get_property_list: {
    params: z.input<typeof GetPropertyListRequestSchema>;
    result: ServerPayload<GetPropertyListResponse>;
    response: GetPropertyListResponse;
  };
  list_property_lists: {
    params: z.input<typeof ListPropertyListsRequestSchema>;
    result: ServerPayload<ListPropertyListsResponse>;
    response: ListPropertyListsResponse;
  };
  delete_property_list: {
    params: z.input<typeof DeletePropertyListRequestSchema>;
    result: ServerPayload<DeletePropertyListResponse>;
    response: DeletePropertyListResponse;
  };
  create_collection_list: {
    params: z.input<typeof CreateCollectionListRequestSchema>;
    result: ServerPayload<CreateCollectionListResponse>;
    response: CreateCollectionListResponse;
  };
  update_collection_list: {
    params: z.input<typeof UpdateCollectionListRequestSchema>;
    result: ServerPayload<UpdateCollectionListResponse>;
    response: UpdateCollectionListResponse;
  };
  get_collection_list: {
    params: z.input<typeof GetCollectionListRequestSchema>;
    result: ServerPayload<GetCollectionListResponse>;
    response: GetCollectionListResponse;
  };
  list_collection_lists: {
    params: z.input<typeof ListCollectionListsRequestSchema>;
    result: ServerPayload<ListCollectionListsResponse>;
    response: ListCollectionListsResponse;
  };
  delete_collection_list: {
    params: z.input<typeof DeleteCollectionListRequestSchema>;
    result: ServerPayload<DeleteCollectionListResponse>;
    response: DeleteCollectionListResponse;
  };
  list_content_standards: {
    params: z.input<typeof ListContentStandardsRequestSchema>;
    result: ServerPayload<ListContentStandardsResponse>;
    response: ListContentStandardsResponse;
  };
  get_content_standards: {
    params: z.input<typeof GetContentStandardsRequestSchema>;
    result: ServerPayload<GetContentStandardsResponse>;
    response: GetContentStandardsResponse;
  };
  create_content_standards: {
    params: z.input<typeof CreateContentStandardsRequestSchema>;
    result: ServerPayload<CreateContentStandardsResponse>;
    response: CreateContentStandardsResponse;
  };
  update_content_standards: {
    params: z.input<typeof UpdateContentStandardsRequestSchema>;
    result: ServerPayload<UpdateContentStandardsResponse>;
    response: UpdateContentStandardsResponse;
  };
  calibrate_content: {
    params: z.input<typeof CalibrateContentRequestSchema>;
    result: ServerPayload<CalibrateContentResponse>;
    response: CalibrateContentResponse;
  };
  validate_content_delivery: {
    params: z.input<typeof ValidateContentDeliveryRequestSchema>;
    result: ServerPayload<ValidateContentDeliveryResponse>;
    response: ValidateContentDeliveryResponse;
  };
  get_media_buy_artifacts: {
    params: z.input<typeof GetMediaBuyArtifactsRequestSchema>;
    result: ServerPayload<GetMediaBuyArtifactsResponse>;
    response: GetMediaBuyArtifactsResponse;
  };
  get_creative_features: {
    params: z.input<typeof GetCreativeFeaturesRequestSchema>;
    result: ServerPayload<GetCreativeFeaturesResponse>;
    response: GetCreativeFeaturesResponse;
  };
  sync_plans: {
    params: z.input<typeof SyncPlansRequestSchema>;
    result: ServerPayload<SyncPlansResponse>;
    response: SyncPlansResponse;
  };
  check_governance: {
    params: z.input<typeof CheckGovernanceRequestSchema>;
    result: ServerPayload<CheckGovernanceResponse>;
    response: CheckGovernanceResponse;
  };
  report_plan_outcome: {
    params: z.input<typeof ReportPlanOutcomeRequestSchema>;
    result: ServerPayload<ReportPlanOutcomeResponse>;
    response: ReportPlanOutcomeResponse;
  };
  report_plan_adjustment: {
    params: z.input<typeof ReportPlanAdjustmentRequestSchema>;
    result: ServerPayload<ReportPlanAdjustmentResponse>;
    response: ReportPlanAdjustmentResponse;
  };
  get_plan_audit_logs: {
    params: z.input<typeof GetPlanAuditLogsRequestSchema>;
    result: ServerPayload<GetPlanAuditLogsResponse>;
    response: GetPlanAuditLogsResponse;
  };
  si_get_offering: {
    params: z.input<typeof SIGetOfferingRequestSchema>;
    result: ServerPayload<SIGetOfferingResponse>;
    response: SIGetOfferingResponse;
  };
  si_initiate_session: {
    params: z.input<typeof SIInitiateSessionRequestSchema>;
    result: ServerPayload<SIInitiateSessionResponse>;
    response: SIInitiateSessionResponse;
  };
  si_send_message: {
    params: z.input<typeof SISendMessageRequestSchema>;
    result: ServerPayload<SISendMessageResponse>;
    response: SISendMessageResponse;
  };
  si_terminate_session: {
    params: z.input<typeof SITerminateSessionRequestSchema>;
    result: ServerPayload<SITerminateSessionResponse>;
    response: SITerminateSessionResponse;
  };

  get_brand_identity: {
    params: z.input<typeof GetBrandIdentityRequestSchema>;
    result: ServerPayload<GetBrandIdentitySuccess>;
    response: GetBrandIdentitySuccess;
  };
  get_rights: {
    params: z.input<typeof GetRightsRequestSchema>;
    result: ServerPayload<GetRightsSuccess>;
    response: GetRightsSuccess;
  };
  acquire_rights: {
    params: z.input<typeof AcquireRightsRequestSchema>;
    result:
      | ServerPayload<AcquireRightsAcquired>
      | ServerPayload<AcquireRightsPendingApproval>
      | ServerPayload<AcquireRightsRejected>;
    response: AcquireRightsAcquired | AcquireRightsPendingApproval | AcquireRightsRejected;
  };
  update_rights: {
    params: z.input<typeof UpdateRightsRequestSchema>;
    result: ServerPayload<UpdateRightsSuccess>;
    response: UpdateRightsResponse;
  };
}

export type AdcpServerToolName = keyof AdcpToolMap;

/**
 * Parameter shape passed to `resolveIdempotencyPrincipal`. Wide enough to
 * carry any wire request (the framework calls every mutating tool through
 * the same resolver), narrow enough to surface the most-common scoping
 * fields (`account`, `brand`) using the canonical wire types.
 *
 * `account` and `brand` resolve to the same `AccountReference` /
 * `BrandReference` types the rest of the SDK uses. The
 * `account: AccountReference` discriminated union forces adopters scoping
 * by tenant to narrow before reading variant-specific fields:
 *
 * ```ts
 * resolveIdempotencyPrincipal: (ctx, params) => {
 *   if (params.account && 'account_id' in params.account) {
 *     return params.account.account_id; // narrowed to {account_id: string}
 *   }
 *   if (params.account?.brand?.domain) {
 *     return `${params.account.brand.domain}:${params.account.operator}`;
 *   }
 *   return ctx.account?.id ?? 'anon';
 * }
 * ```
 *
 * Tool-specific scoping (e.g., custom session header on `si_send_message`)
 * still has the open `Record<string, unknown>` index signature for
 * everything else.
 */
export interface IdempotencyPrincipalParams extends Record<string, unknown> {
  /** Buyer-supplied account reference. Most mutating tools carry this. */
  account?: AccountReference;
  /** Buyer-supplied brand reference (used by some tools without account). */
  brand?: BrandReference;
}

// ---------------------------------------------------------------------------
// Domain handler types
// ---------------------------------------------------------------------------

/** Handler that receives validated params and a resolved context.
 *
 *  Return any of:
 *  - The narrow Success arm (`result`) — framework applies the response builder.
 *  - The full response union (`response` = Success | Error | Submitted) — the
 *    dispatcher narrows Error / Submitted arms at runtime. Useful for adapters
 *    that already produce a `Result<FooResponse, ...>` and don't want to
 *    pre-narrow.
 *  - A pre-formatted `McpToolResponse` (e.g. from `adcpError(...)`) — passed
 *    through unchanged.
 */
type DomainHandler<K extends AdcpServerToolName, TAccount> = (
  params: AdcpToolMap[K]['params'],
  ctx: HandlerContext<TAccount>
) => Promise<AdcpToolMap[K]['result'] | AdcpToolMap[K]['response'] | McpToolResponse>;

export interface MediaBuyHandlers<TAccount = unknown> {
  getProducts?: DomainHandler<'get_products', TAccount>;
  listProducts?: DomainHandler<'list_products', TAccount>;
  listCollections?: DomainHandler<'list_collections', TAccount>;
  listProposals?: DomainHandler<'list_proposals', TAccount>;
  requestProposals?: DomainHandler<'request_proposals', TAccount>;
  declineProposals?: DomainHandler<'decline_proposals', TAccount>;
  buyProducts?: DomainHandler<'buy_products', TAccount>;
  acceptProposal?: DomainHandler<'accept_proposal', TAccount>;
  controlMediaBuy?: DomainHandler<'control_media_buy', TAccount>;
  createMediaBuy?: DomainHandler<'create_media_buy', TAccount>;
  updateMediaBuy?: DomainHandler<'update_media_buy', TAccount>;
  getMediaBuys?: DomainHandler<'get_media_buys', TAccount>;
  getMediaBuyDelivery?: DomainHandler<'get_media_buy_delivery', TAccount>;
  /**
   * AdCP 3.3 `report_media_buy_issue`. Advertise `media_buy.issue_reporting`
   * (which requires idempotency support) in capabilities when registered.
   */
  reportMediaBuyIssue?: DomainHandler<'report_media_buy_issue', TAccount>;
  /** AdCP 3.3 `get_media_buy_issue`. */
  getMediaBuyIssue?: DomainHandler<'get_media_buy_issue', TAccount>;
  getReportingStatus?: DomainHandler<'get_reporting_status', TAccount>;
  /**
   * Partial-success batch handler. Custom handlers must validate each status
   * with ReportingConsumerStatusV1Schema from @adcp/sdk/reporting/ledger; the
   * framework validates only the published request envelope so one malformed
   * sibling cannot reject all. The framework also enforces the SDK's 8 MiB,
   * 10,000-node, and maximum-depth request bounds before dispatch. Custom
   * handlers must also reject every duplicate ID and every entry in a
   * duplicate logical status chain at batch scope.
   */
  syncReportingStatus?: DomainHandler<'sync_reporting_status', TAccount>;
  syncReportingReceipts?: DomainHandler<'sync_reporting_receipts', TAccount>;
  providePerformanceFeedback?: DomainHandler<'provide_performance_feedback', TAccount>;
  listCreativeFormats?: DomainHandler<'list_creative_formats', TAccount>;
  syncCreatives?: DomainHandler<'sync_creatives', TAccount>;
  listCreatives?: DomainHandler<'list_creatives', TAccount>;
}

/** First-class AdCP 3.2 proposal negotiation server seam. */
export interface ProposalNegotiationHandlers<TAccount = unknown> {
  /** Projected to `media_buy.proposal_refinement` during capability discovery. */
  capabilities: ProposalRefinementCapabilities;
  /** Resolve a stable tenant/account namespace from authenticated server context. */
  resolveScope: (ctx: HandlerContext<TAccount>) => MaybePromise<ProposalRefinementScope>;
  refineProposals: DomainHandler<'refine_proposals', TAccount>;
}

export interface EventTrackingHandlers<TAccount = unknown> {
  syncEventSources?: DomainHandler<'sync_event_sources', TAccount>;
  logEvent?: DomainHandler<'log_event', TAccount>;
  syncAudiences?: DomainHandler<'sync_audiences', TAccount>;
  syncCatalogs?: DomainHandler<'sync_catalogs', TAccount>;
}

export interface SignalsHandlers<TAccount = unknown> {
  getSignals?: DomainHandler<'get_signals', TAccount>;
  activateSignal?: DomainHandler<'activate_signal', TAccount>;
}

export interface CreativeHandlers<TAccount = unknown> {
  listCreativeFormats?: DomainHandler<'list_creative_formats', TAccount>;
  listTransformers?: DomainHandler<'list_transformers', TAccount>;
  buildCreative?: DomainHandler<'build_creative', TAccount>;
  previewCreative?: DomainHandler<'preview_creative', TAccount>;
  listCreatives?: DomainHandler<'list_creatives', TAccount>;
  syncCreatives?: DomainHandler<'sync_creatives', TAccount>;
  getCreativeDelivery?: DomainHandler<'get_creative_delivery', TAccount>;
}

export interface GovernanceHandlers<TAccount = unknown> {
  createPropertyList?: DomainHandler<'create_property_list', TAccount>;
  updatePropertyList?: DomainHandler<'update_property_list', TAccount>;
  getPropertyList?: DomainHandler<'get_property_list', TAccount>;
  listPropertyLists?: DomainHandler<'list_property_lists', TAccount>;
  deletePropertyList?: DomainHandler<'delete_property_list', TAccount>;
  createCollectionList?: DomainHandler<'create_collection_list', TAccount>;
  updateCollectionList?: DomainHandler<'update_collection_list', TAccount>;
  getCollectionList?: DomainHandler<'get_collection_list', TAccount>;
  listCollectionLists?: DomainHandler<'list_collection_lists', TAccount>;
  deleteCollectionList?: DomainHandler<'delete_collection_list', TAccount>;
  listContentStandards?: DomainHandler<'list_content_standards', TAccount>;
  getContentStandards?: DomainHandler<'get_content_standards', TAccount>;
  createContentStandards?: DomainHandler<'create_content_standards', TAccount>;
  updateContentStandards?: DomainHandler<'update_content_standards', TAccount>;
  calibrateContent?: DomainHandler<'calibrate_content', TAccount>;
  validateContentDelivery?: DomainHandler<'validate_content_delivery', TAccount>;
  getMediaBuyArtifacts?: DomainHandler<'get_media_buy_artifacts', TAccount>;
  getCreativeFeatures?: DomainHandler<'get_creative_features', TAccount>;
  syncPlans?: DomainHandler<'sync_plans', TAccount>;
  checkGovernance?: DomainHandler<'check_governance', TAccount>;
  reportPlanOutcome?: DomainHandler<'report_plan_outcome', TAccount>;
  /** Authorize and scope report_plan_adjustment to its tenant and plan owner. */
  resolveReportPlanAdjustmentScope?: (
    ctx: HandlerContext<TAccount>,
    params: AdcpToolMap['report_plan_adjustment']['params']
  ) => CallerMutationScope | Promise<CallerMutationScope>;
  reportPlanAdjustment?: DomainHandler<'report_plan_adjustment', TAccount>;
  getPlanAuditLogs?: DomainHandler<'get_plan_audit_logs', TAccount>;
}

export interface ProtocolHandlers<TAccount = unknown> {
  /** Resolve the authenticated caller namespace used to isolate its subscriber set. */
  resolveScope?: (
    ctx: HandlerContext<TAccount>,
    params: AdcpToolMap['sync_agent_notification_configs']['params']
  ) => CallerMutationScope | Promise<CallerMutationScope>;
  /** Resolve the authenticated principal namespace used by principal lifecycle handlers. */
  resolvePrincipalScope?: (
    ctx: HandlerContext<TAccount>,
    params: AdcpToolMap['get_principal']['params'] | AdcpToolMap['sync_principal']['params']
  ) => CallerMutationScope | Promise<CallerMutationScope>;
  syncAgentNotificationConfigs?: DomainHandler<'sync_agent_notification_configs', TAccount>;
  getPrincipal?: DomainHandler<'get_principal', TAccount>;
  syncPrincipal?: DomainHandler<'sync_principal', TAccount>;
}

export interface AccountHandlers<TAccount = unknown> {
  listAccountChanges?: DomainHandler<'list_account_changes', TAccount>;
  listAccounts?: DomainHandler<'list_accounts', TAccount>;
  /**
   * Synchronous results must contain one row per dispatched entry in input
   * order. With schema validation enabled, the framework may withhold invalid
   * notification entries and merge their failures back into the response.
   */
  syncAccounts?: DomainHandler<'sync_accounts', TAccount>;
  syncGovernance?: DomainHandler<'sync_governance', TAccount>;
  getAccountFinancials?: DomainHandler<'get_account_financials', TAccount>;
  reportUsage?: DomainHandler<'report_usage', TAccount>;
  /**
   * AdCP 3.3 experimental `request_account` (`account.requests`): open or
   * change an account through the request lifecycle. Sellers registering it
   * advertise `account.requests` in capabilities and `experimental_features`.
   */
  requestAccount?: DomainHandler<'request_account', TAccount>;
}

export interface SponsoredIntelligenceHandlers<TAccount = unknown> {
  getOffering?: DomainHandler<'si_get_offering', TAccount>;
  initiateSession?: DomainHandler<'si_initiate_session', TAccount>;
  sendMessage?: DomainHandler<'si_send_message', TAccount>;
  terminateSession?: DomainHandler<'si_terminate_session', TAccount>;
}

/**
 * Brand rights covers identity and licensing workflows.
 *
 * `update_rights` is a first-class mutating tool — modify an existing rights
 * grant (extend dates, adjust impression caps, change pricing, pause/resume).
 * Schemas published in AdCP 3.0.x; framework dispatch parallels
 * `acquire_rights`.
 *
 * `creative_approval` is intentionally NOT in this handler bag — the spec
 * models it as an HTTP webhook (the buyer POSTs to the `approval_webhook`
 * URL returned from `acquire_rights`), not as an MCP/A2A tool. Adopters
 * wire the receiver to `BrandRightsPlatform.reviewCreativeApproval` and
 * use `legacyCreativeApprovalApproved` / `legacyCreativeApprovalRejected` /
 * `legacyCreativeApprovalPendingReview` / `legacyCreativeApprovalError`
 * from `@adcp/sdk/server` to build the webhook response.
 */
export interface BrandRightsHandlers<TAccount = unknown> {
  getBrandIdentity?: DomainHandler<'get_brand_identity', TAccount>;
  getRights?: DomainHandler<'get_rights', TAccount>;
  acquireRights?: DomainHandler<'acquire_rights', TAccount>;
  updateRights?: DomainHandler<'update_rights', TAccount>;
}

// ---------------------------------------------------------------------------
// Capabilities config
// ---------------------------------------------------------------------------

export interface AdcpCapabilitiesConfig {
  major_versions?: number[];
  /**
   * Release-precision versions this seller supports (AdCP 3.1+ per spec PR
   * `adcontextprotocol/adcp#3493`). Each entry parses to a major via
   * `parseAdcpMajorVersion` — the union of these majors and `major_versions`
   * defines the seller's accepted set for the wire-level
   * `adcp_major_version` / `adcp_version` claim a buyer may carry.
   *
   * 3.0-pinned sellers can ignore this field. 3.1+ sellers should declare
   * here the same release-precision strings they emit in `adcp_version` on
   * responses, so buyers receiving `VERSION_UNSUPPORTED` can read the
   * supported set off the error envelope and downgrade their pin.
   */
  supported_versions?: string[];
  features?: Partial<MediaBuyFeatures>;
  account?: Partial<AccountCapabilities> & { agent_onboarding?: import('../identity-3.3/types').AgentOnboarding };
  creative?: Partial<CreativeCapabilities>;
  extensions_supported?: readonly string[];
  /**
   * Vendor-namespaced extension capability data emitted at the top-level
   * `get_adcp_capabilities.ext` field. Each populated namespace should also
   * be listed in {@link extensions_supported}.
   */
  ext?: NonNullable<GetAdCPCapabilitiesResponse['ext']>;
  /**
   * RFC 9421 request-signing verifier capability. See
   * docs/building/implementation/security.mdx#signed-requests-transport-layer.
   * Emitted verbatim in `get_adcp_capabilities.request_signing`. Omit unless
   * the agent actually verifies incoming signatures — a `supported: true`
   * claim without a working verifier is graded as FAIL by the conformance
   * runner (see `@adcp/sdk/testing/storyboard/request-signing`).
   */
  request_signing?: NonNullable<GetAdCPCapabilitiesResponse['request_signing']> & {
    profiles?: ('adcp/request-signing/v1' | 'web-bot-auth')[];
  };
  /**
   * Specialism claims the agent supports. Each entry maps to a storyboard
   * bundle under `/compliance/{version}/specialisms/{id}/`; the AAO
   * compliance runner executes the matching storyboards to verify. Only
   * list specialisms the agent actually implements.
   */
  specialisms?: NonNullable<GetAdCPCapabilitiesResponse['specialisms']>;
  /**
   * @deprecated Idempotency capability data is derived exclusively from
   * the active `idempotency` store. This legacy override is ignored so an
   * unwired or mismatched store can never be advertised to buyers.
   */
  idempotency?: {
    replay_ttl_seconds?: number;
  };
  /** Freshness and notification support for the capability document. */
  capability_changes?: NonNullable<GetAdCPCapabilitiesResponse['adcp']['capability_changes']>;
  /**
   * The `adcp.principal` block (experimental `protocol.principal`): the caller-scoped
   * configuration sections `sync_principal` accepts. Use the principal runtime's
   * `capabilities`, which derives `supported_sections` from what it was configured with.
   * Advertised to callers pinned to 3.2 or later; `reporting_subscriptions` only to 3.3+.
   */
  principal?: NonNullable<GetAdCPCapabilitiesResponse['adcp']['principal']>;
  portfolio?: {
    publisher_domains: string[];
    primary_channels?: MediaChannel[];
    primary_countries?: string[];
    description?: string;
    advertising_policies?: string;
  };
  /**
   * Per-domain capability blocks deep-merged on top of the framework's
   * auto-derived response. Use when you need to surface fields the top-level
   * `AdcpCapabilitiesConfig` doesn't model — execution.targeting,
   * audience_targeting, content_standards channels, conversion_tracking
   * identifier types, compliance_testing scenarios, etc.
   *
   * Deep-merge semantics:
   * - nested objects merge recursively;
   * - arrays REPLACE (not concat) so callers stay in control of cardinality;
   * - primitive overrides replace the auto-derived value.
   *
   * Top-level fields the framework owns (`adcp`, `supported_protocols`,
   * `specialisms`, `extensions_supported`, `ext`) are not accepted here — configure
   * them via their dedicated fields on {@link AdcpCapabilitiesConfig}.
   */
  overrides?: AdcpCapabilitiesOverrides;
  /**
   * Seller-supplied fields of the `account.requests` block (AdCP 3.3, experimental). The block itself
   * is advertised automatically when `accounts.requestAccount` is registered: `supported: true`,
   * `request_task: 'request_account'`, `read_task: 'list_accounts'`, and `account.requests` in
   * `experimental_features`. Requires `accounts.requestAccount`.
   */
  accountRequests?: AccountRequestsCapabilityOptions;
  /**
   * `media_buy.reporting_delivery.offerings` ids served to AdCP 3.3 callers only, because their
   * report definition is at `contract_version` 1.2 (`core/reporting-report-definition.json`
   * `x-adcp-validation.package_dimension`). They are dropped from `get_adcp_capabilities` for
   * callers pinned below 3.3, and `reporting_delivery` goes too when none is left.
   * `createAdcpServerFromPlatform` fills this from the installed reporting service.
   */
  reportingAdcp33OnlyOfferingIds?: readonly string[];
}

/**
 * What a seller registering `request_account` adds to its `account.requests` capability block. Both
 * lists are advisory to buyers; the seller still validates each request.
 */
export interface AccountRequestsCapabilityOptions {
  /**
   * Account attributes the seller accepts in a change request (`account_id` plus fields). Absent or
   * empty means the seller only opens accounts. `currency` and `timezone` are changeable only when
   * listed.
   */
  changeableAttributes?: readonly NonNullable<AccountRequestsSupported['changeable_attributes']>[number][];
  /** Pending-action kinds the seller may issue, so buyers can prepare the people who will act. */
  pendingActionKinds?: readonly NonNullable<AccountRequestsSupported['pending_action_kinds']>[number][];
  /**
   * Set when the seller fires `account_request.changed`. A seller declaring it also declares
   * `capability_changes.notifications.supported: true`; without it, buyers poll `list_accounts`.
   */
  eventType?: 'account_request.changed';
}

/** Inclusive AdCP release range in which a registered tool is available. */
export interface AdcpToolVersionRange {
  /** Oldest release that can truthfully execute and project this tool. */
  min?: AdcpVersion | (string & {});
  /** Newest release that can truthfully execute and project this tool. */
  max?: AdcpVersion | (string & {});
}

/**
 * Per-domain capability overrides. See {@link AdcpCapabilitiesConfig.overrides}.
 *
 * Each field accepts the same shape as the corresponding block on
 * {@link GetAdCPCapabilitiesResponse}. A value of `null` explicitly removes
 * the auto-derived block; `undefined` (omission) is a no-op.
 *
 * **Values must be JSON-serializable plain objects.** Class instances, `Date`,
 * `Map`, `Set`, or any value with a non-`Object.prototype` prototype are
 * treated as opaque leaves and replace their target rather than merging.
 */
export interface AdcpCapabilitiesOverrides {
  /**
   * `buying_modes` may name the listed mode by its AdCP 4.0 name (`'listed'`)
   * or its 3.x name (`'wholesale'`); each buyer receives its release's name.
   */
  media_buy?:
    | (Partial<Omit<NonNullable<GetAdCPCapabilitiesResponse['media_buy']>, 'buying_modes'>> & {
        buying_modes?: ListingBuyingMode[];
      })
    | null;
  creative?: Partial<NonNullable<GetAdCPCapabilitiesResponse['creative']>> | null;
  /** `discovery_modes` may use `'listed'` (AdCP 4.0) or `'wholesale'` (3.x), as for `media_buy.buying_modes`. */
  signals?:
    | (Partial<Omit<NonNullable<GetAdCPCapabilitiesResponse['signals']>, 'discovery_modes'>> & {
        discovery_modes?: ListingDiscoveryMode[];
      })
    | null;
  governance?: Partial<NonNullable<GetAdCPCapabilitiesResponse['governance']>> | null;
  brand?: Partial<NonNullable<GetAdCPCapabilitiesResponse['brand']>> | null;
  sponsored_intelligence?: Partial<NonNullable<GetAdCPCapabilitiesResponse['sponsored_intelligence']>> | null;
  measurement?: Partial<NonNullable<GetAdCPCapabilitiesResponse['measurement']>> | null;
  experimental_features?: GetAdCPCapabilitiesResponse['experimental_features'] | null;
  account?: Partial<NonNullable<GetAdCPCapabilitiesResponse['account']>> | null;
  compliance_testing?: GetAdCPCapabilitiesResponse['compliance_testing'] | null;
  webhook_signing?:
    | (NonNullable<GetAdCPCapabilitiesResponse['webhook_signing']> & {
        profiles?: ('adcp/webhook-signing/v1' | 'web-bot-auth')[];
      })
    | null;
  identity?: GetAdCPCapabilitiesResponse['identity'] | null;
  /**
   * Conditional-fetch (`if_wholesale_feed_version`) support for `get_products` and `get_signals`.
   * The SDK does not derive it: a seller that serves versioned feeds declares it here.
   */
  wholesale_feed_versioning?: GetAdCPCapabilitiesResponse['wholesale_feed_versioning'] | null;
  /**
   * Wholesale feed change webhooks (`product.*`, `signal.*`, `wholesale_feed.bulk_change`). The SDK
   * does not derive it: a seller that emits those events declares it here.
   */
  wholesale_feed_webhooks?: GetAdCPCapabilitiesResponse['wholesale_feed_webhooks'] | null;
  /**
   * AdCP 4.0 name of {@link AdcpCapabilitiesOverrides.wholesale_feed_versioning}. Set one or the
   * other; each buyer receives its release's name.
   */
  listing_versioning?: GetAdCPCapabilitiesResponse['wholesale_feed_versioning'] | null;
  /**
   * AdCP 4.0 name of {@link AdcpCapabilitiesOverrides.wholesale_feed_webhooks}. Set one or the
   * other; each buyer receives its release's name. `event_types` may use `listing.bulk_change`.
   */
  listing_webhooks?:
    | (Omit<NonNullable<GetAdCPCapabilitiesResponse['wholesale_feed_webhooks']>, 'event_types'> & {
        event_types?: string[];
      })
    | null;
  request_signing?:
    | (NonNullable<GetAdCPCapabilitiesResponse['request_signing']> & {
        profiles?: ('adcp/request-signing/v1' | 'web-bot-auth')[];
      })
    | null;
}

// ---------------------------------------------------------------------------
// Signed-requests auto-wiring
// ---------------------------------------------------------------------------

/**
 * Inputs for the auto-wired RFC 9421 request-signature verifier. When set on
 * {@link AdcpServerConfig}, `createAdcpServer` builds an Express-shaped
 * verifier middleware and attaches it to the returned `McpServer` via
 * {@link ADCP_PRE_TRANSPORT}. `serve()` discovers the attached middleware and
 * mounts it as the transport-layer `preTransport` hook, so every inbound MCP
 * request passes the verifier before reaching the JSON-RPC router.
 *
 * A seller wiring this config MUST also publish a buyer-visible discovery
 * surface in `capabilities`, one of:
 *
 * - **3.1+ canonical (recommended):** set
 *   `capabilities.request_signing.supported: true`. Buyers learn the agent
 *   verifies signatures from `get_adcp_capabilities`; no deprecated specialism
 *   claim required. The universal `signed_requests` storyboard grades on this
 *   signal alone.
 * - **Back-compat:** add `'signed-requests'` to `capabilities.specialisms`.
 *   The 3.0-era enum value is preserved through the AdCP 4.0 deprecation cycle
 *   (adcp#3075); when this path is taken the runner emits
 *   `signed_requests_specialism_deprecated` (adcp-client#2082, adcp#4796).
 *
 * `createAdcpServer` throws at construction time when `signedRequests` is set
 * but neither discovery surface is declared, closing the footgun where the
 * verifier silently rejects every signed request from buyers who never learned
 * to sign. The inverse (specialism or capability declared without a
 * `signedRequests` config) is logged loudly but not thrown — legacy servers
 * that hand-build the middleware via `serve({ preTransport })` stay
 * conformant.
 *
 * `jwks`, `replayStore`, and `revocationStore` should be hoisted outside
 * the agent factory so a single verifier instance serves every request —
 * otherwise each request would build a fresh replay store and the rate-
 * abuse / replay-detection guards would be per-request (i.e. broken).
 */
export interface SignedRequestsConfig {
  webBotAuth?: import('./auth-signature').VerifySignatureAsAuthenticatorOptions['webBotAuth'];
  assertLegacyOriginAllowed?: (agentUrl: string) => Promise<void>;
  /** Resolves legacy RFC 9421 keys. May be omitted for a Web Bot Auth-only endpoint. */
  jwks?: JwksResolver;
  /** Stores `(keyid, signature-bytes, expires)` tuples for replay detection. */
  replayStore: ReplayStore;
  /** Consulted for revoked `kid` / `jti` before accepting a signature. */
  revocationStore: RevocationStore;
  /**
   * Operation names that MUST arrive signed. Defaults to every statically
   * mutating AdCP tool (per the framework's {@link MUTATING_TASKS}) plus
   * `get_products`, whose AdCP 3.2 proposal-finalize variant is state-changing.
   * Because signing policy is advertised at tool granularity, enabling that
   * protection also requires signatures on ordinary `get_products` reads.
   */
  required_for?: string[];
  /**
   * JSON-RPC protocol method names that MUST arrive signed. Separate from
   * AdCP tool names in `required_for`; examples include `tasks/cancel`.
   */
  protocol_methods_required_for?: string[];
  /** Defaults to `required` on 3.2 and `either` on legacy endpoints. */
  covers_content_digest?: ContentDigestPolicy;
  /**
   * Resolve the `agent_url` claim the verifier stamps on successful results.
   * Useful when a single seller hosts multiple brands and the buyer's
   * signing key is scoped to a brand identifier rather than the root.
   */
  agentUrlForKeyid?: (keyid: string) => string | undefined;
  /**
   * Shape the signer identity exposed to handlers. The framework attaches a
   * branded `http_sig` credential when `agentUrlForKeyid` resolves, unless
   * this callback explicitly supplies another credential. When `serve()` also
   * authenticates the request, this callback must resolve the signer to that
   * same authenticated principal or the request is rejected.
   */
  makePrincipal?: (signer: import('../signing/types').VerifiedSigner) => AuthPrincipal;
}

/**
 * Symbol under which `createAdcpServer` attaches the auto-wired `preTransport`
 * function to the returned `McpServer`. `serve()` reads this symbol to mount
 * the verifier. Consumers typically don't need to touch it; it's exported for
 * tests and for downstream frameworks that want the same wiring.
 */
export const ADCP_PRE_TRANSPORT: unique symbol = Symbol.for('@adcp/client.preTransport');

/**
 * Per-request canonical endpoint scope stamped by `serve()` on the underlying
 * SDK server while it dispatches a request. Internal transport contract; it
 * is intentionally independent of authentication so anonymous deployments
 * receive the same multi-host idempotency isolation.
 */
export const ADCP_SERVE_IDEMPOTENCY_SCOPE: unique symbol = Symbol.for('@adcp/client.serveIdempotencyScope');

/**
 * Diagnostic snapshot of the signed-requests wiring on a returned server.
 * Read via `server[ADCP_SIGNED_REQUESTS_STATE]` so integration tests and
 * operator boot diagnostics can assert on the claim/config pairing without
 * parsing log output. Populated on every `createAdcpServer` call.
 */
export interface AdcpSignedRequestsState {
  /** True when `signedRequests: {...}` was passed and the verifier is auto-wired. */
  autoWired: boolean;
  /** True when `capabilities.specialisms` includes `'signed-requests'`. */
  specialismClaimed: boolean;
  /** True when `capabilities.request_signing.supported === true`. */
  capabilitySupported: boolean;
  /**
   * Non-fatal mismatch state. `'ok'` when wiring + claim + supported are
   * all aligned (or all off); `'claim_without_config'` when the claim is
   * set but no `signedRequests` config was passed (legacy manual
   * `serve({ preTransport })` path — logged but not thrown).
   */
  mismatch: 'ok' | 'claim_without_config';
}

/**
 * Symbol under which `createAdcpServer` attaches the `AdcpSignedRequestsState`
 * snapshot. Use `server[ADCP_SIGNED_REQUESTS_STATE]` to inspect wiring from
 * tests or boot diagnostics.
 */
export const ADCP_SIGNED_REQUESTS_STATE: unique symbol = Symbol.for('@adcp/client.signedRequestsState');

/**
 * Symbol marking that a server's `instructions` was supplied as a function
 * (lazy / per-session form) rather than a static string. `serve()` reads
 * this to refuse `reuseAgent: true` — the function is captured once at
 * construction and would not re-evaluate per session under server reuse.
 *
 * Internal contract between `createAdcpServer` and `serve()`. Adopters
 * who instantiate `McpServer` directly (without `createAdcpServer`) and
 * want their own marker semantics should not import this symbol.
 */
export const ADCP_INSTRUCTIONS_FN: unique symbol = Symbol.for('@adcp/client.instructionsFn');

/**
 * Resolve function-form instructions for transports without a legacy
 * `initialize` handshake (notably MCP 2026-07-28). Internal contract between
 * `createAdcpServer` and transport adapters.
 */
export const ADCP_INSTRUCTIONS_RESOLVER: unique symbol = Symbol.for('@adcp/client.instructionsResolver');

/**
 * Pre-resolution session context passed to a function-form `instructions`.
 * Slim by design — no `account` (resolution hasn't run yet at MCP `initialize`
 * time, which is the natural eval moment for per-session instructions).
 *
 * Both fields are reserved: today they are always `undefined` because the
 * framework's `serve()` does not yet plumb auth + registry state into the
 * factory before MCP `initialize`. Adopters who need tenant identity should
 * use closures captured in their factory's HTTP-scoped state. The shape is
 * forward-compatible: when the framework wires authInfo/agent through, the
 * fields will populate without breaking existing function bodies.
 *
 * @see AdcpServerConfig.instructions
 * @public
 */
export interface SessionContext {
  /**
   * @reserved Always `undefined` in v6.x. The framework does not yet plumb
   * `authInfo` into the factory before MCP `initialize` — use closures
   * captured in your factory's HTTP-scoped state for tenant identity today.
   * Forward-compatible: when the framework wires this through, your
   * `ctx.authInfo?.…` reads start returning real values without breaking
   * existing function bodies.
   */
  readonly authInfo?: ResolvedAuthInfo;

  /**
   * @reserved Always `undefined` in v6.x. The framework does not yet plumb
   * the resolved `BuyerAgent` into the factory before MCP `initialize` —
   * use closures captured in your factory's HTTP-scoped state for tenant
   * identity today. Forward-compatible: when the framework wires this
   * through, your `ctx.agent?.…` reads start returning real values without
   * breaking existing function bodies.
   */
  readonly agent?: BuyerAgent;
}

/**
 * Behavior when a function-form `instructions` callback throws or its
 * returned Promise rejects.
 *
 * - `'skip'` (default) — log server-side, treat as `undefined` (no
 *   instructions). Right for prose-of-flavor (brand manifests, marketing
 *   copy) where a registry fetch failure must not kill the buyer's session.
 * - `'fail'` — rethrow (sync) / re-reject (async). The MCP `initialize`
 *   handshake then fails at the transport layer (this is NOT an
 *   `adcp_error` envelope — it kills the session). Right for adopters
 *   whose instructions carry load-bearing policy where stale/missing
 *   guidance is worse than a connection retry.
 *
 * @public
 */
export type OnInstructionsError = 'skip' | 'fail';

/**
 * A value that is either `T` directly or a `Promise<T>`.
 *
 * Used in callback signatures that support both synchronous and asynchronous
 * returns (e.g. `instructions`), so adopters can return either a plain
 * string or an `async` function without separate overloads.
 *
 * @public
 */
export type MaybePromise<T> = T | Promise<T>;

/**
 * Shape of the preTransport function attached by `createAdcpServer` when
 * `signedRequests` is configured. Returns `true` if the middleware has already
 * sent a response (e.g., 401 on verification failure), `false` to continue
 * into MCP dispatch.
 */
export type AdcpPreTransport = (
  req: import('http').IncomingMessage & { rawBody?: string },
  res: import('http').ServerResponse
) => Promise<boolean>;

// ---------------------------------------------------------------------------
// Custom tool config
// ---------------------------------------------------------------------------

/** UI hints for a custom tool backed by an MCP App. */
export type McpAppUiMeta = NonNullable<McpAppToolMeta['ui']>;

/** Typed MCP App metadata normalized by the official MCP Apps helper. */
export type McpAppMeta = McpAppToolMeta;

/**
 * The active AdCP 3.2 media-buy MCP catalog.
 *
 * Deprecated compatibility entry points such as `get_products`,
 * `create_media_buy`, and `update_media_buy` are deliberately absent. A
 * server may still keep those tools callable for older buyers while
 * advertising this compact surface to new MCP clients.
 *
 * @public
 */
export const MEDIA_BUY_MCP_TOOL_PROFILE = [
  'accept_proposal',
  'buy_products',
  'control_media_buy',
  'decline_proposals',
  'get_account_financials',
  'get_adcp_capabilities',
  'get_media_buy_delivery',
  'get_media_buys',
  'get_principal',
  'get_reporting_status',
  'get_task_status',
  'list_accounts',
  'list_collections',
  'list_creatives',
  'list_products',
  'list_tasks',
  'log_event',
  'provide_performance_feedback',
  'refine_proposals',
  'report_usage',
  'request_proposals',
  'sync_accounts',
  'sync_principal',
  'sync_audiences',
  'sync_catalogs',
  'sync_creatives',
  'sync_event_sources',
  'sync_governance',
  'sync_reporting_status',
  'sync_reporting_receipts',
  'list_proposals',
  'report_media_buy_issue',
  'get_media_buy_issue',
  'request_account',
] as const;

export type AdcpMcpToolProfile = 'auto' | 'media-buy' | 'all';

/** MCP request facts supplied to a custom-tool handler by the AdCP framework. */
export type AdcpCustomToolHandlerExtra = RequestHandlerExtra<ServerRequest, ServerNotification> & {
  /** Immutable SDK-selected AdCP release for this request. */
  readonly servedAdcpVersion: string;
};

/** Version-aware custom-tool callback preserving the MCP SDK's schema inference. */
export type AdcpCustomToolHandler<InputArgs extends undefined | ZodRawShapeCompat | AnySchema = undefined> =
  BaseToolCallback<CallToolResult, AdcpCustomToolHandlerExtra, InputArgs>;

/**
 * Declarative registration for a tool outside {@link AdcpToolMap} — seller
 * extensions (e.g. collection-list helpers), test-harness endpoints
 * (`comply_test_controller`), or AdCP surfaces whose JSON Schemas haven't
 * landed in the framework yet.
 *
 * These tools **bypass the framework's spec-tool pipeline**:
 * idempotency middleware, governance pre-checks, account resolution,
 * and response wrapping are all skipped. The handler receives the
 * arguments parsed by `inputSchema` and must return a `CallToolResult` directly.
 * If you need any of those behaviors, call the framework helpers from
 * inside the handler (e.g., `checkGovernance(...)`, `adcpError(...)`).
 *
 * Type parameters match the SDK's `McpServer.registerTool` signature so
 * argument and response types infer from the declared schemas.
 */
export interface AdcpCustomToolConfig<
  InputArgs extends undefined | ZodRawShapeCompat | AnySchema = undefined,
  OutputArgs extends ZodRawShapeCompat | AnySchema | undefined = undefined,
> {
  /** Human-readable description — surfaced in `tools/list`. */
  description?: string;
  /** Optional title hint for the MCP inspector. */
  title?: string;
  /**
   * Zod raw shape or schema for argument validation.
   *
   * `tools/list` advertises it unchanged, but the framework validates it
   * rather than the MCP SDK: a call that fails it returns an AdCP
   * `INVALID_REQUEST` with `field`, field-level `issues` and the caller's
   * `context` echoed, and never reaches the handler. A call that passes
   * reaches the handler with the parsed value, so coercion, defaults and
   * transforms apply on every transport.
   *
   * Runs before identity authorization. Keep it free of side effects (no
   * async refinements that hit data stores) and do access checks in the
   * handler.
   */
  inputSchema?: InputArgs;
  /**
   * Zod raw shape or schema for the declared response payload.
   *
   * Forwarded verbatim to `registerTool`. The MCP SDK validates every
   * non-error response's `structuredContent` against this schema on the
   * server AND on the buyer's client (the latter fires regardless of
   * `isError` — see the `NOTE on outputSchema` block earlier in this
   * file). Framework-registered AdCP tools skip this field for that
   * reason; custom tools opt in here and own the trade-off.
   *
   * Footgun: a too-strict schema (e.g. `z.never()`, or one that
   * accidentally rejects the caller's own valid shape) turns the tool
   * into a silent client-side validation error for every buyer. The
   * seller sees a successful response go out; the buyer receives an
   * `Output validation error`. Test against a real buyer call before
   * relying on this.
   */
  outputSchema?: OutputArgs;
  /** Tool annotations (readOnlyHint / destructiveHint / idempotentHint / openWorldHint). */
  annotations?: ToolAnnotations;
  /** Portable MCP App metadata surfaced unchanged in `tools/list`. */
  _meta?: McpAppMeta;
  /**
   * Tool handler. Gets `args` parsed by `inputSchema` and
   * must return a `CallToolResult`. Use `capabilitiesResponse`,
   * `mediaBuyResponse`, `adcpError`, or a hand-built `{ content, structuredContent? }`.
   */
  handler: AdcpCustomToolHandler<InputArgs>;
}

// ---------------------------------------------------------------------------
// Server config
// ---------------------------------------------------------------------------

/**
 * Public shape for the `webhooks` option on {@link AdcpServerConfig}.
 * Concrete name + export so adopters can write `webhooks: WebhooksConfig`
 * without reaching for a `Pick<WebhookEmitterOptions, ...>` reproduction
 * (and without falling back to `as any` when they typed it loosely).
 *
 * Subset of {@link WebhookEmitterOptions} the framework lifts to the
 * server config: signing key/provider, retry policy, immutable delivery
 * store, fetch override, user-agent + tag, per-attempt authorization, and
 * the per-emit observability hooks. Other emitter-internal knobs (rate limits, transport pool
 * sizing) stay on `WebhookEmitterOptions` for direct emitter callers.
 *
 * @public
 */
export type WebhooksConfig = Pick<
  WebhookEmitterOptions,
  | 'signerKey'
  | 'signerProvider'
  | 'webBotAuth'
  | 'signingProfile'
  | 'retries'
  | 'deliveryStore'
  | 'idempotencyKeyStore'
  | 'deliveryRetryHorizonSeconds'
  | 'deliveryRecovery'
  | 'generateIdempotencyKey'
  | 'authorizeAttempt'
  | 'fetch'
  | 'userAgent'
  | 'tag'
> & {
  /** Stable publisher namespace for shared delivery-store keys. Defaults to the trusted server name. */
  publisherScope?: string;
  /** Trusted fallback namespace for a genuinely single-tenant server. */
  tenantScope?: string;
  /** Observability: emitter-wide onAttempt hook. */
  onAttempt?: WebhookEmitterOptions['onAttempt'];
  /** Observability: emitter-wide onAttemptResult hook. */
  onAttemptResult?: WebhookEmitterOptions['onAttemptResult'];
  /** Observability: receives failures isolated from attempt observers. */
  onAttemptObserverError?: WebhookEmitterOptions['onAttemptObserverError'];
};

/** One request or response conversion between the server's release and a buyer's. */
export interface AdcpVersionTranslationEvent {
  tool: string;
  direction: 'request' | 'response';
  /** Release the payload was converted from. */
  fromVersion: string;
  /** Release the payload was converted to. */
  toVersion: string;
  /** What each conversion step removed or moved. */
  drifts: VersionDrift[];
}

export interface AdcpServerConfig<TAccount = unknown> {
  /**
   * Experimental 3.3 authorization, invoked before idempotency and handler side effects.
   * It binds the server to AdCP 3.3 and older callers: its draft schemas are overlays on
   * the 3.3 documents, so an `adcpVersion` on a newer major is refused.
   */
  identity33?: {
    authorize: (ctx: HandlerContext<TAccount>, tool: string, params: unknown) => Promise<void>;
  };

  name: string;
  version: string;

  /**
   * Controls the tools advertised by MCP `tools/list` without removing
   * compatibility call routes.
   *
   * - `auto` (default): a 3.2 server with any compact media-buy lifecycle
   *   handler advertises the spec's active `media-buy` profile.
   * - `media-buy`: always advertise the intersection of registered tools and
   *   the active 3.2 media-buy profile.
   * - `all`: advertise every registered tool, including deprecated aliases.
   *
   * This is a discovery filter, not an authorization boundary. In `auto` and
   * `media-buy` modes, registered legacy tools remain callable so 3.0/3.1
   * buyers that already know their tool names continue to work.
   */
  mcpToolProfile?: AdcpMcpToolProfile;

  /**
   * Require framework-resolved account context on compact lifecycle
   * mutations before replay lookup. Enabled by the decisioning-platform
   * adapter; raw-handler adopters can retain their own scope resolver during
   * the compatibility window.
   *
   * @internal
   */
  requireCompactMutationAccountScope?: boolean;

  /**
   * Expose generated top-level AdCP request shapes in MCP `tools/list`.
   *
   * Defaults to `false`, preserving the long-standing passthrough schema so
   * the framework AJV validator remains the only validation gate shared by
   * MCP and A2A. Set to `true` when generic MCP clients need argument hints
   * from `tools/list`; known AdCP tools use shallow key hints derived from
   * `TOOL_INPUT_SHAPES` and unknown/custom framework surfaces fall back to
   * passthrough.
   */
  exposeToolSchemas?: boolean;

  /**
   * Newest AdCP protocol version this server supports. A server that sets
   * neither this nor `capabilities.supported_versions` / `major_versions`
   * serves AdCP 3 callers up to {@link DEFAULT_ADCP_VERSION}, and its handlers
   * use the shapes of the SDK's generated types ({@link ADCP_VERSION}).
   *
   * Set it to `'4.0.0-beta.1'` to also serve that prerelease: the server then
   * advertises the stable AdCP 3 releases plus `4.0-beta.1`, and still answers
   * a request that names no release in {@link DEFAULT_ADCP_VERSION}. Listing
   * `'4.0-beta.1'` in `capabilities.supported_versions` opts in too, with
   * exactly the listed releases. Set `adcpVersion` to an older release to pin
   * the entire server to that release.
   *
   * Not the same as `version` (the publisher's app version, e.g., `'1.4.2'`).
   *
   * Pins without a bundled schema release throw `ConfigurationError` at
   * construction. Per-request schema and wire selection never exceeds this
   * value.
   *
   * Handlers run in this release for every caller: requests are converted up
   * to it, and handler responses are read in its shape and converted down to
   * the served release (`ctx.servedAdcpVersion`). Raising the ceiling, for
   * example to enable a prerelease preview, therefore changes the shape every
   * handler returns for older pins too, stable pins included. Negotiation is
   * unaffected: a release pin never selects a prerelease, a prerelease pin
   * matches only an advertised prerelease exactly, and when this value is a
   * prerelease and `capabilities.supported_versions` is unset, the derived
   * window holds the stable releases plus this preview, never another preview
   * the SDK packages.
   *
   * Typed as `AdcpVersion | (string & {})` so editors autocomplete
   * canonical values from {@link COMPATIBLE_ADCP_VERSIONS} while still
   * accepting forward-compatible strings.
   */
  adcpVersion?: AdcpVersion | (string & {});

  /**
   * AdCP release selected when a caller omits both version claims. Defaults
   * to the newest release this server advertises at or below `adcpVersion`,
   * and never to a newer major than {@link DEFAULT_ADCP_VERSION} while the
   * server also advertises a release of that major.
   *
   * Set this below `adcpVersion` to keep unversioned callers on a conservative
   * wire contract while allowing explicit callers to opt into newer releases.
   * The value must be bundled, included in the server's effective advertised
   * releases, and no newer than `adcpVersion`.
   */
  defaultAdcpVersion?: AdcpVersion | (string & {});

  /**
   * Accept the SDK's wire-version aliases (today `3.3-rc.3` for `3.3`).
   * Defaults to `true`.
   *
   * An alias is accepted only while this server serves its target release
   * exactly. A request pinned to the alias is then validated and dispatched
   * as the target release (handlers see `adcp_version: '3.3'` and
   * `ctx.servedAdcpVersion` `'3.3'`), and the tool call's response echoes the
   * alias the buyer sent. The rewrite wraps every tool registered on the
   * server, through its `registerTool`, so `customTools` and tools registered
   * later (such as the test controller) get it too.
   *
   * When `capabilities.supported_versions` lists the target, the alias is
   * appended to the advertised list, because a buyer sends a prerelease pin
   * only to a seller that lists it. A server with no configured
   * `supported_versions` advertises nothing new: adding a list would change
   * how older buyers negotiate with it. Such a server still accepts the alias.
   *
   * MCP `tools/list` pinned to the alias lists the target release's tools
   * and input schemas, on both the legacy and the 2026-07-28 MCP transports.
   * Its `_meta.adcp_version` names the release listed (the target), as it
   * does for any pin.
   *
   * Known limit: MCP `tasks/result` and webhook deliveries for a task created
   * under the alias carry the target release (`3.3`), not the alias.
   *
   * Each alias is a deprecation bridge for buyers still on the last release
   * candidate, and is removed in the next SDK major (`3.3-rc.3` in 18.0).
   * Set `false` to refuse aliases now. That removes only the alias: requests
   * pinned to it get `VERSION_UNSUPPORTED`, and the advertised list is the
   * configured one.
   */
  wireVersionAliases?: boolean;

  /**
   * Called each time the framework converts a request up from, or a
   * handler's response down to, a buyer's older release. `drifts` lists every
   * field the conversion removed or moved, with JSON paths, so a seller can
   * record what an older buyer did not receive. Terms a digest covers are never
   * among the removed fields: they are sent as they were hashed, or withheld
   * and reported as `version_hashed_terms_withheld`. Committed terms the
   * buyer's release does not accept are sent all the same, and reported as
   * `version_hashed_terms_sent_unaccepted`. The same events are logged
   * at `debug` (requests) and `info` (responses). A throwing callback is
   * logged and ignored.
   */
  onVersionTranslation?: (event: AdcpVersionTranslationEvent) => void;

  /**
   * Per-tool inclusive protocol-release availability. This narrows, but does
   * not replace, the server-wide releases declared through capabilities.
   * Discovery and dispatch use the same range, so an unavailable tool is
   * hidden and returns VERSION_UNSUPPORTED without reaching adopter code.
   */
  toolVersions?: Readonly<Record<string, AdcpToolVersionRange>>;

  /**
   * Resolve an account from an AccountReference.
   * Called on every request that has an `account` field.
   * Return null if the account doesn't exist — framework responds ACCOUNT_NOT_FOUND.
   *
   * The second argument carries the AdCP `toolName` and, when `serve()` is
   * configured with `authenticate`, the caller's `authInfo`. Adapters that
   * need the caller's upstream platform token to look up the account can
   * read it from `ctx.authInfo` here and attach anything they want to the
   * resolved account.
   *
   * Single-argument resolvers (`async (ref) => ...`) are valid — TypeScript
   * allows a shorter parameter list.
   *
   * **Do not persist `authInfo` outside the returned account object.** The
   * framework makes no isolation guarantees about values closed over by the
   * resolver; caching `authInfo` into shared state can leak the caller's
   * principal across requests.
   */
  resolveAccount?: (ref: AccountReference, ctx: ResolveAccountContext) => Promise<TAccount | null>;

  /**
   * Opt in to strict buyer-supplied account references. Default `false` in
   * SDK 14 on older routes. AdCP 3.3 routes always require verified references.
   *
   * When `true`:
   * - A request that carries `account` on a server without `resolveAccount`
   *   fails with `ACCOUNT_NOT_FOUND` instead of reaching the handler
   *   unverified. An auth-only `resolveAccountFromAuth` does not authorize an
   *   arbitrary reference.
   * - A seller that declares `capabilities.account.requiredForProducts`
   *   refuses `get_products` with `ACCOUNT_REQUIRED` when the request carries
   *   no account and authentication resolves none.
   * - `list_accounts.account` is treated as a filter: `resolveAccount` is not
   *   called for it, and `ctx.account` comes from `resolveAccountFromAuth`.
   * - On `createAdcpServerFromPlatform` with `accounts.resolution: 'implicit'`,
   *   an account whose returned identity metadata (`brand`, `operator`,
   *   `operator_unit`, `currency`, `timezone`, `sandbox`) disagrees with the
   *   supplied natural key is refused with `ACCOUNT_NOT_FOUND`.
   *
   * When `false` (default), each case keeps the SDK 14.0 behavior and logs a
   * deprecation warning once per process per warning code (`logger.warn`, plus
   * `process.emitWarning` outside `NODE_ENV=production`); later occurrences
   * log at debug level. Configure a reference-aware `resolveAccount` that
   * returns `null` for unknown or unauthorized references, then set this
   * flag. See `docs/guides/account-resolution.md`.
   */
  strictAccountReferences?: boolean;

  /**
   * Resolve an account when the wire request doesn't carry one.
   *
   * For tools whose request schema lacks an `account` field
   * (`provide_performance_feedback`, `list_creative_formats`, the
   * `tasks/get` polling path, etc.), the framework can't extract a wire
   * ref. When this resolver is configured, the framework calls it with the
   * caller's `authInfo` instead so upstream-managed-namespace agents
   * (`resolution: 'derived'`, when the credential reaches exactly one
   * account) and principal-keyed agents (`resolution: 'implicit'`) still get
   * a tenant-scoped `ctx.account`.
   *
   * Returns `null` when no account can be derived. Account-scoped operations
   * then fail with correctable `ACCOUNT_REQUIRED`; tools that legitimately
   * do not need tenant scoping (publisher-wide format catalogs) still run
   * with `ctx.account` undefined.
   */
  resolveAccountFromAuth?: (ctx: ResolveAccountContext) => Promise<TAccount | null>;

  /**
   * Buyer-agent identity registry. Optional. When
   * configured, framework calls `agentRegistry.resolve(authInfo)` once per
   * request after `authInfo` is populated and before `resolveAccount`. The
   * resolved {@link BuyerAgent} is threaded through `ctx.agent` to
   * `resolveAccount`, `resolveAccountFromAuth`, `resolveSessionKey`, and
   * the specialism handlers.
   *
   * Adopters construct via {@link BuyerAgentRegistry.signingOnly},
   * {@link BuyerAgentRegistry.bearerOnly}, or {@link BuyerAgentRegistry.mixed}.
   * When omitted, `ctx.agent` stays `undefined` and the framework's request
   * flow is unchanged — strict opt-in.
   *
   * Behavior:
   * - Registry returns a `BuyerAgent` → framework freezes the record (and
   *   its `billing_capabilities` Set) and sets `ctx.agent`.
   * - Registry returns `null` → `ctx.agent` stays undefined; dispatch
   *   continues. For `sync_accounts.billing`, an unresolved agent under a
   *   configured registry gets the oracle-safe `BILLING_NOT_SUPPORTED`
   *   surface rather than `BILLING_NOT_PERMITTED_FOR_AGENT`.
   * - Registry throws → framework returns `SERVICE_UNAVAILABLE`. Inner
   *   error logged server-side.
   *
   * Resolved records drive status/sandbox enforcement and
   * `sync_accounts.billing` capability gates.
   */
  agentRegistry?: BuyerAgentRegistry;

  /**
   * Derive a session-scoping key from the request. Populates `ctx.sessionKey`
   * so handlers don't re-implement key derivation (tenant, brand, publisher
   * account id, etc.). Called after `resolveAccount`, so the resolved account
   * is available.
   *
   * Return `undefined` to leave `ctx.sessionKey` unset (e.g., for anonymous
   * or public tools).
   */
  resolveSessionKey?: (ctx: SessionKeyContext<TAccount>) => string | undefined | Promise<string | undefined>;

  /**
   * When `true`, framework-produced `SERVICE_UNAVAILABLE` errors include the
   * underlying `err.message` in `details.reason` (helpful in dev, but can leak
   * DB driver messages, file paths, or schema info to remote callers).
   *
   * Defaults:
   *   - `NODE_ENV === 'production'` → `false` (safe default for live agents).
   *   - Otherwise → `true` (dev/test/CI surface the cause chain so
   *     `SERVICE_UNAVAILABLE: encountered an internal error` becomes
   *     `SERVICE_UNAVAILABLE: Cannot find module '@adcp/sdk/foo'`.
   *     Matrix runs spent weeks on opaque SU errors before this default flipped).
   *
   * Explicit `exposeErrorDetails: true | false` always wins.
   */
  exposeErrorDetails?: boolean;

  /** Logger for framework decisions. Defaults to no-op. */
  logger?: AdcpLogger;

  /**
   * State store for persisting domain objects across requests.
   * Defaults to InMemoryStateStore. Use PostgresStateStore for production.
   */
  stateStore?: AdcpStateStore;

  /**
   * Task registry for async task lifecycle records.
   *
   * Usually supplied by `createAdcpServerFromPlatform`; low-level callers
   * only need this when they want `compliance.reset()` to flush in-memory
   * task records between repeated test runs.
   */
  taskRegistry?: TaskRegistry;

  // Domain handler groups — register only what you support
  mediaBuy?: MediaBuyHandlers<TAccount>;
  proposalNegotiation?: ProposalNegotiationHandlers<TAccount>;
  signals?: SignalsHandlers<TAccount>;
  creative?: CreativeHandlers<TAccount>;
  governance?: GovernanceHandlers<TAccount>;
  protocol?: ProtocolHandlers<TAccount>;
  accounts?: AccountHandlers<TAccount>;
  eventTracking?: EventTrackingHandlers<TAccount>;
  sponsoredIntelligence?: SponsoredIntelligenceHandlers<TAccount>;
  brandRights?: BrandRightsHandlers<TAccount>;

  /** Explicit capabilities overrides (merged on top of auto-detected). */
  capabilities?: AdcpCapabilitiesConfig;
  /**
   * Idempotency store for mutating requests. When configured, the framework:
   *
   * - Requires `idempotency_key` on every mutating request (returns
   *   `INVALID_REQUEST` when missing)
   * - Replays the cached response for matching `(principal, key, payload)`
   *   and injects `replayed: true` on the envelope
   * - Returns `IDEMPOTENCY_CONFLICT` for same-key-different-payload
   * - Returns `IDEMPOTENCY_EXPIRED` when the key is past the TTL
   * - Declares `adcp.idempotency.replay_ttl_seconds` on `get_adcp_capabilities`
   *
   * Scoping: by default uses `ctx.sessionKey` as the principal. Override
   * via `resolveIdempotencyPrincipal`.
   *
   * Pass the literal string `'disabled'` to suppress idempotency
   * enforcement end-to-end: schema validation tolerates a missing
   * `idempotency_key` on mutating tools, the replay/conflict middleware
   * is skipped, and the missing-store guardrail log is silenced. Intended
   * for non-production test fleets that don't model idempotency replay
   * — production servers should always wire a real store. The framework
   * logs an info-level warning at construction when this mode is used
   * outside `NODE_ENV=test` so the choice is visible.
   */
  idempotency?: IdempotencyStore | 'disabled';
  /**
   * Derive the idempotency principal from the handler context, the
   * request params, and the tool name. Defaults to `ctx.sessionKey`. Two
   * buyers that share a sessionKey would share cache entries — if that's
   * not what you want, return something more specific (e.g., an
   * operator_id) from this hook.
   *
   * Receives `params` and `toolName` so callers can fold request-shape
   * identity into the principal when needed (e.g., scoping by a custom
   * tenant header). For per-session scoping (`si_send_message`), the
   * framework already folds `params.session_id` into the scope tuple —
   * the principal is still the authenticated buyer.
   */
  resolveIdempotencyPrincipal?: (
    ctx: HandlerContext<TAccount>,
    params: IdempotencyPrincipalParams,
    toolName: AdcpServerToolName
  ) => string | undefined;
  /**
   * Resolve the reporting consumer identity that `sync_reporting_status` and
   * `sync_reporting_receipts` evidence is deposited for — the same identity
   * the reporting handlers record under.
   *
   * When present it is the replay namespace for that tool. The credential is
   * not a safe substitute: an adopter may map two operator seats sharing one
   * OAuth `client_id` to different reporting consumers, and keying replay by
   * `oauth:<client_id>` then let the second seat be served the first's cached
   * response and never record its own receipt. Absent this resolver the
   * framework falls back to the canonical credential identity, which is
   * correct exactly when the credential *is* the consumer.
   *
   * `createAdcpServerFromPlatform` wires this from the reporting platform's
   * own `resolveConsumerId`, so a service-installed deployment gets it for
   * free. Called once per dispatched reporting evidence mutation, in addition
   * to the handler's own call.
   */
  resolveReportingConsumerId?: (
    ctx: HandlerContext<TAccount>,
    params: Record<string, unknown>
  ) => string | Promise<string>;
  /**
   * Server-level prose surfaced on MCP `initialize`. Two forms:
   *
   * 1. **Static string** (the historical form) — captured at construction,
   *    same value for every session.
   * 2. **Function** `(ctx: SessionContext) => string | undefined` — re-evaluated
   *    each time `createAdcpServer` is called. Under the canonical
   *    `serve({ reuseAgent: false })` flow (the default) the factory
   *    runs per HTTP request, which under streamable-HTTP MCP is per
   *    session — so the closure can surface tenant-shaped prose (per-buyer
   *    brand manifests, storefront copy, "premium vs standard" partner
   *    guidance).
   *
   * **Eval moment.** Strictly: once per `createAdcpServer` invocation.
   * `serve({ reuseAgent: false })` makes that "per HTTP request, which is
   * per session for streamable-HTTP MCP." Custom transports / hand-rolled
   * dispatch must invoke `createAdcpServer` per session themselves to
   * preserve the per-session semantic. `reuseAgent: true` would fire the
   * function once for the lifetime of the shared agent — which defeats
   * the purpose, so `serve()` refuses that combination at the first
   * request.
   *
   * **`SessionContext` is reserved.** `authInfo` and `agent` are typed for
   * forward compatibility but currently always `undefined` — the framework
   * does not yet plumb auth/registry state into the factory. **Use closures
   * captured in your factory's HTTP-scoped state for tenant identity today;
   * `ctx.agent`/`ctx.authInfo` reads silently return `undefined` and ship
   * empty prose to prod.** The function body will pick up populated fields
   * when the framework wires them through.
   *
   * @example Per-tenant prose via factory closure (recommended pattern):
   * ```ts
   * serve(({ taskStore, host }) => createAdcpServer({
   *   // host is HTTP-scoped — captured in the closure, NOT from ctx.
   *   instructions: () => brandManifests.get(host)?.intro ?? defaultProse,
   *   // ... rest of config
   * }));
   * ```
   *
   * **Async functions are supported.** The framework awaits the returned
   * Promise during MCP `initialize` — the session does not proceed until
   * the promise settles. A slow fetch adds session-establishment latency,
   * not per-tool latency; add a timeout inside your function if needed
   * (e.g. `Promise.race([fetchProse(), timeout(2000)])`). A rejected
   * promise is governed by `onInstructionsError`: `'skip'` (default) logs
   * and sends no instructions; `'fail'` causes the `initialize` handshake
   * to fail, dropping the session.
   *
   * @see SessionContext
   * @see onInstructionsError
   */
  instructions?: string | ((ctx: SessionContext) => MaybePromise<string | undefined>);
  /**
   * Behavior when a function-form `instructions` callback throws. Defaults
   * to `'skip'` — best-effort prose (brand manifests, marketing copy)
   * should not kill the buyer's session on a registry fetch failure.
   * Set `'fail'` for adopters whose instructions carry load-bearing
   * policy. See {@link OnInstructionsError}.
   */
  onInstructionsError?: OnInstructionsError;
  taskStore?: TaskStore;
  taskMessageQueue?: TaskMessageQueue;
  /**
   * Webhook-emission config. When set, `ctx.emitWebhook` is populated on
   * every handler's context — handlers post signed, retried,
   * idempotency-stable webhooks without hand-rolling the pipeline. Omit
   * if your server never emits webhooks.
   *
   * Provide exactly one of `signerKey` (in-process JWK) or `signerProvider`
   * (KMS-backed async signing). The signing key or provider key SHOULD have
   * `adcp_use: "request-signing"`; the deprecated `"webhook-signing"` value is
   * accepted for compatibility. Publishers publishing
   * their JWKS at the `jwks_uri` on brand.json's `agents[]` entry reuse the
   * same key across every buyer they deliver to.
   */
  webhooks?: WebhooksConfig;
  /**
   * Optional callback that can mutate MCP tool responses before they are
   * returned. Runs for framework tools, custom tools, and generated discovery
   * responses registered by `createAdcpServer`.
   */
  responseEnhancer?: (
    response: McpToolResponse,
    context: { readonly toolName: string; readonly servedAdcpVersion: string }
  ) => void;
  /**
   * Mirror final MCP `structuredContent` into a marked compact-JSON text block
   * for hosts that do not expose the structured channel to the model.
   *
   * Defaults to `always`, matching MCP's backwards-compatibility guidance.
   * `never` is a deployment-owned opt-out. `auto` currently behaves like
   * `always` until MCP defines a client capability for structured-result
   * consumption. A predicate receives one extensible bag with the negotiated
   * client facts and transport; missing client facts are legitimate and the
   * named/default modes fail safe to mirroring. A2A named/default modes do not
   * mirror because its Task artifact already carries the typed DataPart.
   * The default legacy `serve()` route is stateless across HTTP requests, so
   * it cannot safely correlate `initialize` client facts with a later
   * `tools/call`; predicates therefore take the unknown-client fail-safe path
   * there. Modern MCP requests and stateful transports expose client facts.
   *
   * Decoration happens after response finalization and idempotency caching, so
   * a replay can be shaped independently for each client session.
   */
  structuredContentTextFallback?: StructuredContentTextFallback;
  /**
   * Auto-wire the RFC 9421 request-signature verifier onto the HTTP transport.
   * When set together with `capabilities.specialisms` containing
   * `signed-requests`, `serve()` mounts the verifier as `preTransport` so
   * every inbound MCP request is verified before JSON-RPC dispatch. Setting
   * one without the other throws at construction time — the spec requires
   * the specialism claim and a working verifier to stay in lock-step.
   *
   * Omit entirely when the seller doesn't verify inbound signatures. Servers
   * that wire the verifier manually via `serve({ preTransport })` are
   * unaffected — auto-wiring only kicks in through this field.
   */
  signedRequests?: SignedRequestsConfig;

  /**
   * Schema-driven validation of requests and responses against the bundled
   * AdCP JSON schemas. When enabled, the dispatcher rejects bad requests
   * with `INVALID_REQUEST` before the handler runs and catches drift in
   * handler-returned responses (`VALIDATION_ERROR`) before they leave the
   * server.
   *
   * Defaults:
   *   - When `NODE_ENV === 'production'` → both sides `'off'` (zero overhead
   *     in prod; trust the handler after its test suite has exercised it).
   *   - Otherwise (dev, test, CI) → both sides `'strict'`.
   *     Strict on responses turns handler-returned drift into a
   *     `VALIDATION_ERROR` with the offending field path — surfaces the
   *     "handler returned a sparse object that fails the wire schema" class
   *     of bug at development time instead of letting it ship and surface
   *     downstream as a cryptic `SERVICE_UNAVAILABLE` or `oneOf`
   *     discriminator failure. Strict on requests rejects a payload that
   *     doesn't match the bundled AdCP schema with `INVALID_REQUEST` before
   *     the handler runs. Set `requests: 'warn'` to log those payloads and
   *     still dispatch, so upstream schema tightenings show up as
   *     diagnostics without breaking clients that haven't caught up.
   *   - `sync_reporting_status` always validates its envelope strictly,
   *     whatever `requests` says.
   *
   * Pass an explicit `validation: { requests: 'off', responses: 'off' }` to
   * override the dev-mode default. Set `responses: 'warn'` to keep the
   * logger diagnostic without failing the request — useful while
   * migrating a handler set from sparse fixtures to spec-compliant
   * responses. (The logger warning fires in both `'warn'` and `'strict'`
   * modes; `'strict'` additionally promotes the failure to a
   * `VALIDATION_ERROR` envelope.)
   *
   * Per-side modes:
   *   - `requests: 'strict'` — reject malformed requests with INVALID_REQUEST,
   *     the spec's code for a schema violation (`VALIDATION_ERROR` is for
   *     failures beyond the schema).
   *     `'warn'` — log a warning, allow the handler to run.
   *     `'off'` — skip.
   *   - `responses: 'strict'` — handler-returned drift throws (dev/test canary).
   *     `'warn'` — log a warning, return the response unchanged.
   *     `'off'` — skip.
   *
   * Cost: one AJV compile per tool on cold start, one validator invocation
   * per call. The dev-mode default trades that for field-level diagnostics
   * when handlers drift from the wire contract.
   */
  validation?: {
    requests?: import('../validation/client-hooks').ValidationMode;
    responses?: import('../validation/client-hooks').ValidationMode;
  };

  /**
   * Reject buyer requests that smuggle credential-shaped keys through
   * the args bag. Closes the bug class observed in storefront fan-out
   * paths where keys like `<platform>_access_token` (top-level, in
   * `context`, or in `ext`) flow through to upstream calls under the
   * storefront's TLS / IP reputation — confused-deputy by default.
   *
   * Modes:
   *   - `'lax'` (default) — no scan; preserves existing behavior.
   *   - `'authInfo-only'` — scan args for credential-shaped keys at any
   *     depth and reject with `INVALID_REQUEST`. Credentials must arrive
   *     on `authInfo` (resolved by the framework's authenticator) and
   *     never on the args bag.
   *
   * Pass the object form for pattern customization or per-tool overrides:
   *
   * ```ts
   * credentialPolicy: {
   *   policy: 'authInfo-only',
   *   patterns: { extend: [/^bearer$/i, /credentials/i] },
   *   tools: { activate_signal: 'lax' },  // legitimate buyer-creds tool
   * }
   * ```
   *
   * Default patterns: `_access_token$`, `_secret$`, `_password$`,
   * `accessToken`, `refreshToken`. The next platform-specific vector
   * lives in adopter config, not in the SDK.
   *
   * @see {@link CredentialPolicy}
   * @see docs/guides/CTX-METADATA-SAFETY.md
   */
  credentialPolicy?: CredentialPolicy;

  /**
   * Register tools outside {@link AdcpToolMap}. Keys are the public tool
   * names; values follow {@link AdcpCustomToolConfig}.
   *
   * Gives sellers a declarative extension point without reaching for the
   * `getSdkServer()` escape hatch. Typical callers:
   *
   *   - AdCP surfaces whose JSON Schemas haven't landed yet.
   *   - Governance specialism helpers (`*_collection_list` family).
   *   - Test-harness tools (`comply_test_controller` — prefer
   *     {@link registerTestController} which wraps this).
   *   - Seller-specific extensions outside the AdCP spec.
   *
   * **Custom tools bypass the framework's spec-tool pipeline.** No
   * idempotency middleware, no governance pre-check, no account
   * resolution, no response wrapping. The handler receives args parsed by
   * its `inputSchema`; a call that fails it gets an `INVALID_REQUEST` that
   * echoes `context`. The handler must return a `CallToolResult`. Call framework helpers
   * (`checkGovernance`, `adcpError`, `capabilitiesResponse`, …) from
   * inside the handler if you need those behaviors.
   *
   * Name collisions with registered AdcpToolMap tools (from `mediaBuy`,
   * `signals`, `creative`, `governance`, `accounts`, `eventTracking`,
   * `sponsoredIntelligence`) or with `get_adcp_capabilities` throw at
   * construction time — the spec handler wins by convention.
   */
  customTools?: Record<string, AdcpCustomToolConfig<any, any>>;

  /**
   * Portable HTML MCP Apps served through standard MCP resources.
   *
   * Each definition is registered on both the legacy MCP server and every
   * modern per-request server reconstruction. A custom tool links to a
   * resource with `_meta.ui.resourceUri`; a startup warning identifies any
   * link whose URI is absent here. Hosts without MCP Apps support can ignore
   * the metadata and consume the tool's normal text result.
   */
  resources?: readonly AdcpMcpResourceDefinition[];

  /**
   * Opt-in bridge between the `comply_test_controller` seed store and the
   * spec-tool pipeline. When `getSeededProducts` is provided, seeded
   * products flow into `get_products` responses on sandbox requests — the
   * Group A compliance storyboards rely on this end-to-end flow.
   * Production traffic (no sandbox marker, or a resolved non-sandbox
   * account) bypasses the bridge entirely; omit the field in production
   * configs to be explicit about it.
   *
   * ## Do you need the bridge?
   *
   * The bridge is one of two mechanisms for closing the seed→read loop in
   * compliance testing. Pick by where your read handlers fetch from — not
   * by seller class:
   *
   *   - **Handler reads from a store you control** (most SSPs, most
   *     creative agents). `comply_test_controller.seed_product` writes to
   *     your DB; your handler reads from your DB; the seed→read loop
   *     closes naturally. **Don't wire the bridge** — test mode alone
   *     covers you.
   *   - **Handler reads from a system you don't control** (DSPs proxying
   *     to Meta/Snap/TikTok, retail-media networks reading retailer
   *     catalog APIs, signals agents brokering third-party data
   *     marketplaces). `comply_test_controller.seed_product` is a dead
   *     write for you because the handler will never see it. **Wire the
   *     bridge.** The real handler still runs first (so a broken upstream
   *     call still fails the conformance gate — adapter exercise is
   *     preserved), and the SDK merges seeded fixtures into the response
   *     after.
   *
   * Either path earns wire-conformance credit when storyboards pass; it
   * is *not* a separate certification category. Live-integration credit
   * requires marker-free passes against a real test surface (sandbox
   * credentials, real catalog data, real adapter traffic) — independent
   * of whether the bridge is wired. See `docs/guides/VALIDATE-YOUR-AGENT.md`
   * § "Platform-proxy sellers" for the wiring mechanics, and
   * [`adcp-client#1782`](https://github.com/adcontextprotocol/adcp-client/issues/1782)
   * plus the upstream taxonomy proposal at
   * [`adcontextprotocol/adcp#4593`](https://github.com/adcontextprotocol/adcp/issues/4593)
   * for the certification model under review.
   *
   * ## Security — trust boundary
   *
   * The bridge is gated by `isSandboxRequest(params) &&
   * isSandboxOrMockAccount(ctx.account)`. The resolved account is the
   * authority boundary; the first predicate is caller-supplied
   * (`account.sandbox` or `context.sandbox` on the request body) and is NOT
   * a trust boundary on its own. Requests without a resolved account fail
   * closed and never receive seeded fixtures.
   *
   * Production deployments that register `testController` MUST:
   *   1. Configure `resolveAccount` for account-bearing tools and
   *      `resolveAccountFromAuth` for account-less tools so the framework
   *      can prove the resolved account is `mode: 'sandbox' | 'mock'` (or
   *      carries the legacy `sandbox: true` flag), or
   *   2. Omit `testController` entirely outside test / staging environments.
   *
   * The `createAdcpServerFromPlatform` flow already enforces this via the
   * sandbox-authority gate (see Phase 2 of #1435 — resolved-account `mode`
   * is the trust boundary, not buyer-supplied `account.sandbox`). The direct
   * `createAdcpServer` flow enforces the same resolved-account predicate;
   * adopters wiring the bridge here are responsible for providing both
   * resolver paths. See the top-of-file JSDoc on
   * `TestControllerBridge` for the full adopter-responsibility note (#1779).
   *
   * See `src/lib/server/test-controller-bridge.ts` for the sandbox-marker
   * predicate and the merge contract.
   *
   * @example
   * ```ts
   * import { createAdcpServer, bridgeFromTestControllerStore } from '@adcp/sdk/server/legacy/v5';
   *
   * const seedStore = new Map<string, unknown>();
   * const server = createAdcpServer({
   *   resolveAccount: (ref, ctx) => accounts.resolve(ref, ctx),
   *   resolveAccountFromAuth: ctx => accounts.resolve(undefined, ctx),
   *   mediaBuy: { getProducts: handleGetProducts },
   *   testController: bridgeFromTestControllerStore(seedStore, {
   *     delivery_type: 'guaranteed',
   *     channels: ['display'],
   *   }),
   * });
   * ```
   */
  testController?: TestControllerBridge<TAccount>;
}

// ---------------------------------------------------------------------------
// Tool metadata registry
// ---------------------------------------------------------------------------

interface ToolAnnotation {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

interface ToolMeta {
  wrap: ((data: any, summary?: string) => McpToolResponse) | null;
  annotations?: ToolAnnotation;
}

/**
 * Deep-merge the per-domain blocks from `overrides` onto `target`. Nested
 * objects merge recursively; arrays and primitives replace. `null` at the
 * top-level field explicitly drops the block; `undefined` is a no-op.
 */
/**
 * Read capability overrides written in the AdCP 4.0 listing vocabulary
 * (`listing_versioning`, `listing_webhooks`, `'listed'` modes,
 * `listing.bulk_change`) as the server's own release (3.3). Responses are
 * then emitted in each buyer's release. Setting both names of one field is
 * refused, since the server could not say which one the seller meant.
 */
function normalizeListingCapabilityConfig(
  capabilities: AdcpCapabilitiesConfig | undefined
): AdcpCapabilitiesConfig | undefined {
  const overrides = capabilities?.overrides as Record<string, unknown> | undefined;
  if (!capabilities || !overrides) return capabilities;
  for (const field of LISTING_RENAMES_4_0.fields) {
    if (overrides[field.legacy] !== undefined && overrides[field.listed] !== undefined) {
      throw new ConfigurationError(
        `createAdcpServer: capabilities.overrides sets both ${field.legacy} and ${field.listed}, ` +
          `which name the same AdCP field in 3.x and 4.0. Set one.`
      );
    }
  }
  const normalized = renameListingVocabulary(capabilities.overrides, 'legacy');
  return normalized === capabilities.overrides ? capabilities : { ...capabilities, overrides: normalized };
}

function applyCapabilityOverrides(target: GetAdCPCapabilitiesResponse, overrides: AdcpCapabilitiesOverrides): void {
  const targetAny = target as unknown as Record<string, unknown>;
  const allowedKeys = new Set([
    'media_buy',
    'creative',
    'signals',
    'governance',
    'brand',
    'sponsored_intelligence',
    'measurement',
    'experimental_features',
    'account',
    'compliance_testing',
    'webhook_signing',
    'identity',
    'wholesale_feed_versioning',
    'wholesale_feed_webhooks',
    'request_signing',
  ]);
  for (const [key, value] of Object.entries(overrides)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `createAdcpServer: capabilities.overrides.${key} is not allowed. ` +
          'Framework-owned capability fields must be configured through their dedicated options.'
      );
    }
    if (value === undefined) continue;
    if (value === null) {
      delete targetAny[key];
      continue;
    }
    targetAny[key] = deepMergePlainObjects(targetAny[key], value);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  if (Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function hasInvalidGetProductsFinalizeIntent(toolName: string, params: Record<string, unknown>): boolean {
  if (toolName !== 'get_products') return false;
  if (isPlainObject(params.refine)) return params.refine.action === 'finalize';
  if (!Array.isArray(params.refine)) return false;
  const containsFinalize = params.refine.some(entry => isPlainObject(entry) && entry.action === 'finalize');
  if (!containsFinalize) return false;
  if (params.buying_mode !== 'refine') return true;
  // Finalize is exclusive: every entry must finalize a proposal. Multiple
  // proposal entries are valid and carry atomic multi-finalize semantics.
  return params.refine.some(
    entry =>
      !isPlainObject(entry) ||
      entry.action !== 'finalize' ||
      entry.scope !== 'proposal' ||
      typeof entry.proposal_id !== 'string' ||
      entry.proposal_id.length === 0
  );
}

function deepMergePlainObjects(target: unknown, source: unknown): unknown {
  if (source === undefined) return target;
  if (source === null) return null;
  if (!isPlainObject(source)) return source;
  if (!isPlainObject(target)) return { ...(source as Record<string, unknown>) };
  const out: Record<string, unknown> = { ...target };
  for (const [k, v] of Object.entries(source as Record<string, unknown>)) {
    if (v === undefined) continue;
    if (v === null) {
      delete out[k];
      continue;
    }
    out[k] = deepMergePlainObjects(out[k], v);
  }
  return out;
}

/**
 * Stamp `replayed: true` on the response envelope for replay paths only.
 * `protocol-envelope.json` permits the field to be "omitted when the
 * request was executed fresh" — fresh-path responses therefore carry no
 * `replayed` field, and the field's presence implies `true`. Buyers read
 * the field to distinguish cached replays from new executions for billing
 * and audit.
 *
 * Mirrors the marker into both L3 `structuredContent` and the L2
 * `content[0].text` JSON fallback so A2A/REST adapters that consume the
 * text body see the same envelope MCP does — matching the lockstep
 * pattern in `injectContextIntoResponse` / `sanitizeAdcpErrorEnvelope`.
 */
function stampReplayed(response: McpToolResponse): void {
  if (!response.structuredContent || typeof response.structuredContent !== 'object') return;
  const sc = response.structuredContent as Record<string, unknown>;
  const mirrorsStructuredContent = contentTextMirrorsStructuredContent(response, sc);
  sc.replayed = true;
  syncContentJsonText(response, sc, mirrorsStructuredContent);
}

/**
 * Shape of the `_bridge` marker stamped on responses where the
 * `testController` bridge merged seeded fixtures into the handler's reply.
 *
 * The marker is non-normative — every bridge-augmented response schema in
 * AdCP 3.0 allows additional top-level properties (verified across the 13
 * bridge-touching response schemas), and the underscore prefix advertises
 * "internal / out-of-spec" to validators that round-trip unknown fields.
 * Consumers (storyboard runners, compliance leaderboards, audit pipelines)
 * read this marker to distinguish "this pass exercised the adopter's
 * adapter against upstream" from "this pass exercised wire conformance
 * against fixture data merged by the SDK". See `adcp-client#1775` for the
 * cross-repo coordination context.
 *
 * ## Why on the response body, not MCP `_meta`?
 *
 * MCP defines `result._meta` as the canonical place for non-normative
 * server-side annotations, and `_meta` would be the textbook home for this
 * marker on MCP-only deployments. We put it on the response body instead
 * for three reasons:
 *
 *   1. **Cross-transport parity.** A2A has no `_meta` equivalent —
 *      `structuredContent` passes through the A2A artifact pipeline
 *      verbatim, but a hypothetical envelope-level marker would have to be
 *      duplicated or lost. One wire location across both transports keeps
 *      the storyboard runner's read logic uniform.
 *   2. **L2-text-body parity.** Buyers consuming the L2 text body (the
 *      JSON-stringified `content[0].text`) see the same envelope MCP does,
 *      because the opportunistic text-body mirror copies the marker into
 *      both.
 *   3. **Precedent.** `replayed: true` already lives on the response body
 *      via the same `stampReplayed` pattern this marker mirrors. Splitting
 *      framework-emitted annotations across `_meta` and the body would
 *      create two conventions for the same job.
 */
export interface BridgeMarker {
  /** Bridge callback that produced the seeded entries (e.g. `getSeededCreatives`). */
  callback: string;
  /** Tool name whose response was augmented (mirrors envelope context). */
  tool: string;
  /** Count of seeded entries the callback returned (post-validation). */
  merged_count: number;
}

/**
 * Stamp a non-normative `_bridge` marker on a response that the
 * `testController` bridge augmented with seeded fixtures.
 *
 * Mirrors {@link stampReplayed} — sets `_bridge` on `structuredContent`
 * AND on the parsed JSON in `content[0].text`, so A2A/REST adapters that
 * consume the text body see the same envelope MCP does.
 *
 * Only call this AFTER a successful merge — for singleton-replace tools
 * (`get_account_financials`, `get_brand_identity`, `si_get_offering`,
 * `get_property_list`, `get_collection_list`, `get_content_standards`)
 * gate on `merged !== sc` so the marker only fires when the seeded fixture
 * actually replaced the handler payload.
 */
function stampBridge(response: McpToolResponse, callback: string, tool: string, mergedCount: number): void {
  if (!response.structuredContent || typeof response.structuredContent !== 'object') return;
  const marker: BridgeMarker = { callback, tool, merged_count: mergedCount };
  const sc = response.structuredContent as Record<string, unknown>;
  const mirrorsStructuredContent = contentTextMirrorsStructuredContent(response, sc);
  sc._bridge = marker;
  syncContentJsonText(response, sc, mirrorsStructuredContent);
}

/**
 * Remove per-request echo fields (`context`) from a formatted MCP response
 * before caching. The buyer's `correlation_id` is scoped to the individual
 * retry attempt and must not be baked into the cached envelope — replays
 * need to echo back the CURRENT retry's context, not the first caller's.
 * Other fields (media_buy_id, status, timestamps) are part of the pinned
 * response and stay put.
 */
function stripEnvelopeEcho(response: McpToolResponse): McpToolResponse {
  const cloned = cloneFormattedResponse(response);
  if (cloned.structuredContent && typeof cloned.structuredContent === 'object') {
    const sc = cloned.structuredContent as Record<string, unknown>;
    const mirrorsStructuredContent = contentTextMirrorsStructuredContent(cloned, sc);
    delete sc.context;
    syncContentJsonText(cloned, sc, mirrorsStructuredContent);
  }
  return cloned;
}

/**
 * Shallow-clone a formatted MCP response so callers can mutate envelope
 * fields (`replayed`, echo-back `context`) without stomping on the cache
 * entry. The backend returns a fresh object (memory clones, pg
 * serializes) but re-wrapping via `wrap()` can still alias pieces of the
 * handler's return value — belt-and-suspenders against mutation leaks.
 */
function cloneFormattedResponse(response: McpToolResponse): McpToolResponse {
  const cloned: McpToolResponse = { ...response };
  if (cloned.structuredContent && typeof cloned.structuredContent === 'object') {
    cloned.structuredContent = { ...(cloned.structuredContent as Record<string, unknown>) };
  }
  if (Array.isArray(cloned.content)) {
    cloned.content = cloned.content.map(item => ({ ...item }));
  }
  return cloned;
}

/**
 * Detect whether a formatted MCP response represents a failure. Failures
 * are NOT cached — a retry should re-execute rather than replay a
 * transient error. Checks all three shapes the framework emits:
 * `isError: true`, `structuredContent.adcp_error`, or envelope
 * `status: 'failed'` (the envelope example in the spec for failed async
 * tasks doesn't always include `adcp_error`).
 */
function isErrorResponse(response: McpToolResponse): boolean {
  if (response.isError === true) return true;
  const sc = response.structuredContent;
  if (sc && typeof sc === 'object') {
    if ('adcp_error' in sc) return true;
    const status = (sc as Record<string, unknown>).status;
    if (status === 'failed' || status === 'canceled' || status === 'rejected') return true;
  }
  return false;
}

const UNCACHEABLE_SYNC_ACCOUNT_ERROR_CODES = new Set([
  'BILLING_NOT_SUPPORTED',
  'BILLING_NOT_PERMITTED_FOR_AGENT',
  'PAYMENT_TERMS_NOT_SUPPORTED',
]);

function hasUncacheableSyncAccountRejection(response: McpToolResponse): boolean {
  const sc = response.structuredContent;
  if (!sc || typeof sc !== 'object') return false;
  const accounts = (sc as Record<string, unknown>).accounts;
  if (!Array.isArray(accounts)) return false;
  return accounts.some(row => {
    if (!row || typeof row !== 'object') return false;
    const record = row as Record<string, unknown>;
    if (record.status !== 'rejected' && record.action !== 'failed') return false;
    const errors = record.errors;
    if (!Array.isArray(errors)) return false;
    return errors.some(error => {
      if (!error || typeof error !== 'object') return false;
      return UNCACHEABLE_SYNC_ACCOUNT_ERROR_CODES.has(String((error as Record<string, unknown>).code));
    });
  });
}

/** An `adcp_error` envelope, without reading `status`. */
function isErrorEnvelope(response: McpToolResponse): boolean {
  if (response.isError === true) return true;
  const sc = response.structuredContent;
  return sc !== null && typeof sc === 'object' && 'adcp_error' in sc;
}

/**
 * `failed` is the handler outcome classified before the response was
 * converted to an older release, where a decision can occupy `status`.
 * The finished response is still checked for an error envelope: `finalize`
 * adds `adcp_error` to a payload-only `errors[]` arm, and a response enhancer
 * can mark an error.
 */
function shouldCacheIdempotencyResponse(response: McpToolResponse, failed = isErrorResponse(response)): boolean {
  // COMMITTED_RESOURCE_PURGED is an error envelope but also a durable
  // committed-outcome tombstone. Releasing its claim would let an exact retry
  // execute a financial mutation that already committed.
  return (
    isAdcpErrorCode(response, 'COMMITTED_RESOURCE_PURGED') ||
    (!failed && !isErrorEnvelope(response) && !hasUncacheableSyncAccountRejection(response))
  );
}

function isAdcpErrorCode(response: McpToolResponse, code: string): boolean {
  const sc = response.structuredContent;
  if (!sc || typeof sc !== 'object') return false;
  const error = (sc as Record<string, unknown>).adcp_error;
  return error !== null && typeof error === 'object' && (error as Record<string, unknown>).code === code;
}

/**
 * Detect a thrown `adcpError(...)` envelope. Handlers that `throw` an
 * envelope (instead of `return`-ing it) would otherwise surface as
 * `[object Object]` inside a SERVICE_UNAVAILABLE wrapper — the dispatcher
 * unwraps and returns the envelope directly when the shape matches.
 */
/**
 * Project a thrown {@link AdcpError} to the wire envelope. Used by the
 * account-resolution and tool-handler catch blocks so adopters can throw
 * typed errors at any depth and have the framework project the structured
 * fields verbatim — without coercion to `SERVICE_UNAVAILABLE`. Mirrors the
 * `isThrownAdcpError` unwrap, but for the in-process class throw rather
 * than the already-projected envelope throw.
 */
/**
 * @internal Exposed for regression tests only — not part of the public API.
 *
 * Serializes a caught `AdcpError` into an MCP envelope by delegating to
 * `adcpError()`. The `buyer_reason` spread here is load-bearing: a refactor
 * that drops it silently loses the field on every sync-throw code path
 * (`test/error-extraction.test.js` pins this).
 */
export function __unstable__projectThrownAdcpError(err: AdcpError): McpToolResponse {
  return projectThrownAdcpError(err);
}

function projectThrownAdcpError(err: AdcpError): McpToolResponse {
  return adcpError(err.code, {
    recovery: err.recovery,
    message: err.message,
    ...(err.field !== undefined && { field: err.field }),
    ...(err.suggestion !== undefined && { suggestion: err.suggestion }),
    ...(err.retry_after !== undefined && { retry_after: err.retry_after }),
    ...(err.details !== undefined && { details: err.details }),
    ...(err.buyer_reason !== undefined && { buyer_reason: err.buyer_reason }),
  });
}

function isThrownAdcpError(value: unknown): value is McpToolResponse {
  if (!value || typeof value !== 'object') return false;
  const sc = (value as { structuredContent?: unknown }).structuredContent;
  if (!sc || typeof sc !== 'object') return false;
  const env = (sc as { adcp_error?: unknown }).adcp_error;
  if (!env || typeof env !== 'object') return false;
  // `adcpError()` guarantees both `code` and `message` as strings — assert
  // both so a malformed envelope throw doesn't produce a half-formed
  // response. Also rules out MCP SDK `McpError` (numeric `code`) and any
  // other thrown object with a coincidentally-shaped sub-tree.
  if (typeof (env as { code?: unknown }).code !== 'string') return false;
  if (typeof (env as { message?: unknown }).message !== 'string') return false;
  return Array.isArray((value as { content?: unknown }).content) && (value as { isError?: unknown }).isError === true;
}

function thrownAdcpErrorRecovery(response: McpToolResponse): ErrorRecovery {
  const error = (response.structuredContent as { adcp_error: { code: string; recovery?: unknown } }).adcp_error;
  if (isStandardErrorCode(error.code)) {
    return STANDARD_ERROR_CODES[error.code].recovery;
  }
  if (error.recovery === 'transient' || error.recovery === 'correctable' || error.recovery === 'terminal') {
    return error.recovery;
  }
  return DEFAULT_UNKNOWN_ERROR_RECOVERY;
}

/**
 * Resolve the framework-owned cache namespace for a concrete mutation.
 *
 * Existing tools retain their SDK 13 scope so an in-flight mutation cannot
 * miss its replay record during a rolling upgrade. The new get_products
 * finalize path adds trusted session/account identity; other tool/session
 * special cases preserve their established scopes.
 */
function resolveExtraScope(
  toolName: string,
  params: Record<string, unknown>,
  account?: unknown,
  sessionKey?: string,
  proposalScope?: Readonly<ProposalRefinementScope>,
  callerMutationScope?: Readonly<CallerMutationScope>,
  callerPrincipal?: string
): string | undefined {
  const accountLike = account as
    | { id?: unknown; account_id?: unknown; tenant_id?: unknown; tenantId?: unknown }
    | undefined;
  const accountId =
    typeof accountLike?.id === 'string'
      ? accountLike.id
      : typeof accountLike?.account_id === 'string'
        ? accountLike.account_id
        : undefined;
  const tenantId =
    typeof accountLike?.tenant_id === 'string'
      ? accountLike.tenant_id
      : typeof accountLike?.tenantId === 'string'
        ? accountLike.tenantId
        : undefined;
  if (CALLER_SCOPED_MUTATION_TOOLS.has(toolName) && callerMutationScope) {
    return JSON.stringify([
      callerMutationScope.tenant_id,
      callerMutationScope.principal_id,
      callerMutationScope.account_id ?? null,
    ]);
  }
  // Reporting status and receipt writes deposit evidence for the calling consumer, and a
  // registry resolves several callers onto one account. Sharing an account-only
  // namespace let the second caller's identical request replay the first's
  // cached response before its own consumer was resolved, so its receipt was
  // never written. This tool keeps a scope resolver of its own — the caller is
  // already authenticated here — so it is namespaced directly rather than
  // joining CALLER_SCOPED_MUTATION_TOOLS, whose resolution path is specific to
  // the two tools that declare one.
  if (toolName === 'sync_reporting_status' || toolName === 'sync_reporting_receipts') {
    // Dispatch refuses the call before this point when no canonical principal
    // is derivable, so the namespace can never collapse to a shared null.
    if (callerPrincipal === undefined) return undefined;
    return JSON.stringify([tenantId ?? null, accountId ?? null, callerPrincipal]);
  }
  if (toolName === 'si_send_message') {
    const sessionId = params.session_id;
    return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : undefined;
  }
  if (toolName === 'refine_proposals' && proposalScope) {
    // The proposal namespace is framework-owned trusted context. Keep the
    // complete tuple in the replay scope so one authenticated principal
    // cannot replay a response across tenant or account boundaries.
    return JSON.stringify([proposalScope.tenant_id, proposalScope.principal_id, proposalScope.account_id ?? null]);
  }
  if (toolName === 'get_products') {
    return JSON.stringify([sessionKey ?? null, tenantId ?? null, accountId ?? null]);
  }
  return undefined;
}

function buildIdempotencyPayload(
  toolName: string,
  params: Record<string, unknown>,
  account?: unknown,
  sessionKey?: string
): readonly unknown[] {
  const accountLike = account as
    | { id?: unknown; account_id?: unknown; tenant_id?: unknown; tenantId?: unknown }
    | undefined;
  const accountId =
    typeof accountLike?.id === 'string'
      ? accountLike.id
      : typeof accountLike?.account_id === 'string'
        ? accountLike.account_id
        : undefined;
  const tenantId =
    typeof accountLike?.tenant_id === 'string'
      ? accountLike.tenant_id
      : typeof accountLike?.tenantId === 'string'
        ? accountLike.tenantId
        : undefined;
  // Keep framework identity in the canonical payload hash rather than
  // changing the established cache key. The tuple root is deliberately
  // impossible for an SDK 13 entry: legacy dispatch always hashed the
  // object-shaped tool arguments directly. Unknown request fields therefore
  // cannot forge these trusted discriminators. A legacy entry yields
  // IDEMPOTENCY_CONFLICT after upgrade instead of a cache miss and duplicate
  // execution; new entries cannot replay across tools or tenants.
  return [
    '@adcp/sdk-idempotency/v2',
    toolName,
    [sessionKey ?? null, tenantId ?? null, accountId ?? null],
    hashPayload(params),
  ] as const;
}

function genericResponse(toolName: string, data: object, summary?: string): McpToolResponse {
  const structuredContent = { ...toStructuredContent(data) };
  return {
    content: [{ type: 'text', text: summary ?? `${toolName} completed` }],
    structuredContent,
  };
}

const ADCP_TASK_TYPES = new Set<TaskType>(TaskTypeValues);

function readRegistryTaskType(task: TaskRecord): TaskType | undefined {
  return ADCP_TASK_TYPES.has(task.tool as TaskType) ? (task.tool as TaskType) : undefined;
}

function toProtocolTaskStatus(task: TaskRecord): GetTaskStatusResponse | undefined {
  const taskType = readRegistryTaskType(task);
  if (taskType === undefined) return undefined;
  const protocol = protocolForTool(taskType) as WireAdcpProtocol;
  let progress: GetTaskStatusResponse['progress'];
  if (task.progress !== undefined) {
    try {
      progress = sanitizeTaskProgressForStorage(task.progress);
    } catch {
      // Custom and legacy registries may return records written before
      // progress validation existed. Omit unsafe data at the wire boundary.
    }
  }
  return {
    task_id: task.taskId,
    task_type: taskType,
    protocol,
    status: task.status as TaskStatus,
    created_at: task.createdAt,
    updated_at: task.updatedAt,
    ...(task.status === 'completed' ||
    task.status === 'failed' ||
    task.status === 'rejected' ||
    task.status === 'canceled'
      ? { completed_at: task.updatedAt }
      : {}),
    ...(task.hasWebhook !== undefined ? { has_webhook: task.hasWebhook === true } : {}),
    ...(task.ext !== undefined ? { ext: task.ext } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(task.status === 'rejected' && task.statusMessage !== undefined ? { message: task.statusMessage } : {}),
    ...(task.error !== undefined
      ? { error: sanitizeStructuredAdcpError(task.error) as GetTaskStatusResponse['error'] }
      : task.statusMessage !== undefined && task.status !== 'rejected'
        ? {
            error: {
              code: task.status === 'failed' ? 'TASK_FAILED' : 'TASK_STATUS_MESSAGE',
              message: task.statusMessage,
            },
          }
        : {}),
  };
}

function toProtocolTaskListItem(task: TaskRecord): ListTasksResponse['tasks'][number] | undefined {
  const taskType = readRegistryTaskType(task);
  if (taskType === undefined) return undefined;
  const protocol = protocolForTool(taskType) as WireAdcpProtocol;
  return {
    task_id: task.taskId,
    task_type: taskType,
    domain: protocol === 'signals' || protocol === 'creative' ? protocol : 'media-buy',
    status: task.status as TaskStatus,
    created_at: task.createdAt,
    updated_at: task.updatedAt,
    ...(task.status === 'completed' ||
    task.status === 'failed' ||
    task.status === 'rejected' ||
    task.status === 'canceled'
      ? { completed_at: task.updatedAt }
      : {}),
    ...(task.hasWebhook !== undefined ? { has_webhook: task.hasWebhook === true } : {}),
    // The list item schema is open (passthrough); `ext` is the spec's vendor slot.
    ...(task.ext !== undefined ? ({ ext: task.ext } as Record<string, unknown>) : {}),
  };
}

function appendSearchableTaskValue(values: string[], value: unknown): void {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    values.push(String(value));
  }
}

function appendSearchableResultIdentifiers(values: string[], value: unknown, depth = 0): void {
  if (depth > 3 || value == null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) appendSearchableResultIdentifiers(values, item, depth + 1);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (/(^|_)(id|ids|ref|refs)$/.test(key)) {
      if (Array.isArray(child)) {
        for (const item of child) appendSearchableTaskValue(values, item);
      } else {
        appendSearchableTaskValue(values, child);
      }
    }
    if (child != null && typeof child === 'object') {
      appendSearchableResultIdentifiers(values, child, depth + 1);
    }
  }
}

function taskSearchHaystack(task: TaskRecord, item: ListTasksResponse['tasks'][number]): string {
  const values = [item.task_id, item.task_type, item.status, item.domain, task.accountId];
  appendSearchableResultIdentifiers(values, task.result);
  appendSearchableResultIdentifiers(values, task.progress);
  return values.join('\n');
}

function taskMatchesFilters(task: TaskRecord, filters: ListTasksRequest['filters']): boolean {
  if (!isPlainObject(filters)) return true;
  const item = toProtocolTaskListItem(task);
  if (item === undefined) return false;
  const protocol = protocolForTool(item.task_type) as WireAdcpProtocol;
  if (typeof filters.protocol === 'string' && protocol !== filters.protocol) return false;
  if (Array.isArray(filters.protocols) && !filters.protocols.includes(protocol)) return false;
  if (typeof filters.status === 'string' && item.status !== filters.status) return false;
  if (Array.isArray(filters.statuses) && !filters.statuses.includes(item.status)) return false;
  if (typeof filters.task_type === 'string' && item.task_type !== filters.task_type) return false;
  if (Array.isArray(filters.task_types) && !filters.task_types.includes(item.task_type)) return false;
  if (Array.isArray(filters.task_ids) && !filters.task_ids.includes(item.task_id)) return false;
  if (!taskTimestampMatches(item.created_at, filters.created_after, 'after')) return false;
  if (!taskTimestampMatches(item.created_at, filters.created_before, 'before')) return false;
  if (!taskTimestampMatches(item.updated_at, filters.updated_after, 'after')) return false;
  if (!taskTimestampMatches(item.updated_at, filters.updated_before, 'before')) return false;
  if (typeof filters.has_webhook === 'boolean' && (task.hasWebhook === true) !== filters.has_webhook) return false;
  if (typeof filters.context_contains === 'string' && filters.context_contains.length > 0) {
    if (!taskSearchHaystack(task, item).includes(filters.context_contains)) return false;
  }
  return true;
}

function taskTimestampMatches(value: string, boundary: unknown, direction: 'after' | 'before'): boolean {
  if (typeof boundary !== 'string') return true;
  const valueMs = Date.parse(value);
  const boundaryMs = Date.parse(boundary);
  if (!Number.isFinite(valueMs) || !Number.isFinite(boundaryMs)) return false;
  return direction === 'after' ? valueMs > boundaryMs : valueMs < boundaryMs;
}

function taskBelongsToCaller(task: TaskRecord, accountId: string, ownerScope: string | undefined): boolean {
  if (task.accountId !== accountId) return false;
  if (ownerScope === undefined) return false;
  if (task.ownerScope === undefined) return ownerScope === `account:${accountId}`;
  return task.ownerScope === ownerScope;
}

function authenticatedPrincipalForContext(
  authInfo: ResolvedAuthInfo | undefined,
  agent: BuyerAgent | undefined
): string | undefined {
  if (agent?.agent_url) return `agent:${agent.agent_url}`;
  const credential = authInfo?.credential;
  if (credential?.kind === 'http_sig') return `http_sig:${credential.agent_url}`;
  if (credential?.kind === 'oauth') return `oauth:${credential.client_id}`;
  if (credential?.kind === 'api_key') return `api_key:${credential.key_id}`;
  if (typeof authInfo?.clientId === 'string' && authInfo.clientId.length > 0) return `client:${authInfo.clientId}`;
  return undefined;
}

/**
 * Canonical identity of the consumer depositing a reporting receipt.
 *
 * The presented credential comes first, unlike
 * {@link authenticatedPrincipalForContext}. Several consumers can arrive
 * through one registered buyer agent — a registry resolves them all to the same
 * `agent_url` — so preferring the agent put distinct credentials in a single
 * replay namespace, and the second consumer was served the first's cached
 * response without ever recording its own receipt. The agent remains the last
 * resort for a signed caller the registry resolved without a credential kind.
 */
function reportingConsumerPrincipalForContext(
  authInfo: ResolvedAuthInfo | undefined,
  agent: BuyerAgent | undefined
): string | undefined {
  const credential = authInfo?.credential;
  if (credential?.kind === 'http_sig') return `http_sig:${credential.agent_url}`;
  if (credential?.kind === 'oauth') return `oauth:${credential.client_id}`;
  if (credential?.kind === 'api_key') return `api_key:${credential.key_id}`;
  if (typeof authInfo?.clientId === 'string' && authInfo.clientId.length > 0) return `client:${authInfo.clientId}`;
  if (agent?.agent_url) return `agent:${agent.agent_url}`;
  return undefined;
}

function taskOwnerScopeForContext(
  authInfo: ResolvedAuthInfo | undefined,
  sessionKey: string | undefined,
  agent: BuyerAgent | undefined,
  accountId: string
): string {
  if (sessionKey !== undefined) return `session:${sessionKey}`;
  if (agent?.agent_url) return `agent:${agent.agent_url}`;
  const credential = authInfo?.credential;
  if (credential?.kind === 'http_sig') return `http_sig:${credential.agent_url}`;
  if (credential?.kind === 'oauth') return `oauth:${credential.client_id}`;
  if (credential?.kind === 'api_key') return `api_key:${credential.key_id}`;
  if (typeof authInfo?.clientId === 'string' && authInfo.clientId.length > 0) return `client:${authInfo.clientId}`;
  return `account:${accountId}`;
}

/**
 * Build the webhook delivery-store tenant namespace exclusively from trusted,
 * resolved server context. Webhook payload and request-body delivery fields
 * never participate, so one tenant cannot preclaim another tenant's delivery
 * binding in a shared durable store.
 */
function webhookTenantScopeForContext<TAccount>(ctx: HandlerContext<TAccount>): string | undefined {
  if (ctx.callerMutationScope) {
    return JSON.stringify([
      'caller',
      ctx.callerMutationScope.tenant_id,
      ctx.callerMutationScope.principal_id,
      ctx.callerMutationScope.account_id ?? null,
    ]);
  }
  const accountLike = ctx.account as
    | { id?: unknown; account_id?: unknown; tenant_id?: unknown; tenantId?: unknown }
    | undefined;
  const accountId =
    typeof accountLike?.id === 'string'
      ? accountLike.id
      : typeof accountLike?.account_id === 'string'
        ? accountLike.account_id
        : undefined;
  const tenantId =
    typeof accountLike?.tenant_id === 'string'
      ? accountLike.tenant_id
      : typeof accountLike?.tenantId === 'string'
        ? accountLike.tenantId
        : undefined;
  const principal = authenticatedPrincipalForContext(ctx.authInfo, ctx.agent);
  if (ctx.sessionKey !== undefined) {
    return JSON.stringify(['session', ctx.sessionKey, tenantId ?? null, accountId ?? null, principal ?? null]);
  }
  if (tenantId !== undefined || accountId !== undefined) {
    return JSON.stringify(['account', tenantId ?? null, accountId ?? null, principal ?? null]);
  }
  if (principal !== undefined) return JSON.stringify(['principal', principal]);
  return undefined;
}

function compareProtocolTaskItems(
  left: ListTasksResponse['tasks'][number],
  right: ListTasksResponse['tasks'][number],
  sort: ListTasksRequest['sort']
): number {
  const field = isPlainObject(sort) && typeof sort.field === 'string' ? sort.field : 'created_at';
  const direction = isPlainObject(sort) && sort.direction === 'asc' ? 'asc' : 'desc';
  const multiplier = direction === 'asc' ? 1 : -1;
  let result = 0;
  if (field === 'updated_at') result = left.updated_at.localeCompare(right.updated_at);
  else if (field === 'status') result = left.status.localeCompare(right.status);
  else if (field === 'task_type') result = left.task_type.localeCompare(right.task_type);
  else if (field === 'protocol') {
    const leftProtocol = protocolForTool(left.task_type);
    const rightProtocol = protocolForTool(right.task_type);
    result = leftProtocol.localeCompare(rightProtocol);
  } else {
    result = left.created_at.localeCompare(right.created_at);
  }
  return result === 0 ? left.task_id.localeCompare(right.task_id) * multiplier : result * multiplier;
}

/**
 * A position in the list and, for a caller whose release may not carry every
 * draft, how the page before was made: `a` when all statuses were worked out
 * first, `p` when only the page's were. A number alone says nothing about that.
 */
function parseTaskListCursor(cursor: unknown): { offset: number; mode?: string } {
  if (cursor === undefined) return { offset: 0 };
  const [, mode, offset] = (typeof cursor === 'string' && /^([ap]?)(0|[1-9]\d*)$/.exec(cursor)) || [];
  if (offset === undefined) throw new Error('Invalid task list cursor');
  return { offset: Number.parseInt(offset, 10), ...(mode && { mode }) };
}

/** How many task results one `list_tasks` call converts at most to learn how they read at the caller's release. */
const MAX_TASK_RESULTS_READ_PER_LIST = 200;

function taskListPageSize(pagination: unknown): number {
  if (!isPlainObject(pagination) || typeof pagination.max_results !== 'number') return 50;
  return Math.min(Math.max(Math.floor(pagination.max_results), 1), 100);
}

function wrapBuildCreative(data: any, summary?: string): McpToolResponse {
  if ('creative_manifests' in data) {
    return buildCreativeMultiResponse(data, summary);
  }
  return buildCreativeResponse(data, summary);
}

// Shorthand annotation constants
const RO: ToolAnnotation = { readOnlyHint: true };
const MUT: ToolAnnotation = { readOnlyHint: false, destructiveHint: false };
const DEST: ToolAnnotation = { readOnlyHint: false, destructiveHint: true };
const IDEMP: ToolAnnotation = { readOnlyHint: false, idempotentHint: true };

// `PASSTHROUGH_INPUT_SCHEMA` is the registered schema for framework tools by
// default (#909). See the comment at the registerTool call sites for
// rationale — short version: makes our AJV validator authoritative on both
// transports without destroying args on MCP when the SDK's tool dispatcher
// would otherwise coerce `undefined` into the handler for schemaless tools.
// Servers can opt into shallow MCP discovery hints derived from
// `TOOL_INPUT_SHAPES` with config.exposeToolSchemas. Custom tools register it
// too and validate their declared zod schema at the AdCP layer (#3666).
type ToolInputShapeMap = Readonly<Record<string, ZodRawShapeCompat | undefined>>;
let cachedToolInputShapes: ToolInputShapeMap | undefined;
const SHALLOW_HINT_FIELD_SCHEMA = z.unknown().optional();
const SHALLOW_HINT_SCHEMAS = new Map<string, AnySchema>();
const REFINE_PROPOSALS_INPUT_SHAPE = {
  idempotency_key: SHALLOW_HINT_FIELD_SCHEMA,
  refinements: SHALLOW_HINT_FIELD_SCHEMA,
  context_id: SHALLOW_HINT_FIELD_SCHEMA,
  context: SHALLOW_HINT_FIELD_SCHEMA,
  governance_context: SHALLOW_HINT_FIELD_SCHEMA,
  push_notification_config: SHALLOW_HINT_FIELD_SCHEMA,
  adcp_version: SHALLOW_HINT_FIELD_SCHEMA,
  adcp_major_version: SHALLOW_HINT_FIELD_SCHEMA,
  // Experimental, AdCP 3.3 only; the request validator refuses it on 3.2.
  include_collections: SHALLOW_HINT_FIELD_SCHEMA,
  ext: SHALLOW_HINT_FIELD_SCHEMA,
} as unknown as ZodRawShapeCompat;
function getToolInputShapes(): ToolInputShapeMap {
  cachedToolInputShapes ??= TOOL_INPUT_SHAPES as unknown as ToolInputShapeMap;
  return cachedToolInputShapes;
}

/**
 * The `all`-profile `tools/list` input schema of a framework tool, limited to
 * the request fields the listing's release defines (#3598). Input hints come
 * from the SDK's newest release, so without this a listing served at 3.2
 * would advertise 3.3 fields that the 3.2 request schema rejects, and one
 * served at 3.3 would leave out the fields 4.0 removed. Returns
 * `undefined`, leaving the listed schema as it is, when the schema has no
 * properties to project or the release's request fields cannot be resolved
 * (for example a release the SDK does not bundle).
 */
function releaseProjectedInputHints(
  toolName: string,
  inputSchema: unknown,
  release: string
): Record<string, unknown> | undefined {
  if (!isPlainObject(inputSchema) || !isPlainObject(inputSchema.properties)) return undefined;
  const fields = getToolRequestTopLevelFields(toolName, release);
  if (fields === undefined) return undefined;
  // The hints use the SDK's listing names; advertise the listed release's, or
  // the filter below would drop `if_wholesale_feed_version` where the release
  // calls it `if_listing_version`.
  const nameAt = (field: string): string => {
    if (fields.has(field)) return field;
    const rename = LISTING_RENAMES_4_0.fields.find(({ legacy, listed }) => field === legacy || field === listed);
    return rename === undefined ? field : field === rename.legacy ? rename.listed : rename.legacy;
  };
  const listed = Object.keys(inputSchema.properties);
  // The open schema every tool has unless `exposeToolSchemas` is set. Naming
  // one field in it would read as the only field the tool takes.
  if (listed.length === 0) return undefined;
  const newest = getToolRequestTopLevelFields(toolName, ADCP_VERSION);
  const names = new Set(listed.map(nameAt));
  const removedSince = newest ? [...fields].filter(field => !newest.has(field) && !names.has(field)) : [];
  if (removedSince.length === 0 && listed.every(field => fields.has(field))) return undefined;
  const properties = Object.fromEntries([
    ...Object.entries(inputSchema.properties)
      .map(([field, schema]): [string, unknown] => [nameAt(field), schema])
      .filter(([field]) => fields.has(field)),
    // A hint names the field and leaves its form to the request schema.
    ...removedSince.map((field): [string, unknown] => [field, {}]),
  ]);
  const required = Array.isArray(inputSchema.required)
    ? inputSchema.required
        .filter((field): field is string => typeof field === 'string')
        .map(nameAt)
        .filter(field => fields.has(field))
    : undefined;
  return { ...inputSchema, properties, ...(required !== undefined && { required }) };
}

function shallowToolInputHintSchema(toolName: string): AnySchema | undefined {
  const inputShape = toolName === 'refine_proposals' ? REFINE_PROPOSALS_INPUT_SHAPE : getToolInputShapes()[toolName];
  if (inputShape === undefined) return undefined;

  const cached = SHALLOW_HINT_SCHEMAS.get(toolName);
  if (cached !== undefined) return cached;

  const hintShape = Object.fromEntries(Object.keys(inputShape).map(key => [key, SHALLOW_HINT_FIELD_SCHEMA]));
  const schema = z.object(hintShape).passthrough();
  SHALLOW_HINT_SCHEMAS.set(toolName, schema);
  return schema;
}

/** Only notification event enums have this per-account rejection contract. */
function isAccountNotificationEventIssue(issue: ValidationIssue): boolean {
  return (
    issue.keyword === 'enum' && /^\/accounts\/\d+\/notification_configs\/\d+\/event_types\/\d+$/.test(issue.pointer)
  );
}

function rejectedSyncAccountRow(entry: Record<string, unknown>): Record<string, unknown> {
  const identity =
    entry.account !== undefined
      ? { account: entry.account }
      : Object.fromEntries(
          ['brand', 'operator', 'operator_unit', 'currency', 'timezone', 'sandbox']
            .filter(key => entry[key] !== undefined)
            .map(key => [key, entry[key]])
        );
  return {
    ...identity,
    action: 'failed',
    // Provisioning was declined. A failed settings update does not establish
    // the existing account's lifecycle state, so leave that status unknown.
    ...(entry.account === undefined && { status: 'rejected' }),
    errors: [],
  };
}

function accountNotificationFailureRows(
  accounts: Record<string, unknown>[],
  issues: ValidationIssue[],
  deleteMissing: boolean
): Map<number, Record<string, unknown>> {
  const rows = new Map<number, Record<string, unknown>>();
  for (const issue of issues) {
    const [, accountIndex, configIndex, eventIndex] = issue.pointer.match(
      /^\/accounts\/(\d+)\/notification_configs\/(\d+)\/event_types\/(\d+)$/
    )!;
    const index = Number(accountIndex);
    const entry = accounts[index]!;
    let row = rows.get(index);
    if (row === undefined) {
      row = rejectedSyncAccountRow(entry);
      rows.set(index, row);
    }
    // The event type failed the request schema's enum, so it carries the
    // same code as a request-level schema rejection (#3674).
    (row.errors as Record<string, unknown>[]).push({
      code: 'INVALID_REQUEST',
      recovery: 'correctable',
      message: issue.message,
      field: `notification_configs[${configIndex}].event_types[${eventIndex}]`,
    });
  }
  // Filtering a replacement roster would make rejected-but-present accounts
  // look omitted and let a handler deactivate them. Refuse the whole roster
  // explicitly rather than silently disabling the requested deletion policy.
  if (deleteMissing) {
    for (const [index, entry] of accounts.entries()) {
      if (rows.has(index)) continue;
      rows.set(index, {
        ...rejectedSyncAccountRow(entry),
        errors: [
          {
            code: 'VALIDATION_ERROR',
            recovery: 'correctable',
            message:
              'delete_missing cannot be applied while account notification event types are invalid. Correct the rejected entries and retry.',
            field: 'delete_missing',
          },
        ],
      });
    }
  }
  return rows;
}

function restoreSyncAccountErrorIndices(
  row: Record<string, unknown>,
  acceptedIndices: number[]
): Record<string, unknown> {
  if (!isPlainObject(row)) return row;
  const restorePath = (path: string, pointer = false) => {
    const match = pointer ? /^\/accounts\/(\d+)(?=\/|$)/.exec(path) : /^accounts\[(\d+)\](?=\.|\[|$)/.exec(path);
    if (match === null) return path;
    const originalIndex = acceptedIndices[Number(match[1])];
    if (originalIndex === undefined) return path;
    return `${pointer ? `/accounts/${originalIndex}` : `accounts[${originalIndex}]`}${path.slice(match[0].length)}`;
  };
  const restoreIssues = (issues: unknown[]) =>
    issues.map(issue =>
      isPlainObject(issue) && typeof issue.pointer === 'string'
        ? { ...issue, pointer: restorePath(issue.pointer, true) }
        : issue
    );
  const restoreField = (error: unknown) => {
    if (!isPlainObject(error)) return error;
    return {
      ...error,
      ...(typeof error.field === 'string' && { field: restorePath(error.field) }),
      ...(Array.isArray(error.issues) && { issues: restoreIssues(error.issues) }),
      ...(isPlainObject(error.details) &&
        Array.isArray(error.details.issues) && {
          details: { ...error.details, issues: restoreIssues(error.details.issues) },
        }),
    };
  };
  return {
    ...row,
    ...(Array.isArray(row.errors) && { errors: row.errors.map(restoreField) }),
    ...(isPlainObject(row.adcp_error) && { adcp_error: restoreField(row.adcp_error) }),
  };
}

function restoreSyncAccountEnvelopeErrorIndices(response: McpToolResponse, acceptedIndices: number[]): McpToolResponse {
  const body = response.structuredContent;
  if (body === undefined || !(Array.isArray(body.errors) || isPlainObject(body.adcp_error))) return response;
  const restored = cloneFormattedResponse(response);
  const mirrorsStructuredContent = contentTextMirrorsStructuredContent(restored, body);
  restored.structuredContent = restoreSyncAccountErrorIndices(body, acceptedIndices);
  syncContentJsonText(restored, restored.structuredContent, mirrorsStructuredContent);
  return restored;
}

function validateFrameworkPayload(
  toolName: string,
  direction: 'request' | 'response',
  payload: unknown,
  version: Parameters<typeof validateRequest>[2],
  proposalCapabilities?: ProposalRefinementCapabilities,
  identity33 = false
) {
  // `sync_reporting_status` is intentionally a partial-success batch. Validate
  // the official envelope here while leaving each item to the registered
  // handler so one malformed sibling cannot reject all.
  if (toolName === 'sync_reporting_status' && direction === 'request') {
    return validateSyncReportingStatusEnvelope(payload, version);
  }
  if (identity33 && toolName !== 'refine_proposals' && toolName !== 'sync_reporting_status')
    return validateIdentity33Payload(toolName, direction, payload, version);
  if (toolName !== 'refine_proposals') {
    return direction === 'request'
      ? validateRequest(toolName, payload, version)
      : validateResponse(toolName, payload, version);
  }
  if (direction === 'request') {
    try {
      validateRefineProposalsRequest(payload as RefineProposalsRequest, proposalCapabilities);
      return {
        valid: true as const,
        issues: [] as ValidationIssue[],
        schemaId: '/schemas/media-buy/refine-proposals-request.json',
        variant: undefined,
      };
    } catch (error) {
      const refinementError =
        error instanceof ProposalRefinementValidationError
          ? error
          : new ProposalRefinementValidationError(
              error instanceof Error ? error.message : 'invalid refine_proposals request'
            );
      return {
        valid: false as const,
        refinementError,
        issues: [
          {
            pointer: fieldPathToPointer(refinementError.field),
            message: refinementError.message,
            keyword: 'validation',
            schemaPath: '#/local/validation',
            schemaId: '/schemas/media-buy/refine-proposals-request.json',
          },
        ],
        schemaId: '/schemas/media-buy/refine-proposals-request.json',
        variant: undefined,
      };
    }
  }
  const verification = validateRefineProposalsResponseShape(payload, { adcpVersion: version });
  if (verification.ok) {
    return {
      valid: true as const,
      issues: [] as ValidationIssue[],
      schemaId: '/schemas/media-buy/refine-proposals-response.json',
      variant: undefined,
    };
  }
  const issues: ValidationIssue[] = verification.issues.map(issue => ({
    pointer: fieldPathToPointer(issue.path),
    message: issue.message,
    keyword: issue.code,
    schemaPath: `#/local/${issue.code}`,
    schemaId: '/schemas/media-buy/refine-proposals-response.json',
  }));
  return {
    valid: false as const,
    issues,
    schemaId: '/schemas/media-buy/refine-proposals-response.json',
    variant: undefined,
  };
}

/**
 * Code for a request the framework rejects in `validateFrameworkPayload`.
 * The spec reserves `VALIDATION_ERROR` for failures beyond schema validation,
 * so a request-schema failure is `INVALID_REQUEST` (#3674). `refine_proposals`
 * runs the SDK's refinement validator instead of the schema; it mixes shape
 * checks with business rules, so its failures keep the code it assigns.
 */
function frameworkRequestRejectionCode(
  outcome: ReturnType<typeof validateFrameworkPayload>
): 'INVALID_REQUEST' | 'VALIDATION_ERROR' {
  // UNSUPPORTED_FEATURE refinement errors are answered before this point.
  if ('refinementError' in outcome && outcome.refinementError !== undefined) return 'VALIDATION_ERROR';
  return 'INVALID_REQUEST';
}

function fieldPathToPointer(path: string | undefined): string {
  if (!path) return '';
  const segments = path
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean);
  return `/${segments.map(segment => segment.replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}`;
}

const TOOL_META: Record<string, ToolMeta> = {
  // Media Buy
  list_products: { wrap: null, annotations: RO },
  list_collections: { wrap: null, annotations: RO },
  list_proposals: { wrap: null, annotations: RO },
  request_proposals: { wrap: null, annotations: IDEMP },
  refine_proposals: { wrap: null, annotations: IDEMP },
  decline_proposals: { wrap: null, annotations: IDEMP },
  buy_products: { wrap: null, annotations: IDEMP },
  accept_proposal: { wrap: null, annotations: IDEMP },
  control_media_buy: { wrap: null, annotations: IDEMP },
  get_products: { wrap: productsResponse, annotations: RO },
  create_media_buy: { wrap: mediaBuyResponse, annotations: MUT },
  update_media_buy: { wrap: updateMediaBuyResponse, annotations: MUT },
  get_media_buys: { wrap: getMediaBuysResponse, annotations: RO },
  get_media_buy_delivery: { wrap: deliveryResponse, annotations: RO },
  report_media_buy_issue: { wrap: null, annotations: IDEMP },
  get_media_buy_issue: { wrap: null, annotations: RO },
  get_reporting_status: { wrap: null, annotations: RO },
  sync_reporting_status: { wrap: null, annotations: IDEMP },
  sync_reporting_receipts: { wrap: null, annotations: IDEMP },
  provide_performance_feedback: { wrap: performanceFeedbackResponse, annotations: MUT },

  // Protocol
  get_task_status: { wrap: null, annotations: RO },
  list_tasks: { wrap: null, annotations: RO },
  sync_agent_notification_configs: { wrap: null, annotations: IDEMP },
  get_principal: { wrap: null, annotations: RO },
  sync_principal: { wrap: null, annotations: IDEMP },

  // Creative
  list_creative_formats: { wrap: listCreativeFormatsResponse, annotations: RO },
  list_transformers: { wrap: null, annotations: RO },
  build_creative: { wrap: wrapBuildCreative, annotations: MUT },
  preview_creative: { wrap: null, annotations: RO },
  get_creative_delivery: { wrap: creativeDeliveryResponse, annotations: RO },
  list_creatives: { wrap: listCreativesResponse, annotations: RO },
  sync_creatives: { wrap: syncCreativesResponse, annotations: IDEMP },

  // Signals
  get_signals: { wrap: getSignalsResponse, annotations: RO },
  activate_signal: { wrap: activateSignalResponse, annotations: MUT },

  // Accounts
  list_account_changes: { wrap: null, annotations: RO },
  list_accounts: { wrap: listAccountsResponse, annotations: RO },
  sync_accounts: { wrap: syncAccountsResponse, annotations: IDEMP },
  sync_governance: { wrap: syncGovernanceResponse, annotations: IDEMP },
  get_account_financials: { wrap: null, annotations: RO },
  request_account: { wrap: requestAccountResponse, annotations: IDEMP },
  report_usage: { wrap: reportUsageResponse, annotations: MUT },

  // Event Tracking
  sync_event_sources: { wrap: null, annotations: IDEMP },
  log_event: { wrap: null, annotations: MUT },

  // Audiences & Catalogs
  sync_audiences: { wrap: null, annotations: IDEMP },
  sync_catalogs: { wrap: null, annotations: IDEMP },

  // Governance - Property Lists
  create_property_list: { wrap: null, annotations: MUT },
  update_property_list: { wrap: null, annotations: MUT },
  get_property_list: { wrap: null, annotations: RO },
  list_property_lists: { wrap: null, annotations: RO },
  delete_property_list: { wrap: null, annotations: DEST },

  // Governance - Collection Lists
  create_collection_list: { wrap: null, annotations: MUT },
  update_collection_list: { wrap: null, annotations: MUT },
  get_collection_list: { wrap: null, annotations: RO },
  list_collection_lists: { wrap: null, annotations: RO },
  delete_collection_list: { wrap: null, annotations: DEST },

  // Governance - Content Standards
  list_content_standards: { wrap: null, annotations: RO },
  get_content_standards: { wrap: null, annotations: RO },
  create_content_standards: { wrap: null, annotations: MUT },
  update_content_standards: { wrap: null, annotations: MUT },
  calibrate_content: { wrap: null, annotations: MUT },
  validate_content_delivery: { wrap: null, annotations: RO },
  get_media_buy_artifacts: { wrap: null, annotations: RO },

  // Governance - Campaign
  get_creative_features: { wrap: null, annotations: MUT },
  sync_plans: { wrap: null, annotations: IDEMP },
  check_governance: { wrap: null, annotations: RO },
  report_plan_outcome: { wrap: null, annotations: MUT },
  report_plan_adjustment: { wrap: null, annotations: IDEMP },
  get_plan_audit_logs: { wrap: null, annotations: RO },

  // Sponsored Intelligence
  si_get_offering: { wrap: null, annotations: RO },
  si_initiate_session: { wrap: null, annotations: MUT },
  si_send_message: { wrap: null, annotations: MUT },
  si_terminate_session: { wrap: null, annotations: DEST },

  // Brand Rights
  get_brand_identity: { wrap: null, annotations: RO },
  get_rights: { wrap: null, annotations: RO },
  acquire_rights: { wrap: acquireRightsResponse, annotations: MUT },
  update_rights: { wrap: updateRightsResponse, annotations: MUT },
};

const CALLER_SCOPED_MUTATION_TOOLS = new Set([
  'sync_agent_notification_configs',
  'sync_principal',
  'report_plan_adjustment',
]);

const COMPACT_MEDIA_BUY_LIFECYCLE_TOOLS = [
  'list_products',
  'list_proposals',
  'request_proposals',
  'refine_proposals',
  'decline_proposals',
  'buy_products',
  'accept_proposal',
  'control_media_buy',
] as const;

type ProjectionSchema = Record<string, unknown>;

const OMIT_PROJECTED_VALUE = Symbol('omit-projected-value');

function asProjectionSchema(value: unknown): ProjectionSchema | undefined {
  return isPlainObject(value) ? value : undefined;
}

function resolveLocalProjectionRef(root: ProjectionSchema, schema: ProjectionSchema): ProjectionSchema {
  const ref = schema.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return schema;
  let current: unknown = root;
  for (const encodedSegment of ref.slice(2).split('/')) {
    if (!isPlainObject(current)) return schema;
    const segment = encodedSegment.replace(/~1/g, '/').replace(/~0/g, '~');
    current = current[segment];
  }
  return asProjectionSchema(current) ?? schema;
}

function projectionDiscriminatorMatch(
  root: ProjectionSchema,
  schema: ProjectionSchema,
  value: unknown
): boolean | undefined {
  if (!isPlainObject(value)) return undefined;
  const resolved = resolveLocalProjectionRef(root, schema);
  const properties = asProjectionSchema(resolved.properties);
  if (!properties) return undefined;
  let found = false;
  for (const [key, propertySchemaValue] of Object.entries(properties)) {
    const propertySchema = asProjectionSchema(propertySchemaValue);
    if (!propertySchema || !Object.hasOwn(propertySchema, 'const')) continue;
    found = true;
    if (value[key] !== propertySchema.const) return false;
  }
  return found ? true : undefined;
}

function collectProjectionSchemas(
  root: ProjectionSchema,
  schema: ProjectionSchema,
  value: unknown,
  depth = 0
): ProjectionSchema[] {
  if (depth > 64) return [];
  const resolved = resolveLocalProjectionRef(root, schema);
  const schemas: ProjectionSchema[] = [resolved];
  for (const keyword of ['allOf'] as const) {
    const branches = resolved[keyword];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      const branchSchema = asProjectionSchema(branch);
      if (branchSchema) schemas.push(...collectProjectionSchemas(root, branchSchema, value, depth + 1));
    }
  }
  for (const keyword of ['oneOf', 'anyOf'] as const) {
    const branches = resolved[keyword];
    if (!Array.isArray(branches)) continue;
    const branchSchemas = branches.map(asProjectionSchema).filter((branch): branch is ProjectionSchema => !!branch);
    const matched = branchSchemas.filter(branch => projectionDiscriminatorMatch(root, branch, value) === true);
    const selected = matched.length > 0 ? matched : branchSchemas;
    for (const branch of selected) {
      schemas.push(...collectProjectionSchemas(root, branch, value, depth + 1));
    }
  }
  return schemas;
}

function projectValueToCapabilitySchema(
  root: ProjectionSchema,
  schema: ProjectionSchema,
  value: unknown,
  depth = 0
): unknown | typeof OMIT_PROJECTED_VALUE {
  if (depth > 64) return OMIT_PROJECTED_VALUE;
  const schemas = collectProjectionSchemas(root, schema, value, depth);

  const allowedValues = schemas.flatMap(candidate => (Array.isArray(candidate.enum) ? candidate.enum : []));
  if (allowedValues.length > 0 && !allowedValues.some(allowed => Object.is(allowed, value))) {
    return OMIT_PROJECTED_VALUE;
  }
  const constants = schemas.filter(candidate => Object.hasOwn(candidate, 'const')).map(candidate => candidate.const);
  if (constants.length > 0 && !constants.some(constant => Object.is(constant, value))) {
    return OMIT_PROJECTED_VALUE;
  }

  if (Array.isArray(value)) {
    const itemSchemas = schemas.map(candidate => asProjectionSchema(candidate.items)).filter(Boolean);
    if (itemSchemas.length === 0) return value;
    const itemSchema: ProjectionSchema = { allOf: itemSchemas };
    return value
      .map(item => projectValueToCapabilitySchema(root, itemSchema, item, depth + 1))
      .filter(item => item !== OMIT_PROJECTED_VALUE);
  }

  if (!isPlainObject(value)) return value;

  const propertySchemas = new Map<string, ProjectionSchema[]>();
  for (const candidate of schemas) {
    const properties = asProjectionSchema(candidate.properties);
    if (!properties) continue;
    for (const [key, propertySchemaValue] of Object.entries(properties)) {
      const propertySchema = asProjectionSchema(propertySchemaValue);
      if (!propertySchema) continue;
      const existing = propertySchemas.get(key) ?? [];
      existing.push(propertySchema);
      propertySchemas.set(key, existing);
    }
  }

  if (propertySchemas.size === 0) {
    const mapValueSchema = schemas
      .map(candidate => asProjectionSchema(candidate.additionalProperties))
      .find((candidate): candidate is ProjectionSchema => !!candidate);
    if (!mapValueSchema) return value;
    const projectedMap: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const projected = projectValueToCapabilitySchema(root, mapValueSchema, entry, depth + 1);
      if (projected !== OMIT_PROJECTED_VALUE) projectedMap[key] = projected;
    }
    return projectedMap;
  }

  const projectedObject: Record<string, unknown> = {};
  for (const [key, candidateSchemas] of propertySchemas) {
    if (!Object.hasOwn(value, key)) continue;
    const projected = projectValueToCapabilitySchema(root, { allOf: candidateSchemas }, value[key], depth + 1);
    if (projected !== OMIT_PROJECTED_VALUE) projectedObject[key] = projected;
  }
  return projectedObject;
}

function projectCapabilitiesToVersion(data: GetAdCPCapabilitiesResponse, version: string): GetAdCPCapabilitiesResponse {
  // Projection follows JSON Pointers in the public bundled document. The
  // compiled validator may use modular references and private factoring.
  const schema = asProjectionSchema(getToolSchemaDocument('get_adcp_capabilities', 'sync', version)?.schema);
  if (!schema) return data;
  const projected = projectValueToCapabilitySchema(schema, schema, data);
  if (!isPlainObject(projected)) return data;
  const result = projected as unknown as GetAdCPCapabilitiesResponse;

  // The 3.0 response contract predates account inference: every media-buy
  // seller must advertise a billing party even when the modern source
  // capability relied on implicit-account defaults.
  if (result.supported_protocols?.includes('media_buy')) {
    if (!result.account) {
      result.account = { supported_billing: ['agent'] };
    } else if (!Array.isArray(result.account.supported_billing) || result.account.supported_billing.length === 0) {
      result.account.supported_billing = ['agent'];
    }
  }

  // A modern request-signing block can contain only post-3.0 fields. After
  // projection, omit that empty optional block rather than emitting an object
  // that violates 3.0's required `supported` discriminator.
  if (result.request_signing && Object.keys(result.request_signing).length === 0) {
    delete result.request_signing;
  }
  return result;
}

/** @internal Shared by the platform adapter's principal resolver and dispatcher gate. */
export const COMPACT_MEDIA_BUY_MUTATION_TOOLS = new Set<string>([
  'request_proposals',
  'refine_proposals',
  'decline_proposals',
  'buy_products',
  'accept_proposal',
  'control_media_buy',
]);

// ---------------------------------------------------------------------------
// Domain → tool name mapping
// ---------------------------------------------------------------------------

type HandlerEntry = { handlerKey: string; toolName: string };

const MEDIA_BUY_ENTRIES: HandlerEntry[] = [
  { handlerKey: 'getProducts', toolName: 'get_products' },
  { handlerKey: 'listProducts', toolName: 'list_products' },
  { handlerKey: 'listCollections', toolName: 'list_collections' },
  { handlerKey: 'listProposals', toolName: 'list_proposals' },
  { handlerKey: 'requestProposals', toolName: 'request_proposals' },
  { handlerKey: 'declineProposals', toolName: 'decline_proposals' },
  { handlerKey: 'buyProducts', toolName: 'buy_products' },
  { handlerKey: 'acceptProposal', toolName: 'accept_proposal' },
  { handlerKey: 'controlMediaBuy', toolName: 'control_media_buy' },
  { handlerKey: 'createMediaBuy', toolName: 'create_media_buy' },
  { handlerKey: 'updateMediaBuy', toolName: 'update_media_buy' },
  { handlerKey: 'getMediaBuys', toolName: 'get_media_buys' },
  { handlerKey: 'getMediaBuyDelivery', toolName: 'get_media_buy_delivery' },
  { handlerKey: 'reportMediaBuyIssue', toolName: 'report_media_buy_issue' },
  { handlerKey: 'getMediaBuyIssue', toolName: 'get_media_buy_issue' },
  { handlerKey: 'getReportingStatus', toolName: 'get_reporting_status' },
  { handlerKey: 'syncReportingStatus', toolName: 'sync_reporting_status' },
  { handlerKey: 'syncReportingReceipts', toolName: 'sync_reporting_receipts' },
  { handlerKey: 'providePerformanceFeedback', toolName: 'provide_performance_feedback' },
  { handlerKey: 'listCreativeFormats', toolName: 'list_creative_formats' },
  { handlerKey: 'syncCreatives', toolName: 'sync_creatives' },
  { handlerKey: 'listCreatives', toolName: 'list_creatives' },
];

const MEDIA_BUY_PROTOCOL_ENTRIES = MEDIA_BUY_ENTRIES.filter(
  ({ handlerKey }) => !['listCreativeFormats', 'syncCreatives', 'listCreatives'].includes(handlerKey)
);

const PROPOSAL_NEGOTIATION_ENTRIES: HandlerEntry[] = [{ handlerKey: 'refineProposals', toolName: 'refine_proposals' }];

const EVENT_TRACKING_ENTRIES: HandlerEntry[] = [
  { handlerKey: 'syncEventSources', toolName: 'sync_event_sources' },
  { handlerKey: 'logEvent', toolName: 'log_event' },
  { handlerKey: 'syncAudiences', toolName: 'sync_audiences' },
  { handlerKey: 'syncCatalogs', toolName: 'sync_catalogs' },
];

const SIGNALS_ENTRIES: HandlerEntry[] = [
  { handlerKey: 'getSignals', toolName: 'get_signals' },
  { handlerKey: 'activateSignal', toolName: 'activate_signal' },
];

const CREATIVE_ENTRIES: HandlerEntry[] = [
  { handlerKey: 'listCreativeFormats', toolName: 'list_creative_formats' },
  { handlerKey: 'listTransformers', toolName: 'list_transformers' },
  { handlerKey: 'buildCreative', toolName: 'build_creative' },
  { handlerKey: 'previewCreative', toolName: 'preview_creative' },
  { handlerKey: 'listCreatives', toolName: 'list_creatives' },
  { handlerKey: 'syncCreatives', toolName: 'sync_creatives' },
  { handlerKey: 'getCreativeDelivery', toolName: 'get_creative_delivery' },
];

const GOVERNANCE_ENTRIES: HandlerEntry[] = [
  { handlerKey: 'createPropertyList', toolName: 'create_property_list' },
  { handlerKey: 'updatePropertyList', toolName: 'update_property_list' },
  { handlerKey: 'getPropertyList', toolName: 'get_property_list' },
  { handlerKey: 'listPropertyLists', toolName: 'list_property_lists' },
  { handlerKey: 'deletePropertyList', toolName: 'delete_property_list' },
  { handlerKey: 'createCollectionList', toolName: 'create_collection_list' },
  { handlerKey: 'updateCollectionList', toolName: 'update_collection_list' },
  { handlerKey: 'getCollectionList', toolName: 'get_collection_list' },
  { handlerKey: 'listCollectionLists', toolName: 'list_collection_lists' },
  { handlerKey: 'deleteCollectionList', toolName: 'delete_collection_list' },
  { handlerKey: 'listContentStandards', toolName: 'list_content_standards' },
  { handlerKey: 'getContentStandards', toolName: 'get_content_standards' },
  { handlerKey: 'createContentStandards', toolName: 'create_content_standards' },
  { handlerKey: 'updateContentStandards', toolName: 'update_content_standards' },
  { handlerKey: 'calibrateContent', toolName: 'calibrate_content' },
  { handlerKey: 'validateContentDelivery', toolName: 'validate_content_delivery' },
  { handlerKey: 'getMediaBuyArtifacts', toolName: 'get_media_buy_artifacts' },
  { handlerKey: 'getCreativeFeatures', toolName: 'get_creative_features' },
  { handlerKey: 'syncPlans', toolName: 'sync_plans' },
  { handlerKey: 'checkGovernance', toolName: 'check_governance' },
  { handlerKey: 'reportPlanOutcome', toolName: 'report_plan_outcome' },
  { handlerKey: 'reportPlanAdjustment', toolName: 'report_plan_adjustment' },
  { handlerKey: 'getPlanAuditLogs', toolName: 'get_plan_audit_logs' },
];

const PROTOCOL_ENTRIES: HandlerEntry[] = [
  { handlerKey: 'syncAgentNotificationConfigs', toolName: 'sync_agent_notification_configs' },
  { handlerKey: 'getPrincipal', toolName: 'get_principal' },
  { handlerKey: 'syncPrincipal', toolName: 'sync_principal' },
];

const ACCOUNT_ENTRIES: HandlerEntry[] = [
  { handlerKey: 'listAccountChanges', toolName: 'list_account_changes' },
  { handlerKey: 'listAccounts', toolName: 'list_accounts' },
  { handlerKey: 'syncAccounts', toolName: 'sync_accounts' },
  { handlerKey: 'syncGovernance', toolName: 'sync_governance' },
  { handlerKey: 'getAccountFinancials', toolName: 'get_account_financials' },
  { handlerKey: 'reportUsage', toolName: 'report_usage' },
  { handlerKey: 'requestAccount', toolName: 'request_account' },
];

const SI_ENTRIES: HandlerEntry[] = [
  { handlerKey: 'getOffering', toolName: 'si_get_offering' },
  { handlerKey: 'initiateSession', toolName: 'si_initiate_session' },
  { handlerKey: 'sendMessage', toolName: 'si_send_message' },
  { handlerKey: 'terminateSession', toolName: 'si_terminate_session' },
];

const BRAND_RIGHTS_ENTRIES: HandlerEntry[] = [
  { handlerKey: 'getBrandIdentity', toolName: 'get_brand_identity' },
  { handlerKey: 'getRights', toolName: 'get_rights' },
  { handlerKey: 'acquireRights', toolName: 'acquire_rights' },
  { handlerKey: 'updateRights', toolName: 'update_rights' },
];

const PROTOCOL_VERSIONED_TOOLS: Readonly<Record<string, readonly string[]>> = {
  media_buy: [...MEDIA_BUY_PROTOCOL_ENTRIES, ...PROPOSAL_NEGOTIATION_ENTRIES].map(entry => entry.toolName),
  signals: SIGNALS_ENTRIES.map(entry => entry.toolName),
  governance: GOVERNANCE_ENTRIES.map(entry => entry.toolName),
  creative: CREATIVE_ENTRIES.map(entry => entry.toolName),
  sponsored_intelligence: SI_ENTRIES.map(entry => entry.toolName),
  brand: BRAND_RIGHTS_ENTRIES.map(entry => entry.toolName),
};

/**
 * Media-buy tools for a seller that claims `sales-social`: it takes creatives, audiences, events and
 * catalogs. For any other seller these tools alone don't make a media-buy seller.
 */
const SOCIAL_MEDIA_BUY_TOOLS: readonly string[] = [
  ...(PROTOCOL_VERSIONED_TOOLS.media_buy ?? []),
  ...[...MEDIA_BUY_ENTRIES, ...EVENT_TRACKING_ENTRIES].map(entry => entry.toolName),
];

function specialismProtocol(specialism: string): string | undefined {
  if (specialism.startsWith('sales-')) return 'media_buy';
  if (specialism.startsWith('signal-')) return 'signals';
  if (specialism.startsWith('creative-')) return 'creative';
  if (specialism === 'sponsored-intelligence') return 'sponsored_intelligence';
  if (specialism === 'brand-rights') return 'brand';
  if (
    specialism === 'governance-spend-authority' ||
    specialism === 'governance-delivery-monitor' ||
    specialism === 'measurement-verification' ||
    specialism === 'campaign-governance' ||
    specialism === 'content-standards' ||
    specialism.endsWith('-lists')
  ) {
    return 'governance';
  }
  return undefined;
}

function specialismBaselineTools(specialism: string): readonly string[] {
  // A social seller takes audiences, creatives and events; the specialism needs no product discovery.
  if (specialism === 'sales-social') return [];
  if (specialism.startsWith('sales-')) return ['get_products'];
  if (specialism.startsWith('signal-')) return ['get_signals'];
  return [];
}

/** Tools that stand in for a specialism's baseline tools in a release that doesn't serve them. */
function specialismReplacementTools(specialism: string): readonly string[] {
  return specialism.startsWith('sales-') ? ['list_products', 'request_proposals'] : [];
}

function filterCapabilitiesForToolAvailability(
  data: GetAdCPCapabilitiesResponse,
  registeredTools: ReadonlySet<string>,
  release: string,
  isAvailable: (toolName: string, release: string) => boolean
): void {
  if (data.media_buy?.lifecycle_tools) {
    data.media_buy.lifecycle_tools = data.media_buy.lifecycle_tools.filter(tool => isAvailable(tool, release));
    if (data.media_buy.lifecycle_tools.length === 0) delete data.media_buy.lifecycle_tools;
  }
  const experimentalTools = [
    ['list_collections', ['media_buy.collection_catalog', 'media_buy.collection_cards']],
    ['list_proposals', ['media_buy.open_opportunities']],
    ['request_account', ['account.requests']],
  ] as const;
  if (data.account?.requests && !(registeredTools.has('request_account') && isAvailable('request_account', release))) {
    // `account.requests` names request_account; a release without the tool has no such block.
    delete data.account.requests;
  }
  const features = new Set(data.experimental_features ?? []);
  for (const [tool, requiredFeatures] of experimentalTools) {
    for (const feature of requiredFeatures) {
      if (registeredTools.has(tool) && isAvailable(tool, release)) features.add(feature);
      else features.delete(feature);
    }
  }
  if (features.size > 0) data.experimental_features = [...features];
  else delete data.experimental_features;
  const unavailableProtocols = new Set<string>();
  const servesSome = (tools: readonly string[]) => {
    const candidates = tools.filter(tool => registeredTools.has(tool));
    return candidates.length === 0 || candidates.some(tool => isAvailable(tool, release));
  };
  const claimsSocial = data.specialisms?.includes('sales-social') ?? false;
  data.supported_protocols = data.supported_protocols.filter(protocol => {
    const available = servesSome(
      protocol === 'media_buy' && claimsSocial ? SOCIAL_MEDIA_BUY_TOOLS : (PROTOCOL_VERSIONED_TOOLS[protocol] ?? [])
    );
    if (!available) unavailableProtocols.add(protocol);
    return available;
  }) as GetAdCPCapabilitiesResponse['supported_protocols'];

  for (const protocol of unavailableProtocols) {
    delete (data as unknown as Record<string, unknown>)[protocol];
  }
  if (data.specialisms !== undefined) {
    const servesBuying = servesSome(PROTOCOL_VERSIONED_TOOLS.media_buy ?? []);
    data.specialisms = data.specialisms.filter(specialism => {
      const protocol = specialismProtocol(specialism);
      if (protocol !== undefined && unavailableProtocols.has(protocol)) return false;
      // `media_buy` can stay for the social tools alone; the other sales specialisms need a buying tool.
      if (protocol === 'media_buy' && specialism !== 'sales-social' && !servesBuying) return false;
      const baselineTools = specialismBaselineTools(specialism).filter(tool => registeredTools.has(tool));
      if (baselineTools.every(tool => isAvailable(tool, release))) return true;
      return specialismReplacementTools(specialism).some(
        tool => registeredTools.has(tool) && isAvailable(tool, release)
      );
    }) as GetAdCPCapabilitiesResponse['specialisms'];
  }
}

// ---------------------------------------------------------------------------
// Protocol detection
// ---------------------------------------------------------------------------

function hasDomainHandler(entries: readonly HandlerEntry[], handlers: object | undefined): boolean {
  if (handlers === undefined) return false;
  const candidate = handlers as Record<string, unknown>;
  return entries.some(({ handlerKey }) => typeof candidate[handlerKey] === 'function');
}

/**
 * Derive buyer-visible protocol domains from the handler group that owns each
 * operation, not from the flattened tools/list catalog. Several compatibility
 * tools intentionally appear in more than one protocol's discovery list
 * (`list_creative_formats`, `list_creatives`, and `sync_creatives`), so tool
 * names alone cannot distinguish a creative agent from a media-buy seller.
 * Utility groups (accounts, tasks, event tracking, protocol helpers, custom
 * tools) do not independently activate a protocol domain.
 */
function detectProtocolsFromHandlers<TAccount>(config: AdcpServerConfig<TAccount>): AdcpProtocol[] {
  const protocols: AdcpProtocol[] = [];
  const declaresSalesSpecialism = config.capabilities?.specialisms?.some(specialism => specialism.startsWith('sales-'));
  const hasAnyMediaBuyHandler = hasDomainHandler(MEDIA_BUY_ENTRIES, config.mediaBuy);
  if (
    hasDomainHandler(MEDIA_BUY_PROTOCOL_ENTRIES, config.mediaBuy) ||
    hasDomainHandler(PROPOSAL_NEGOTIATION_ENTRIES, config.proposalNegotiation) ||
    (declaresSalesSpecialism && hasAnyMediaBuyHandler)
  ) {
    protocols.push('media_buy');
  }
  if (hasDomainHandler(SIGNALS_ENTRIES, config.signals)) protocols.push('signals');
  if (hasDomainHandler(GOVERNANCE_ENTRIES, config.governance)) protocols.push('governance');
  if (hasDomainHandler(CREATIVE_ENTRIES, config.creative)) protocols.push('creative');
  if (hasDomainHandler(SI_ENTRIES, config.sponsoredIntelligence)) protocols.push('sponsored_intelligence');
  if (hasDomainHandler(BRAND_RIGHTS_ENTRIES, config.brandRights)) protocols.push('brand');
  return protocols;
}

// ---------------------------------------------------------------------------
// Tool coherence warnings
// ---------------------------------------------------------------------------

const COHERENCE_RULES: [string, string, string][] = [
  [
    'create_media_buy',
    'get_products',
    'create_media_buy without get_products — buyers cannot discover products before purchasing',
  ],
  [
    'update_media_buy',
    'get_media_buys',
    'update_media_buy without get_media_buys — buyers cannot look up what to modify',
  ],
  [
    'activate_signal',
    'get_signals',
    'activate_signal without get_signals — buyers cannot discover signals before activating',
  ],
  [
    'sync_creatives',
    'list_creative_formats',
    'sync_creatives without list_creative_formats — buyers cannot discover valid formats',
  ],
];

function checkCoherence(toolNames: Set<string>, logger: AdcpLogger): void {
  for (const [tool, requires, message] of COHERENCE_RULES) {
    if (toolNames.has(tool) && !toolNames.has(requires)) {
      logger.warn(message);
    }
  }
}

// ---------------------------------------------------------------------------
// Response detection
// ---------------------------------------------------------------------------

function isFormattedResponse(value: unknown): value is McpToolResponse {
  if (value == null || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return Array.isArray(obj.content) && 'structuredContent' in obj;
}

/**
 * Detect an AdCP Submitted envelope (async task acknowledgement).
 *
 * Every *Submitted arm in the generated types has `status: 'submitted'`
 * plus a required `task_id: string`. The discriminant is stable enough
 * to use for routing at dispatch time without per-tool knowledge.
 */
function isSubmittedEnvelope(value: unknown): value is { status: 'submitted'; task_id: string; message?: string } {
  if (value == null || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return obj.status === 'submitted' && typeof obj.task_id === 'string';
}

/**
 * Detect an AdCP *Error arm (union member, not the framework `adcp_error`
 * envelope). Every *Error interface in the generated types carries a
 * required `errors: Error[]` and a narrow set of allowed siblings
 * (`context`, `ext`, plus a couple of tool-specific extras). Success
 * arms may have optional advisory fields but never a required `errors`
 * array — the `status === 'submitted'` exclusion keeps us from
 * confusing a Submitted envelope that advisory-echoes errors as an
 * Error arm. The set of allowed sibling keys is intentionally narrow:
 * any other top-level key means the payload carries Success-only fields
 * (`media_buy_id`, `creatives`, `signal_id`, ...) and should fall
 * through to the response builder.
 */
const ERROR_ARM_ALLOWED_KEYS = new Set(['errors', 'context', 'ext', 'success', 'conflicting_standards_id']);
function isErrorArm(value: unknown): value is { errors: unknown[]; context?: unknown; ext?: unknown } {
  if (value == null || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.errors)) return false;
  if ('status' in obj) return false;
  for (const key of Object.keys(obj)) {
    if (!ERROR_ARM_ALLOWED_KEYS.has(key)) return false;
  }
  return true;
}

function sanitizePayloadError(value: unknown): unknown {
  if (!isPlainObject(value)) return value;
  const code = value.code;
  if (typeof code !== 'string') return value;
  const sanitized = applyAdcpErrorAllowlist(code, value);
  if (!isStandardErrorCode(code)) return sanitized;

  const safe = sanitized as unknown as Record<string, unknown>;
  const projected: Record<string, unknown> = {
    code,
    message: typeof safe.message === 'string' ? safe.message : 'operation failed',
    recovery: STANDARD_ERROR_CODES[code].recovery,
  };
  for (const key of ['field', 'suggestion', 'retry_after', 'issues', 'buyer_reason', 'mutation_outcome']) {
    if (safe[key] !== undefined) projected[key] = safe[key];
  }
  if (safe.details !== undefined) {
    projected.details = safe.details;
  }
  return projected;
}

function sanitizePayloadErrors(sc: Record<string, unknown>): boolean {
  if (!Array.isArray(sc.errors)) return false;
  const sanitized = sc.errors.map(sanitizePayloadError);
  const changed = sanitized.some((value, index) => value !== (sc.errors as unknown[])[index]);
  if (changed) sc.errors = sanitized;
  return changed;
}

/**
 * Wrap a Submitted envelope returned directly by a handler. Skips the
 * Success-builder defaults (`revision`, `confirmed_at`, `valid_actions`)
 * — those fields are specific to `CreateMediaBuySuccess` and would
 * corrupt the async-task shape if applied.
 */
function wrapSubmittedEnvelope(value: { status: 'submitted'; task_id: string; message?: string }): McpToolResponse {
  const summary = value.message ?? `Task ${value.task_id} submitted`;
  return {
    content: [{ type: 'text', text: summary }],
    structuredContent: value as unknown as Record<string, unknown>,
  };
}

/**
 * Wrap an *Error arm returned directly by a handler. Preserves the
 * generated-type shape (`errors: Error[]`) on `structuredContent` so
 * buyers reading the typed response union see the exact branch the
 * spec defines; also sets `isError: true` so the MCP-level signal
 * matches `adcp_error` envelopes, which keeps `isErrorResponse()` and
 * `response-validation: strict` consistent across both error paths.
 */
function wrapErrorArm(value: { errors: unknown[] }): McpToolResponse {
  const sanitizedErrors = value.errors.map(sanitizePayloadError);
  const firstError = sanitizedErrors[0] as { code?: unknown; message?: unknown } | undefined;
  const summary =
    firstError && typeof firstError === 'object'
      ? `${typeof firstError.code === 'string' ? firstError.code : 'ERROR'}: ${typeof firstError.message === 'string' ? firstError.message : 'operation failed'}`
      : 'operation failed';
  return {
    content: [{ type: 'text', text: summary }],
    isError: true,
    structuredContent: { ...value, errors: sanitizedErrors } as unknown as Record<string, unknown>,
  };
}

/**
 * Defence-in-depth sanitizer for handler-returned error envelopes.
 *
 * `adcpError()` filters its own output against `ADCP_ERROR_FIELD_ALLOWLIST`,
 * but a handler that hand-rolls `{ isError: true, structuredContent: {
 * adcp_error: {...} } }` (or constructs the envelope through a different
 * builder) bypasses that sanitizer. The storyboard invariant
 * `idempotency.conflict_no_payload_leak` catches this at conformance-test
 * time, but production traffic would be unprotected — so we re-apply the
 * allowlist here too. Silent no-op when the code has no registered entry,
 * or when `structuredContent.adcp_error` is missing its `code` field.
 *
 * Keeps L2 (`content[0].text`) and L3 (`structuredContent`) in lockstep —
 * both transport layers get the same filtered payload.
 */
function sanitizeAdcpErrorEnvelope(response: McpToolResponse): void {
  const sc = response.structuredContent as Record<string, unknown> | undefined;
  if (!sc || typeof sc !== 'object') return;
  const err = sc.adcp_error as Record<string, unknown> | undefined;
  if (!err || typeof err !== 'object') return;
  const code = err.code;
  if (typeof code !== 'string') return;
  const allow = ADCP_ERROR_FIELD_ALLOWLIST[code];
  if (!allow) return;

  const filtered = applyAdcpErrorAllowlist(code, err);
  const filteredRecord = filtered as unknown as Record<string, unknown>;
  let changed = false;
  for (const key of new Set([...Object.keys(err), ...Object.keys(filtered)])) {
    if (err[key] !== filteredRecord[key]) {
      changed = true;
      break;
    }
  }
  if (!changed) return;

  const mirrorsStructuredContent = contentTextMirrorsStructuredContent(response, sc);
  sc.adcp_error = filtered;
  syncContentJsonText(response, sc, mirrorsStructuredContent);
}

/**
 * Fields valid on a payload-layer `errors[]` item per the bundled
 * `core/error.json` schema. Both layers of the AdCP error model carry
 * the same conceptual fields, so the dispatcher projects from one to
 * the other 1:1 — but the projection still needs to know which keys
 * are part of the contract.
 *
 * `recovery` is included even though the schema marks it optional: it
 * is the autonomous-buyer dispatch signal, and dropping it on the
 * payload while keeping it on the envelope would force callers to read
 * both layers to classify the failure. Mirroring matches the spec's
 * intent (both layers carry the same data) without surprising adopters
 * who rely on either side.
 */
const PAYLOAD_ERROR_FIELDS: ReadonlySet<string> = new Set([
  'code',
  'message',
  'recovery',
  'field',
  'suggestion',
  'retry_after',
  'issues',
  'details',
  'buyer_reason',
  'mutation_outcome',
]);

function projectEnvelopeToPayloadError(envelope: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(envelope)) {
    if (PAYLOAD_ERROR_FIELDS.has(key)) out[key] = envelope[key];
  }
  return out;
}

function projectPayloadErrorToEnvelope(payloadError: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(payloadError)) {
    if (PAYLOAD_ERROR_FIELDS.has(key)) out[key] = payloadError[key];
  }
  return out;
}

/**
 * Two-layer error emission for tools whose response schema declares a
 * typed Error arm (`errors[]` required) at the top level.
 *
 * The AdCP spec (RFC `docs/proposals/adcperror-two-layer-emission.md`,
 * `error-code.json#GOVERNANCE_DENIED`) requires both layers on the
 * failure path:
 *
 *   - **Envelope layer**: `structuredContent.adcp_error: {code, message, ...}`
 *     — the cross-protocol marker, programmatic extraction.
 *   - **Payload layer**: `structuredContent.errors: [{code, message, ...}]`
 *     — the typed Error arm of the response union.
 *
 * `adcpError()` emits the envelope only; `wrapErrorArm()` emits the
 * payload only. This dispatcher seam fills in whichever layer is
 * missing so the wire is two-layer regardless of which helper the
 * adopter used. Idempotent on already-two-layer payloads (presence of
 * both `adcp_error` and `errors[]` is a no-op).
 *
 * Gated on the tool's Error-arm descriptor, read from its response schema
 * in the active schema root: tools whose schema doesn't define `errors[]`
 * (`get_adcp_capabilities`, `tasks/get`, `get_products`, etc.) are left
 * unchanged.
 *
 * Scope is the failure path only — early returns when neither layer is
 * present, before the descriptor is looked up, so a success response
 * reads no schema.
 */
function enrichErrorTwoLayer(response: McpToolResponse, toolName: string, version: string): void {
  const sc = response.structuredContent as Record<string, unknown> | undefined;
  if (!sc || typeof sc !== 'object') return;

  const env = sc.adcp_error as Record<string, unknown> | undefined;
  const envValid = env != null && typeof env === 'object' && typeof env.code === 'string';
  const payloadList = sc.errors;
  const payloadValid = Array.isArray(payloadList) && payloadList.length > 0;
  if (!envValid && !payloadValid) return;
  const descriptor = getErrorArmDescriptor(toolName, version);
  if (!descriptor) return;
  const mirrorsBeforePayloadSanitization = contentTextMirrorsStructuredContent(response, sc);
  if (payloadValid && sanitizePayloadErrors(sc)) {
    syncContentJsonText(response, sc, mirrorsBeforePayloadSanitization);
  }

  // Path A: envelope present, payload missing → synthesise payload-layer
  // `errors[]` from the envelope. The `adcpError()` builder always lands
  // here; hand-rolled `{adcp_error: {...}}` envelopes too.
  if (envValid && !payloadValid) {
    const mirrorsStructuredContent = contentTextMirrorsStructuredContent(response, sc);
    sc.errors = [projectEnvelopeToPayloadError(env)];
    applyArmDiscriminators(sc, descriptor);
    syncContentJsonText(response, sc, mirrorsStructuredContent);
    return;
  }

  // Path B: payload present, envelope missing → synthesise envelope from
  // the first payload item. `wrapErrorArm()` lands here when adopters
  // return a typed Error arm directly.
  if (!envValid && payloadValid) {
    const first = (sc.errors as unknown[])[0];
    if (first && typeof first === 'object') {
      const projected = projectPayloadErrorToEnvelope(first as Record<string, unknown>);
      // Only stamp the envelope if the payload's first item carries the
      // minimum spec-required `code` + `message`. A malformed Error arm
      // (already warned about by the dispatcher's `isErrorArm` branch)
      // shouldn't synthesise a half-formed envelope.
      if (typeof projected.code === 'string' && typeof projected.message === 'string') {
        const mirrorsStructuredContent = contentTextMirrorsStructuredContent(response, sc);
        sc.adcp_error = projected;
        applyArmDiscriminators(sc, descriptor);
        syncContentJsonText(response, sc, mirrorsStructuredContent);
      }
    }
    return;
  }

  // Path C: both layers present (handler emitted a fully-formed
  // two-layer payload). Idempotent passthrough — adopters that already
  // ship the correct shape are not mutated. Discriminator constants
  // are NOT stamped here: an adopter that built both layers also chose
  // their own discriminator value, and overriding it could break the
  // arm they intended to land in.
}

/**
 * Stamp a tool's Error-arm discriminator constants on the response
 * payload. For most tools the descriptor is empty (the arm requires
 * `errors[]` only) and this is a no-op. `update_content_standards` is
 * the canonical case: its Error arm declares `success: { const: false }`
 * — without this stamp, the synthesised payload would still match the
 * Success arm's `success: false` value (absent → undefined, neither
 * `const: true` nor `const: false`), so the schema would reject the
 * response on either branch.
 *
 * Only stamps fields that are NOT already set on the payload — adopters
 * who deliberately set the discriminator (e.g. mid-migration) keep
 * their choice.
 */
function applyArmDiscriminators(sc: Record<string, unknown>, descriptor: ErrorArmDescriptor): void {
  for (const [key, value] of Object.entries(descriptor.extraRequired)) {
    if (!(key in sc)) sc[key] = value;
  }
}

/**
 * Detect the framework's JSON-bodied L2 fallback before mutating L3. Merely
 * parsing as JSON is insufficient: an adopter-authored summary may itself be
 * a JSON object and must remain exact text.
 */
function contentTextMirrorsStructuredContent(
  response: McpToolResponse,
  structuredContent: Record<string, unknown>
): boolean {
  if (!Array.isArray(response.content)) return false;
  const first = response.content[0];
  return first?.type === 'text' && first.text === JSON.stringify(structuredContent);
}

function syncContentJsonText(
  response: McpToolResponse,
  structuredContent: Record<string, unknown>,
  mirroredBeforeMutation: boolean
): void {
  if (!mirroredBeforeMutation || !Array.isArray(response.content)) return;
  const first = response.content[0];
  if (!first || first.type !== 'text') return;
  first.text = JSON.stringify(structuredContent);
}

function missingGetProductsCacheScopeIssue(): ValidationIssue {
  return {
    pointer: '/cache_scope',
    message: "must have required property 'cache_scope'",
    keyword: 'required',
    schemaPath: '#/required',
    hint: '`get_products` responses with `products` or `unchanged: true` must include `cache_scope`: use `public` for the universal rate card, `account` for account-specific overlays.',
  };
}

function normalizeGetProductsCacheScope(
  response: McpToolResponse,
  params: unknown,
  account: unknown,
  authInfo: unknown,
  exposeSchemaPath: boolean
): McpToolResponse | undefined {
  const sc = response.structuredContent as Record<string, unknown> | undefined;
  if (!sc || typeof sc !== 'object') return undefined;
  if (!Array.isArray(sc.products) && sc.unchanged !== true) return undefined;
  if (sc.cache_scope !== undefined) return undefined;

  const request =
    params && typeof params === 'object' && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
  if (request.account != null || account != null || authInfo != null) {
    return adcpError(
      'VALIDATION_ERROR',
      buildAdcpValidationErrorPayload('get_products', 'response', [missingGetProductsCacheScopeIssue()], {
        exposeSchemaPath,
      })
    );
  }

  // Safe inference only: a product feed with neither an inline account nor an
  // auth context cannot contain an account-specific overlay, so it is cacheable
  // as the public layer. Any account or auth context makes omission ambiguous;
  // strict response validation should surface that.
  const mirrorsStructuredContent = contentTextMirrorsStructuredContent(response, sc);
  sc.cache_scope = 'public';
  syncContentJsonText(response, sc, mirrorsStructuredContent);
  return undefined;
}

/** Give the governance agents in a formatted response, and in its JSON text, their response form. */
function withFormattedGovernanceAgents(response: McpToolResponse): McpToolResponse {
  const body = response.structuredContent;
  const projected = withResponseGovernanceAgents(body);
  if (!body || !projected || projected === body) return response;
  const mirrors = contentTextMirrorsStructuredContent(response, body);
  const cloned = cloneFormattedResponse(response);
  cloned.structuredContent = projected;
  syncContentJsonText(cloned, projected, mirrors);
  return cloned;
}

// Echo the request context into a formatted MCP tool response so buyers can
// trace correlation_id across both success and error responses. Only plain
// objects are echoed: `si_get_offering` and `si_initiate_session` override
// the request schema's `context` to a domain-specific string, while the
// response schema still requires the protocol echo object — copying a
// string there would fail response validation.
function injectContextIntoResponse(response: McpToolResponse, context: unknown): void {
  if (context === null || typeof context !== 'object' || Array.isArray(context)) return;
  const sc = response.structuredContent as Record<string, unknown> | undefined;
  if (sc && typeof sc === 'object' && !('context' in sc)) {
    const mirrorsStructuredContent = contentTextMirrorsStructuredContent(response, sc);
    sc.context = context;
    syncContentJsonText(response, sc, mirrorsStructuredContent);
  }
}

/**
 * Inject `adcp_version` into the response body so the seller echoes the
 * release served per spec PR `adcontextprotocol/adcp#3493`. Mirrors
 * `injectContextIntoResponse`'s structuredContent + L2-text-fallback dual
 * write so MCP clients reading either layer see the field. Only injects on
 * AdCP 3.1+ — 3.0 schemas don't define the field.
 *
 * `servedVersion` is the seller's release-precision identifier (output of
 * `resolveBundleKey(adcpVersion)`). For now it always reflects the seller's
 * own pin; downshift (3.1 seller serving a 3.0 buyer at 3.0) is a follow-up.
 */
/**
 * Stamp the v3 protocol envelope's required `status` field on success
 * responses. Per AdCP #4876, every task response envelope MUST carry
 * `status`; synchronous calls emit `"completed"`. Mirrors
 * `injectContextIntoResponse`'s structuredContent + L2-text-fallback
 * dual write so MCP clients reading either layer see the field.
 *
 * Skipped when:
 * - `isError: true` — error envelopes carry their own status semantics
 *   (`failed` / `rejected` / etc.). Wired separately by the adcp_error
 *   path; not this seam's concern.
 * - `structuredContent.status` already present — handler-declared status
 *   takes precedence. Preserves:
 *     • the Submitted envelope's `status: 'submitted'`,
 *     • payloads whose typed shape carries its own top-level `status`
 *       discriminator (`CreateMediaBuySuccess.status: MediaBuyStatus`,
 *       `UpdateMediaBuySuccess.status: MediaBuyStatus`, the
 *       `cancelMediaBuyResponse` builder's hard-coded `status: 'canceled'`).
 *   The MediaBuyStatus/TaskStatus collision at the same top-level key is
 *   a spec ambiguity tracked at adcp-client#1897; this seam refuses to
 *   destroy payload semantics until the spec disambiguates.
 */
function injectEnvelopeStatusIntoResponse(response: McpToolResponse, toolName: string, servedVersion?: string): void {
  if (
    servedVersion &&
    isPre31AdcpVersion(servedVersion) &&
    MEDIA_BUY_RESPONSE_TOOLS_REQUIRING_STATUS_SPLIT.has(toolName) &&
    response.isError !== true
  )
    return;
  const sc = response.structuredContent as Record<string, unknown> | undefined;
  if (!sc || typeof sc !== 'object') return;
  // The served release's published schema decides. 3.2.x `list_products` /
  // `decline_proposals` have no `status` (closed arms), so a seller serving
  // 3.2 or earlier omits it; from 3.3 the envelope is composed, `status` is
  // required and is preserved or stamped like every other task response.
  // A submitted task keeps its `status`: 3.2 `decline_proposals` answers an
  // async decline with `compact-task-submitted`, which requires it.
  if (omitsEnvelopeStatusForRelease(toolName, servedVersion)) {
    if ('status' in sc && sc.status !== 'submitted') {
      const mirrorsStructuredContent = contentTextMirrorsStructuredContent(response, sc);
      delete sc.status;
      syncContentJsonText(response, sc, mirrorsStructuredContent);
    }
    return;
  }
  if ('status' in sc) return;
  // AdCP 3.1.0-beta.2+ requires envelope `status` on EVERY response, error
  // or otherwise. Map MCP's `isError` to the wire-level task state:
  //   - `isError: true`           → `'failed'`  (task explicitly failed)
  //   - `isError: false`/absent   → `'completed'` (default for success path)
  // Tools that need richer states (`submitted`, `working`, `input-required`)
  // should set `status` themselves; this injector only fills in the default
  // when the handler hasn't.
  const status = response.isError === true ? 'failed' : 'completed';
  const mirrorsStructuredContent = contentTextMirrorsStructuredContent(response, sc);
  sc.status = status;
  syncContentJsonText(response, sc, mirrorsStructuredContent);
}

/**
 * Apply the served release's envelope `status` rules: split a media-buy
 * lifecycle out of `status`, then stamp or remove the task status. Idempotent,
 * so the success path can run it before response validation and `finalize`
 * can run it again.
 */
function applyServedEnvelopeStatus(response: McpToolResponse, toolName: string, servedVersion: string): void {
  normalizeMediaBuyStatusCollision(response, toolName, servedVersion);
  injectEnvelopeStatusIntoResponse(response, toolName, servedVersion);
}

const MEDIA_BUY_RESPONSE_TOOLS_REQUIRING_STATUS_SPLIT = new Set([
  'create_media_buy',
  'update_media_buy',
  'cancel_media_buy',
]);

const MEDIA_BUY_STATUS_VALUES = new Set([
  'pending_creatives',
  'pending_start',
  'active',
  'paused',
  'completed',
  'rejected',
  'canceled',
]);

function normalizeMediaBuyStatusCollision(response: McpToolResponse, toolName: string, servedVersion?: string): void {
  if (!MEDIA_BUY_RESPONSE_TOOLS_REQUIRING_STATUS_SPLIT.has(toolName)) return;
  const sc = response.structuredContent as Record<string, unknown> | undefined;
  if (!sc || typeof sc !== 'object') return;
  if (servedVersion && isPre31AdcpVersion(servedVersion)) {
    // Response builders use the canonical lifecycle field even on a server
    // pinned to 3.0, where there is no cross-release translation step.
    const adapted =
      typeof sc.media_buy_status === 'string' ? getVersionAdapter('3.0', toolName)?.downgradeResponse?.(sc) : undefined;
    if (adapted && adapted.data !== sc && adapted.data && typeof adapted.data === 'object') {
      const mirrors = contentTextMirrorsStructuredContent(response, sc);
      response.structuredContent = adapted.data as Record<string, unknown>;
      syncContentJsonText(response, response.structuredContent, mirrors);
    }
    return;
  }
  const status = sc.status;
  if (typeof status !== 'string' || !MEDIA_BUY_STATUS_VALUES.has(status)) return;
  if (
    servedVersion &&
    sc.media_buy_status === undefined &&
    (status === 'completed' || status === 'rejected' || status === 'canceled')
  )
    return;
  const looksLikeMediaBuyPayload =
    typeof sc.media_buy_id === 'string' || 'media_buy_status' in sc || Array.isArray(sc.packages);
  if (!looksLikeMediaBuyPayload) return;
  const mirrorsStructuredContent = contentTextMirrorsStructuredContent(response, sc);
  if (sc.media_buy_status === undefined) sc.media_buy_status = status;
  delete sc.status;
  syncContentJsonText(response, sc, mirrorsStructuredContent);
}

/**
 * Wrap every tool handler registered on `server` so a request pinned to a
 * wire-version alias runs as the alias's target release, and its response
 * echoes the alias the buyer sent (see `AdcpServerConfig.wireVersionAliases`).
 * It replaces `server.registerTool`, so framework tools, adopter `customTools`
 * and tools registered after construction are all covered.
 * The echo replaces only an `adcp_version` the SDK already stamped with the
 * target, so a response whose schema has no version field never gains one.
 */
function installWireVersionAliases(server: McpServer, aliases: ReadonlyMap<string, string>): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (...args: unknown[]) => {
    const handlerIndex = args.length - 1;
    const handler = args[handlerIndex];
    if (typeof handler === 'function') {
      args[handlerIndex] = async (params: unknown, extra: unknown) => {
        const claimed = isPlainObject(params) ? params.adcp_version : undefined;
        const target = typeof claimed === 'string' ? aliases.get(claimed) : undefined;
        if (target === undefined) return handler(params, extra);
        const response = await handler({ ...(params as Record<string, unknown>), adcp_version: target }, extra);
        return echoWireVersionAlias(response, target, claimed as string);
      };
    }
    return register(...args);
  };
}

/**
 * Wrap every tool handler registered on `server` so a request may use either
 * AdCP listing vocabulary (adcontextprotocol/adcp#9543): it is read in the
 * names of the release it claims (`adcp_version`, else the server's default),
 * before validation and dispatch. A 3.x request that says `buying_mode:
 * 'listed'` or `if_listing_version` is therefore served like one that says
 * `'wholesale'` / `if_wholesale_feed_version`, and handlers see one vocabulary.
 */
function installListingRenameBridge(
  server: McpServer,
  defaultRelease: string,
  report: (tool: string, release: string, renames: ListingRenameReport) => void
): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (...args: unknown[]) => {
    const handlerIndex = args.length - 1;
    const handler = args[handlerIndex];
    const tool = typeof args[0] === 'string' ? args[0] : 'unknown';
    if (typeof handler === 'function') {
      args[handlerIndex] = (params: unknown, extra: unknown) => {
        if (!isPlainObject(params)) return handler(params, extra);
        const claimed = typeof params.adcp_version === 'string' ? params.adcp_version : defaultRelease;
        const renames = createListingRenameReport();
        const read = renameListingVocabulary(params, listingVocabularyForRelease(claimed), renames);
        if (read !== params) report(tool, claimed, renames);
        return handler(read, extra);
      };
    }
    return register(...args);
  };
}

function echoWireVersionAlias(response: unknown, target: string, alias: string): unknown {
  if (!isPlainObject(response)) return response;
  const sc = response.structuredContent;
  if (!isPlainObject(sc) || sc.adcp_version !== target) return response;
  // Copy rather than mutate: the response may be a replayed or cached object
  // that a later caller pinned to the target release receives too.
  const mirrored = contentTextMirrorsStructuredContent(response as McpToolResponse, sc);
  const structuredContent = { ...sc, adcp_version: alias };
  const echoed = { ...response, structuredContent } as unknown as McpToolResponse;
  if (mirrored && Array.isArray(echoed.content)) {
    echoed.content = echoed.content.map((part, index) => (index === 0 ? { ...part } : part));
    syncContentJsonText(echoed, structuredContent, true);
  }
  return echoed;
}

/** Append each accepted alias after its target in an advertised `supported_versions` list. */
function withAdvertisedWireVersionAliases(
  versions: readonly string[] | undefined,
  aliases: ReadonlyMap<string, string>
): readonly string[] | undefined {
  if (!versions?.length || aliases.size === 0) return versions;
  const listed = new Set(versions.map(version => parseAdcpRelease(version)?.value ?? version));
  const extra = [...aliases].filter(([alias, target]) => listed.has(target) && !listed.has(alias)).map(([a]) => a);
  return extra.length ? [...versions, ...extra] : versions;
}

function injectVersionIntoResponse(response: McpToolResponse, servedVersion: string | undefined): void {
  if (!servedVersion) return;
  // Normalize to release-precision (`3.1-beta.3`) before emitting — the wire
  // regex rejects full-semver (`3.1.0-beta.3`). Bundle metadata is published
  // with the patch digit; on-the-wire `adcp_version` is not. See the spec
  // note on `adcp_version` in `core.generated.ts` and the helper itself.
  const wireVersion = toReleasePrecisionVersion(servedVersion);
  const sc = response.structuredContent as Record<string, unknown> | undefined;
  if (sc && typeof sc === 'object' && !('adcp_version' in sc)) {
    const mirrorsStructuredContent = contentTextMirrorsStructuredContent(response, sc);
    sc.adcp_version = wireVersion;
    syncContentJsonText(response, sc, mirrorsStructuredContent);
  }
}

// ---------------------------------------------------------------------------
// Signed-requests preTransport builder
// ---------------------------------------------------------------------------

type EffectiveSignedRequestPolicy = NonNullable<GetAdCPCapabilitiesResponse['request_signing']> & {
  supported: true;
  covers_content_digest: ContentDigestPolicy;
  required_for: string[];
};

function resolveEffectiveSignedRequestPolicy(
  signedRequests: SignedRequestsConfig,
  capabilityRequestSigning: GetAdCPCapabilitiesResponse['request_signing'] | undefined,
  adcpVersion?: string
): EffectiveSignedRequestPolicy {
  const signingRelease = adcpVersion ? parseAdcpRelease(adcpVersion) : undefined;
  const requiredFor = signedRequests.required_for ??
    capabilityRequestSigning?.required_for ?? [...MUTATING_TASKS, 'get_products'];
  const protocolMethodsRequiredFor =
    signedRequests.protocol_methods_required_for ?? capabilityRequestSigning?.protocol_methods_required_for;
  const coversContentDigest: ContentDigestPolicy =
    signedRequests.covers_content_digest ??
    capabilityRequestSigning?.covers_content_digest ??
    // 3.2 and every later release advertise `required` (see the capability
    // projection); the verifier's default must not be weaker than that.
    (signingRelease !== undefined &&
    (signingRelease.major > 3 || (signingRelease.major === 3 && signingRelease.minor >= 2))
      ? 'required'
      : 'either');
  return {
    ...capabilityRequestSigning,
    supported: true,
    covers_content_digest: coversContentDigest,
    required_for: requiredFor,
    ...(protocolMethodsRequiredFor ? { protocol_methods_required_for: protocolMethodsRequiredFor } : {}),
  };
}

/**
 * Build a `preTransport` middleware that runs `createExpressVerifier` against
 * the incoming Node request/response. The returned function matches the shape
 * `serve({ preTransport })` expects: it resolves to `true` when the verifier
 * has already written a 401 (headers sent), `false` otherwise.
 *
 * `serve()` buffers the request body into `req.rawBody` before invoking the
 * preTransport hook, so the verifier sees the exact bytes the signer hashed
 * for Content-Digest. The operation comes from `resolveRequestOperation`:
 * `params.name` for MCP `tools/call`, the sole DataPart's `skill` for A2A
 * message methods, and none for other JSON-RPC methods and non-POST requests
 * (discovery probes, health checks). A POST whose body does not resolve to
 * exactly one operation is rejected with `request_body_malformed`.
 *
 * `createA2AAdapter` reuses this same function on the A2A JSON-RPC path.
 */
function buildSignedRequestsPreTransport(
  signedRequests: SignedRequestsConfig,
  effectiveRequestSigning: EffectiveSignedRequestPolicy,
  adcpVersion?: string
): AdcpPreTransport {
  if (!signedRequests.jwks && !signedRequests.webBotAuth)
    throw new TypeError('signedRequests requires jwks or webBotAuth');
  const legacyOriginGate =
    signedRequests.assertLegacyOriginAllowed ??
    getWebBotAuthLegacyOriginGate(signedRequests.webBotAuth?.resolvePrincipal);
  if (signedRequests.webBotAuth && !legacyOriginGate)
    throw new Error(
      'Web Bot Auth requires an origin-binding migration fence; use createIdentity33PrincipalResolver or supply assertLegacyOriginAllowed'
    );
  if (
    signedRequests.webBotAuth &&
    !signedRequests.webBotAuth.isRevoked &&
    !isWebBotAuthRevocationChecked(signedRequests.webBotAuth.resolvePrincipal)
  )
    throw new Error(
      'Web Bot Auth requires origin revocation: use createIdentity33PrincipalResolver({ revocation }) or supply isRevoked'
    );
  const requiredFor = effectiveRequestSigning.required_for ?? [];
  const advertisedProfiles = (effectiveRequestSigning as { profiles?: readonly string[] }).profiles;
  const webBotAuthAdvertised = !!signedRequests.webBotAuth && !!advertisedProfiles?.includes('web-bot-auth');
  const verifier = createExpressVerifier({
    capability: {
      supported: true,
      covers_content_digest: effectiveRequestSigning.covers_content_digest,
      required_for: requiredFor,
      ...(effectiveRequestSigning.protocol_methods_required_for
        ? { protocol_methods_required_for: effectiveRequestSigning.protocol_methods_required_for }
        : {}),
    },
    jwks: signedRequests.jwks ?? { resolve: async () => null },
    replayStore: signedRequests.replayStore,
    revocationStore: signedRequests.revocationStore,
    adcpVersion,
    ...(signedRequests.agentUrlForKeyid ? { agentUrlForKeyid: signedRequests.agentUrlForKeyid } : {}),
    // One resolver for MCP `tools/call` and A2A message methods; a body that
    // does not resolve to exactly one operation is rejected by the verifier
    // (`request_body_malformed`), never treated as "not in required_for".
    resolveOperation: req => resolveRequestOperation({ rawBody: req.rawBody, method: req.method, url: req.url }),
  });

  return async function adcpPreTransport(req, res) {
    const serveContext = getServeRequestContext(req);
    const canonicalPublicUrl = serveContext?.publicUrl ? new URL(serveContext.publicUrl) : undefined;
    if (selectSignatureProfile({ headers: req.headers }) === 'web-bot-auth') {
      try {
        if (!signedRequests.webBotAuth || !canonicalPublicUrl) throw new WebBotAuthError(403, 'profile_disabled');
        if (req.method !== 'GET' && req.rawBody === undefined) throw new WebBotAuthError(403, 'raw_body_missing');
        const requestTarget = canonicalPublicUrl.origin + (req.url?.startsWith('/') ? req.url : '/' + (req.url ?? ''));
        const signers = await verifyWebBotAuth(
          { method: req.method ?? 'POST', url: requestTarget, headers: req.headers, body: req.rawBody ?? '' },
          {
            // Identity verification needs only key discovery and replay state;
            // revocation and binding belong to the principal resolver.
            directory: signedRequests.webBotAuth.directory,
            replayStore: signedRequests.replayStore,
            ...(signedRequests.webBotAuth.isRevoked && { isRevoked: signedRequests.webBotAuth.isRevoked }),
          }
        );
        const operation = resolveRequestOperation({ rawBody: req.rawBody, method: req.method, url: req.url });
        let principal: AuthPrincipal;
        let deferredFailure: WebBotAuthAuthorizationFailure | undefined;
        try {
          principal = await signedRequests.webBotAuth.resolvePrincipal(signers, operation);
        } catch (error) {
          // Signatures verified: this is an authorization outcome, not a signature failure.
          if (error instanceof WebBotAuthError || error instanceof WebBotAuthUnavailableError) throw error;
          // Only tool calls can carry a deferred failure; refuse everything else.
          if (typeof operation !== 'string') throw webBotAuthPrincipalFailureError(error);
          const deferred = deferWebBotAuthPrincipalFailure(signers, error);
          principal = { principal: deferred.principal };
          deferredFailure = deferred.authorizationFailure;
        }
        const signer = signers[signers.length - 1]!;
        const failed = signers.find(s => s.authorizationFailure);
        const guardedPrincipal = {
          ...principal,
          extra: {
            ...principal.extra,
            webBotAuthAuthorization: {
              signer: failed ?? signer,
              ...((failed?.authorizationFailure ?? deferredFailure) && {
                authorizationFailure: failed?.authorizationFailure ?? deferredFailure,
              }),
            },
          },
        };
        attachVerifiedSignerAuth(req, guardedPrincipal, {
          keyid: signer.keyid,
          agent_url: signer.origin,
          verified_at: signer.verified_at,
        });
        return false;
      } catch (error) {
        if (error instanceof WebBotAuthUnavailableError) {
          // Infrastructure outage: an application-layer answer, not a signature outcome.
          const outage = webBotAuthUnavailableResponse();
          res.writeHead(outage.status, { ...outage.headers, 'Content-Type': 'application/json' });
          res.end(JSON.stringify(outage.body));
          return true;
        }
        const rejected = error instanceof WebBotAuthError ? error : new WebBotAuthError(403, 'identity_rejected');
        res.writeHead(rejected.status, { ...rejected.headers, 'Content-Type': 'application/json' });
        res.end(JSON.stringify(rejected.body));
        return true;
      }
    }

    if (
      !signedRequests.jwks &&
      (req.headers['signature'] !== undefined || req.headers['signature-input'] !== undefined)
    ) {
      const refused = new WebBotAuthError(403, 'profile_disabled');
      res.writeHead(refused.status, { ...refused.headers, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(refused.body));
      return true;
    }

    const reqShim: ExpressLike = {
      method: req.method ?? 'POST',
      url: req.url ?? '/mcp',
      originalUrl: req.url ?? '/mcp',
      headers: req.headers,
      rawBody: req.rawBody ?? '',
      protocol: canonicalPublicUrl?.protocol.replace(/:$/, '') ?? 'http',
      get(name: string) {
        const normalizedName = name.toLowerCase();
        if (canonicalPublicUrl && normalizedName === 'host') return canonicalPublicUrl.host;
        if (canonicalPublicUrl && normalizedName === 'x-forwarded-proto') {
          return canonicalPublicUrl.protocol.replace(/:$/, '');
        }
        const v = req.headers[name.toLowerCase()];
        return Array.isArray(v) ? v.join(', ') : v;
      },
    };
    const resShim = {
      status(code: number) {
        res.statusCode = code;
        return {
          set(k: string, v: string) {
            res.setHeader(k, v);
            return {
              json(body: unknown) {
                // An unsigned request that must be signed, when Web Bot Auth is
                // advertised (adcp#7894 "Error responses"): WBA-only answers
                // 403 with Accept-Signature; alongside the RFC 9421 profile the
                // 401 request_signature_required also carries Accept-Signature.
                if (
                  webBotAuthAdvertised &&
                  code === 401 &&
                  (body as { error?: unknown } | null)?.error === 'request_signature_required'
                ) {
                  const hasBody = !!req.rawBody;
                  if (advertisesOnlyWebBotAuth(advertisedProfiles)) {
                    const refused = unsignedWebBotAuthError(hasBody);
                    res.removeHeader('WWW-Authenticate');
                    res.statusCode = refused.status;
                    for (const [name, value] of Object.entries(refused.headers)) res.setHeader(name, value);
                    res.setHeader('Content-Type', 'application/json');
                    res.end(JSON.stringify(refused.body));
                    return;
                  }
                  res.setHeader('Accept-Signature', webBotAuthAcceptSignature('sig1', hasBody));
                }
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify(body));
              },
            };
          },
        };
      },
    };

    let handled = false;
    let verifierCompleted = false;
    // The verifier calls `next(err?)` in the success / error path, but the
    // 401 RequestSignatureError path writes the response and returns WITHOUT
    // calling next. Race the next-callback against the response's 'finish' /
    // 'close' events so a terminal 401 resolves the promise; otherwise the
    // wrapper hangs forever and the agent server leaks (one McpServer per
    // unsigned request under attack).
    //
    // Security: if 'close' fires before the verifier completes (client
    // aborted the TCP connection mid-JWKS-fetch), we MUST NOT fall through
    // to the MCP transport — doing so would execute the tool handler
    // without a verified signature on an attacker-dropped connection. Mark
    // handled=true so serve.ts skips dispatch.
    await new Promise<void>(resolve => {
      let resolved = false;
      const done = () => {
        if (resolved) return;
        resolved = true;
        resolve();
      };
      res.once('finish', () => {
        verifierCompleted = true;
        if (res.writableEnded) handled = true;
        done();
      });
      res.once('close', () => {
        if (!verifierCompleted) handled = true;
        done();
      });
      verifier(reqShim, resShim, async err => {
        if (err) {
          // Log internally; a leaked stack trace to the caller would
          // enumerate the verifier pipeline (js/stack-trace-exposure).
          // Narrow to name+code only — full error stringification can embed
          // JWKS URLs from transport failures, which leaks counterparty
          // key-discovery topology on shared log aggregators.
          const errName = (err as Error).name || 'Error';
          const errCode = (err as { code?: string }).code ?? 'unknown';
          console.error(`[adcp/signed-requests] verifier middleware error: ${errName} (${errCode})`);
          if (!res.writableEnded) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'verifier_error' }));
          }
          handled = true;
        }
        const verifiedSigner = reqShim.verifiedSigner as import('../signing/types').VerifiedSigner | undefined;
        if (!err && verifiedSigner) {
          try {
            if (legacyOriginGate) {
              if (!verifiedSigner.agent_url)
                throw new AuthError('Legacy signer origin is required for migration fencing');
              await legacyOriginGate(verifiedSigner.agent_url);
            }
            const principal = principalForVerifiedSigner(verifiedSigner, signedRequests.makePrincipal);
            attachVerifiedSignerAuth(req, principal, verifiedSigner);
          } catch (identityError) {
            const errName = (identityError as Error).name || 'Error';
            console.error(`[adcp/signed-requests] signer identity rejected: ${errName}`);
            if (!res.writableEnded) {
              res.statusCode = 401;
              res.setHeader('WWW-Authenticate', 'Signature error="request_signature_invalid"');
              res.setHeader('Content-Type', 'application/json');
              res.end(
                JSON.stringify({
                  error: 'request_signature_invalid',
                  message: 'Request signature verification failed',
                })
              );
            }
            handled = true;
          }
        }
        verifierCompleted = true;
        if (res.writableEnded) handled = true;
        done();
      });
    });
    return handled;
  };
}

function attachVerifiedSignerAuth(
  req: import('http').IncomingMessage,
  principal: AuthPrincipal,
  signer: import('../signing/types').VerifiedSigner
): void {
  const request = req as import('http').IncomingMessage & { auth?: AuthInfo; verifiedSigner?: typeof signer };
  const existing = request.auth;
  if (existing && existing.clientId !== principal.principal) {
    throw new AuthError('Request signature identity does not match the authenticated principal.');
  }
  const claims = principal.claims !== undefined ? { ...principal.claims } : {};
  const adopterExtra =
    principal.extra && typeof principal.extra === 'object' ? (principal.extra as Record<string, unknown>) : {};
  const extra = {
    ...(existing?.extra ?? {}),
    ...claims,
    ...adopterExtra,
    ...(principal.credential !== undefined ? { credential: principal.credential } : {}),
  };
  request.auth = existing
    ? { ...existing, extra }
    : {
        token: principal.token ?? '',
        clientId: principal.principal,
        scopes: principal.scopes ?? [],
        ...(principal.expiresAt !== undefined ? { expiresAt: principal.expiresAt } : {}),
        extra,
      };
  request.verifiedSigner = signer;
}

// ---------------------------------------------------------------------------
// Version-claim validation helpers
// ---------------------------------------------------------------------------

/**
 * Compute the set of `adcp_major_version` integers this seller accepts on
 * inbound requests. Used by the single-field VERSION_UNSUPPORTED check
 * (issue #1075) to reject buyer claims outside the seller's advertised
 * window.
 *
 * Sources, in priority order:
 * 1. `capConfig.major_versions` — deprecated integer list (AdCP <3.1).
 * 2. `capConfig.supported_versions` — release-precision strings (AdCP 3.1+
 *    per spec PR `adcontextprotocol/adcp#3493`); each entry's parsed major
 *    is added to the set.
 * 3. Fallback to the major of `serverPin` so a seller that omits both lists
 *    still rejects out-of-window claims rather than silently dispatching.
 */
function getAdvertisedSupportedMajors(capConfig: AdcpCapabilitiesConfig | undefined, serverPin: string): Set<number> {
  const out = new Set<number>();
  for (const m of capConfig?.major_versions ?? []) {
    if (Number.isFinite(m)) out.add(m);
  }
  for (const v of capConfig?.supported_versions ?? []) {
    const m = parseAdcpMajorVersion(v);
    if (Number.isFinite(m)) out.add(m);
  }
  if (out.size === 0) {
    const pinMajor = parseAdcpMajorVersion(serverPin);
    if (Number.isFinite(pinMajor)) out.add(pinMajor);
  }
  return out;
}

/**
 * Build the `supported_versions` string array shipped on the
 * `VERSION_UNSUPPORTED` error envelope so buyers can downgrade their pin
 * and retry. Mirrors `getAdvertisedSupportedMajors` precedence:
 *
 * 1. `capConfig.supported_versions` — emit verbatim (release-precision strings).
 * 2. Else `capConfig.major_versions` — stringify each integer.
 * 3. Else fall back to the server pin's major as a single-entry list.
 *
 * Strings are preferred over integers because release-precision strings
 * round-trip more information; emitting a single-source listing avoids
 * confusing buyers with both integer and string shapes for the same major.
 * (`getAdvertisedSupportedMajors` unions both sources for the accepted-set
 * check, but this function picks one to avoid that ambiguity on the wire.)
 *
 * Buyer-side parser (`extractVersionUnsupportedDetails`) already filters
 * non-strings, so a `String(N)` fallback round-trips cleanly across 3.0
 * and 3.1 sellers.
 */
function buildSupportedVersionsList(capConfig: AdcpCapabilitiesConfig | undefined, serverPin: string): string[] {
  if (capConfig?.supported_versions?.length) {
    return [...capConfig.supported_versions];
  }
  if (capConfig?.major_versions?.length) {
    return capConfig.major_versions.filter(m => Number.isFinite(m)).map(m => String(m));
  }
  const pinMajor = parseAdcpMajorVersion(serverPin);
  return Number.isFinite(pinMajor) ? [String(pinMajor)] : [];
}

interface ParsedAdcpRelease {
  major: number;
  minor: number;
  prerelease?: string;
  value: string;
  exactValue: string;
}

interface ServedAdcpRelease {
  validationVersion: string;
  advertisedVersion?: string;
  wireVersion?: string;
}

function withImmutableServedAdcpVersion<T extends object>(context: T, servedAdcpVersion: string): T {
  Object.defineProperty(context, 'servedAdcpVersion', {
    value: servedAdcpVersion,
    enumerable: true,
    configurable: false,
    writable: false,
  });
  return context;
}

function isMcpToolResponse(value: ServedAdcpRelease | McpToolResponse): value is McpToolResponse {
  return Array.isArray((value as McpToolResponse).content);
}

function parseAdcpRelease(value: unknown): ParsedAdcpRelease | undefined {
  if (typeof value !== 'string') return undefined;
  let wire: string;
  try {
    wire = toReleasePrecisionVersion(value);
  } catch {
    return undefined;
  }
  const match = /^v?(\d+)\.(\d+)(?:-([a-zA-Z0-9.-]+))?$/.exec(wire);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    ...(match[3] !== undefined && { prerelease: match[3] }),
    value: wire,
    exactValue: value,
  };
}

function compareAdcpRelease(left: ParsedAdcpRelease, right: ParsedAdcpRelease): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === undefined) return 1;
  if (right.prerelease === undefined) return -1;
  const leftParts = left.prerelease.split('.');
  const rightParts = right.prerelease.split('.');
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const leftPart = leftParts[index];
    const rightPart = rightParts[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric) return Number(leftPart) - Number(rightPart);
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return leftPart.localeCompare(rightPart);
  }
  return 0;
}

interface ParsedToolVersionRange {
  min?: ParsedAdcpRelease;
  max?: ParsedAdcpRelease;
}

function parseToolVersionRanges(
  configured: Readonly<Record<string, AdcpToolVersionRange>> | undefined
): ReadonlyMap<string, ParsedToolVersionRange> {
  const parsed = new Map<string, ParsedToolVersionRange>();
  for (const [toolName, range] of Object.entries(configured ?? {})) {
    if (!toolName || range == null || typeof range !== 'object' || Array.isArray(range)) {
      throw new Error(`createAdcpServer: toolVersions.${JSON.stringify(toolName)} must be a version range object`);
    }
    const min = range.min === undefined ? undefined : parseAdcpRelease(range.min);
    const max = range.max === undefined ? undefined : parseAdcpRelease(range.max);
    if (range.min !== undefined && min === undefined) {
      throw new Error(`createAdcpServer: toolVersions.${toolName}.min is not a valid AdCP release`);
    }
    if (range.max !== undefined && max === undefined) {
      throw new Error(`createAdcpServer: toolVersions.${toolName}.max is not a valid AdCP release`);
    }
    if (min === undefined && max === undefined) {
      throw new Error(`createAdcpServer: toolVersions.${toolName} must declare min and/or max`);
    }
    if (min !== undefined && max !== undefined && compareAdcpRelease(min, max) > 0) {
      throw new Error(`createAdcpServer: toolVersions.${toolName}.min must not be newer than max`);
    }
    parsed.set(toolName, { ...(min !== undefined && { min }), ...(max !== undefined && { max }) });
  }
  return parsed;
}

function toolIsAvailableInRelease(
  ranges: ReadonlyMap<string, ParsedToolVersionRange>,
  toolName: string,
  releaseValue: string
): boolean {
  const range = ranges.get(toolName);
  if (range === undefined) return true;
  const release = parseAdcpRelease(releaseValue);
  if (release === undefined) return false;
  return !(
    (range.min !== undefined && compareAdcpRelease(release, range.min) < 0) ||
    (range.max !== undefined && compareAdcpRelease(release, range.max) > 0)
  );
}

function supportedVersionsForTool(
  toolName: string,
  ranges: ReadonlyMap<string, ParsedToolVersionRange>,
  capConfig: AdcpCapabilitiesConfig | undefined,
  serverPin: string
): string[] {
  const supported = buildSupportedVersionsList(capConfig, serverPin).filter(version =>
    toolIsAvailableInRelease(ranges, toolName, version)
  );
  if (
    supported.length === 0 &&
    !capConfig?.supported_versions?.length &&
    toolIsAvailableInRelease(ranges, toolName, serverPin)
  ) {
    return [serverPin];
  }
  return supported;
}

const PUSH_OPERATION_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,255}$/;

function releaseRequiresPushOperationId(release: string): boolean {
  return isAdcpVersionAtLeast(resolveBundleKey(release), '3.2.0-beta.5');
}

function pushOperationIdError(
  params: Record<string, unknown>,
  release: ServedAdcpRelease
): McpToolResponse | undefined {
  const config = params.push_notification_config;
  if (config === undefined) return undefined;
  // This generic server seam runs before arbitrary custom handlers too; it
  // cannot assume a downstream runtime will validate the push shape. Keep
  // malformed supplied configs fail-closed, with the same precise fields as
  // the decisioning extractor. Explicit `undefined` above remains absent.
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    return adcpError('INVALID_REQUEST', {
      message: 'push_notification_config must be an object',
      field: 'push_notification_config',
    });
  }
  if (typeof (config as { url?: unknown }).url !== 'string') {
    return adcpError('INVALID_REQUEST', {
      message: 'push_notification_config.url must be a string',
      field: 'push_notification_config.url',
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(config, 'token') &&
    typeof (config as { token?: unknown }).token !== 'string'
  ) {
    return adcpError('INVALID_REQUEST', {
      message: 'push_notification_config.token must be a string',
      field: 'push_notification_config.token',
    });
  }
  // Framework handlers can receive a release-projected request shape, which
  // may omit this beta-era field before it reaches a domain adapter. Reject
  // universally-invalid delivery values here, while the decisioning runtime
  // applies its stricter deployment-aware SSRF policy to the extracted URL.
  const pushConfig = config as { url: string; token?: string };
  try {
    const parsed = new URL(pushConfig.url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return adcpError('INVALID_REQUEST', {
        message:
          `push_notification_config.url rejected: unsupported scheme "${parsed.protocol}" ` + '(only http: / https:)',
        field: 'push_notification_config.url',
      });
    }
  } catch {
    return adcpError('INVALID_REQUEST', {
      message: 'push_notification_config.url rejected: malformed URL',
      field: 'push_notification_config.url',
    });
  }
  if (typeof pushConfig.token === 'string' && pushConfig.token.length < 16) {
    return adcpError('INVALID_REQUEST', {
      message: 'push_notification_config.token rejected: token shorter than 16 chars',
      field: 'push_notification_config.token',
    });
  }
  if (typeof pushConfig.token === 'string' && pushConfig.token.length > 4096) {
    return adcpError('INVALID_REQUEST', {
      message: 'push_notification_config.token rejected: token longer than 4096 chars',
      field: 'push_notification_config.token',
    });
  }
  if (typeof pushConfig.token === 'string' && /[\x00-\x1f\x7f]/.test(pushConfig.token)) {
    return adcpError('INVALID_REQUEST', {
      message: 'push_notification_config.token rejected: token contains control characters',
      field: 'push_notification_config.token',
    });
  }
  // Only operation_id itself is beta.5+. The basic supplied-config shape is
  // always checked above so version negotiation cannot turn malformed input
  // into an unvalidated call when request validation is disabled.
  if (!releaseRequiresPushOperationId(release.validationVersion)) return undefined;
  if (
    !isPlainObject(config) ||
    typeof config.operation_id !== 'string' ||
    !PUSH_OPERATION_ID_PATTERN.test(config.operation_id)
  ) {
    return adcpError('INVALID_REQUEST', {
      message: `push_notification_config.operation_id must match ${PUSH_OPERATION_ID_PATTERN.source}`,
      field: 'push_notification_config.operation_id',
    });
  }
  return undefined;
}

let bundledCompatibleReleases: ParsedAdcpRelease[] | undefined;

function bundledReleasesForMajors(majors: readonly number[], configured: ParsedAdcpRelease): ParsedAdcpRelease[] {
  const acceptedMajors = new Set(majors);
  const releases = new Map<string, ParsedAdcpRelease>();
  bundledCompatibleReleases ??= COMPATIBLE_ADCP_VERSIONS.flatMap(version => {
    if (!hasSchemaBundle(version)) return [];
    const parsed = parseAdcpRelease(version);
    return parsed ? [parsed] : [];
  });
  for (const parsed of bundledCompatibleReleases) {
    if (!acceptedMajors.has(parsed.major) || compareAdcpRelease(parsed, configured) > 0) continue;
    // A preview ceiling is an explicit opt-in to that one preview. The SDK's
    // own packaged prerelease is not one the seller chose, so leave it out;
    // the configured preview is added below.
    if (parsed.prerelease !== undefined && configured.prerelease !== undefined) continue;
    const key = `${parsed.major}.${parsed.minor}${parsed.prerelease ? `-${parsed.prerelease}` : ''}`;
    const existing = releases.get(key);
    if (!existing || parsed.value.startsWith('v')) releases.set(key, parsed);
  }
  // A server may explicitly opt into a bundled forward release before the
  // SDK-wide compatibility list advances (proposal negotiation does this for
  // 3.2). Include that configured release in major-only negotiation.
  if (acceptedMajors.has(configured.major)) {
    const key = `${configured.major}.${configured.minor}${configured.prerelease ? `-${configured.prerelease}` : ''}`;
    releases.set(key, configured);
  }
  return [...releases.values()];
}

/**
 * The release a request that names none is answered in, on a server whose pin
 * is a newer major than {@link DEFAULT_ADCP_VERSION}: the newest release the
 * server lists up to the default, because only a caller of an older release
 * leaves its release out. `undefined` for any other server, and for one that
 * lists nothing that old, which keep answering in their newest release.
 */
function unversionedRequestRelease(
  capConfig: AdcpCapabilitiesConfig | undefined,
  serverPin: string
): string | undefined {
  const defaultRelease = parseAdcpRelease(DEFAULT_ADCP_VERSION)!;
  if (!(parseAdcpMajorVersion(serverPin) > defaultRelease.major)) return undefined;
  if (!capConfig?.supported_versions?.length) {
    return capConfig?.major_versions?.includes(defaultRelease.major) ? DEFAULT_ADCP_VERSION : undefined;
  }
  let newest: ParsedAdcpRelease | undefined;
  for (const value of capConfig.supported_versions) {
    const release = parseAdcpRelease(value);
    if (!release || release.prerelease || compareAdcpRelease(release, defaultRelease) > 0) continue;
    if (!newest || compareAdcpRelease(release, newest) > 0) newest = release;
  }
  return newest?.value;
}

/**
 * The releases a server serves: those it advertises, up to its own, with a
 * major it lists meaning every packaged release of it. `undefined` stands for
 * an advertised release that cannot be read.
 */
function servedAdcpReleases(
  capConfig: AdcpCapabilitiesConfig | undefined,
  configured: ParsedAdcpRelease
): ParsedAdcpRelease[] | undefined {
  const advertised = capConfig?.supported_versions?.length
    ? capConfig.supported_versions.flatMap(value => {
        // SDK <=13 and early 3.x adopters sometimes placed a major-only
        // string in supported_versions. Interpret it like major_versions so
        // an SDK 14 server can still negotiate 3.0/3.1 wire bundles.
        if (/^v?\d+$/.test(value.trim())) {
          return bundledReleasesForMajors([Number.parseInt(value.replace(/^v/, ''), 10)], configured);
        }
        return [parseAdcpRelease(value)];
      })
    : bundledReleasesForMajors(
        capConfig?.major_versions?.length ? capConfig.major_versions : [configured.major],
        configured
      );
  if (advertised.some(value => value === undefined)) return undefined;
  return (advertised as ParsedAdcpRelease[]).filter(candidate => compareAdcpRelease(candidate, configured) <= 0);
}

function selectServedAdcpRelease(
  params: Record<string, unknown>,
  capConfig: AdcpCapabilitiesConfig | undefined,
  serverPin: string,
  defaultPin?: string
): ServedAdcpRelease | McpToolResponse {
  const configured = parseAdcpRelease(serverPin);
  if (!configured) {
    return adcpError('VERSION_UNSUPPORTED', {
      message: `Configured AdCP release ${JSON.stringify(serverPin)} is invalid.`,
      details: { supported_versions: buildSupportedVersionsList(capConfig, serverPin) },
    });
  }

  const supported = servedAdcpReleases(capConfig, configured);
  if (!supported) {
    return adcpError('VERSION_UNSUPPORTED', {
      message: 'Seller capabilities contain an invalid supported_versions release.',
      details: { supported_versions: buildSupportedVersionsList(capConfig, serverPin) },
    });
  }
  if (supported.length === 0) {
    return adcpError('VERSION_UNSUPPORTED', {
      message: 'Seller capabilities do not include a release this server can serve.',
      details: { supported_versions: buildSupportedVersionsList(capConfig, serverPin) },
    });
  }

  const requestedVersion = params.adcp_version;
  const requestedMajorRaw = params.adcp_major_version;
  const requestedMajor =
    typeof requestedMajorRaw === 'number'
      ? requestedMajorRaw
      : typeof requestedMajorRaw === 'string'
        ? Number.parseInt(requestedMajorRaw, 10)
        : undefined;
  let selected: ParsedAdcpRelease | undefined;

  if (requestedVersion !== undefined) {
    const requested = parseAdcpRelease(requestedVersion);
    if (!requested) {
      return adcpError('VERSION_UNSUPPORTED', {
        message: `Request carries invalid adcp_version=${JSON.stringify(requestedVersion)}.`,
        details: { supported_versions: buildSupportedVersionsList(capConfig, serverPin) },
      });
    }
    if (requestedMajor !== undefined && Number.isFinite(requestedMajor) && requestedMajor !== requested.major) {
      return adcpError('VERSION_UNSUPPORTED', {
        message:
          `Request carries adcp_version=${JSON.stringify(requestedVersion)} (major ${requested.major}) and ` +
          `adcp_major_version=${JSON.stringify(requestedMajorRaw)}; majors must agree.`,
        details: { supported_versions: buildSupportedVersionsList(capConfig, serverPin) },
      });
    }
    selected = supported
      .filter(candidate =>
        requested.prerelease !== undefined
          ? candidate.major === requested.major &&
            candidate.minor === requested.minor &&
            parseFullAdcpRelease(candidate.exactValue)?.patch === parseFullAdcpRelease(requested.exactValue)?.patch &&
            candidate.prerelease === requested.prerelease
          : candidate.major === requested.major &&
            candidate.prerelease === undefined &&
            compareAdcpRelease(candidate, requested) <= 0
      )
      .sort((left, right) => compareAdcpRelease(right, left))[0];
  } else if (requestedMajor !== undefined && Number.isFinite(requestedMajor)) {
    // A major-only request may be a 3.0 buyer that cannot send
    // `adcp_version`. Select the oldest advertised release in that major so
    // the server never upgrades its wire shape implicitly.
    selected = supported.filter(candidate => candidate.major === requestedMajor).sort(compareAdcpRelease)[0];
  } else {
    // An explicit server default is a ceiling just like an explicit buyer
    // pin. Without one, preserve the historical behavior: select the newest
    // release the seller actually advertises below the configured maximum.
    const parsedDefault = defaultPin === undefined ? undefined : parseAdcpRelease(defaultPin);
    selected = (
      parsedDefault === undefined
        ? supported
        : supported.filter(
            candidate => candidate.major === parsedDefault.major && compareAdcpRelease(candidate, parsedDefault) <= 0
          )
    ).sort((left, right) => compareAdcpRelease(right, left))[0];
  }

  if (!selected) {
    const claim =
      requestedVersion !== undefined
        ? `adcp_version=${JSON.stringify(requestedVersion)}`
        : requestedMajorRaw !== undefined
          ? `adcp_major_version=${JSON.stringify(requestedMajorRaw)} (major ${String(requestedMajor)})`
          : 'no AdCP version';
    return adcpError('VERSION_UNSUPPORTED', {
      message: `Request claims ${claim}; no mutually supported AdCP release is available.`,
      details: { supported_versions: buildSupportedVersionsList(capConfig, serverPin) },
    });
  }

  const validationVersion = selected.value;
  return {
    validationVersion,
    advertisedVersion: selected.exactValue,
    ...(bundleSupportsAdcpVersionField(resolveBundleKey(validationVersion)) && { wireVersion: validationVersion }),
  };
}

// ---------------------------------------------------------------------------
// createAdcpServer
// ---------------------------------------------------------------------------

const ACCOUNT_VIA_RESOURCE_TOOLS = new Set(['refine_proposals', 'decline_proposals']);

function accountRequiredError(toolName: string): McpToolResponse {
  const viaResource = ACCOUNT_VIA_RESOURCE_TOOLS.has(toolName);
  return adcpError('ACCOUNT_REQUIRED', {
    message: `${toolName} requires an account selection, but the request and referenced resources did not identify one`,
    field: viaResource ? 'context_id' : 'account',
    suggestion: viaResource
      ? 'Provide a context_id or proposal reference whose owning account the seller can resolve. On implicit sellers, call sync_accounts first.'
      : 'Use list_accounts and pass an account reference accepted by this tool. On implicit sellers, call sync_accounts first and retry without an inline account_id.',
  });
}

function projectAuthDerivedAccountError(
  err: unknown,
  toolName: string,
  accountIsRequired: boolean
): McpToolResponse | undefined {
  if (isThrownAdcpError(err)) {
    const code = (err.structuredContent as { adcp_error: { code: string } }).adcp_error.code;
    return accountIsRequired && code === 'ACCOUNT_NOT_FOUND' ? accountRequiredError(toolName) : err;
  }
  if (err instanceof AdcpError) {
    return accountIsRequired && err.code === 'ACCOUNT_NOT_FOUND'
      ? accountRequiredError(toolName)
      : projectThrownAdcpError(err);
  }
  return undefined;
}

function isAuthDerivedAccountNotFound(err: unknown): boolean {
  if (isThrownAdcpError(err)) {
    return (err.structuredContent as { adcp_error: { code: string } }).adcp_error.code === 'ACCOUNT_NOT_FOUND';
  }
  return err instanceof AdcpError && err.code === 'ACCOUNT_NOT_FOUND';
}

/**
 * Create an AdCP-compliant MCP server from domain-grouped handler functions.
 *
 * @deprecated New adopters should use `createAdcpServerFromPlatform` from
 * `@adcp/sdk/server` instead. This v5 handler-bag entry point is kept for
 * legacy / mid-migration code; LLM-generated platforms scaffolding from
 * any of the v6 skills should NEVER call this. The v6 path
 * (`createAdcpServerFromPlatform`) wraps this function with: typed
 * specialism interfaces (`SalesPlatform`, `CreativeBuilderPlatform`, etc.),
 * compile-time capability enforcement (`RequiredPlatformsFor<S>`), the
 * `ctx_metadata` round-trip cache for adapter-internal state,
 * auto-hydration of `req.packages[i].product` on createMediaBuy,
 * default `resolveIdempotencyPrincipal` synthesis, capability projection,
 * async-task envelopes, status normalization via `StatusMappers`,
 * multi-tenant routing via `TenantRegistry`, and async task completion
 * webhook delivery. Under AdCP 3.2 synchronous terminal responses remain
 * silent on the task-webhook channel.
 *
 * Reach for `createAdcpServer` directly only when you need fine control
 * over individual handlers, are mid-migration from a v5 codebase, or
 * have custom-shaped tools the platform interface doesn't yet model.
 *
 * @see {@link createAdcpServerFromPlatform} — the canonical v6 entry.
 * @see `@adcp/sdk/server/legacy/v5` — the stable subpath for long-term
 *   v5 pinning. The top-level re-export here may be removed in a
 *   future major; the subpath is the supported home.
 * See `docs/migration-5.x-to-6.x.md`.
 *
 * Before each handler runs, the framework:
 * 1. Validates the request against the tool's Zod schema (MCP SDK)
 * 2. Resolves the account (if the tool has an `account` field and `resolveAccount` is configured)
 *
 * The handler only runs when all preconditions pass. It receives the validated
 * params and a context with the resolved account and state store.
 *
 * `get_adcp_capabilities` is auto-generated from registered tools.
 */
export function createAdcpServer<TAccount = unknown>(config: AdcpServerConfig<TAccount>): AdcpServer {
  if (Boolean(config.identity33) !== isIdentity33SchemaScope())
    return withIdentity33SchemaScope(() => {
      const instance = createAdcpServer(config);
      return config.identity33 ? bindIdentity33SchemaScope(instance) : instance;
    }, Boolean(config.identity33));
  const {
    name,
    version,
    adcpVersion: configuredAdcpVersion,
    defaultAdcpVersion: configuredDefaultAdcpVersion,
    wireVersionAliases: acceptWireVersionAliases = true,
    mcpToolProfile = 'auto',
    requireCompactMutationAccountScope = false,
    strictAccountReferences = false,
    resolveAccount,
    resolveAccountFromAuth,
    resolveSessionKey,
    agentRegistry,
    exposeErrorDetails = process.env.NODE_ENV !== 'production',
    stateStore = DEFAULT_STATE_STORE,
    taskRegistry,
    logger = noopLogger,
    capabilities: configuredCapabilities,
    idempotency: idempotencyConfig,
    resolveIdempotencyPrincipal,
    resolveReportingConsumerId,
    instructions: instructionsOption,
    onInstructionsError = 'skip',
    taskStore,
    taskMessageQueue,
    webhooks,
    signedRequests,
    validation: validationConfig,
    credentialPolicy,
    testController: testControllerBridge,
    responseEnhancer,
    structuredContentTextFallback = 'always',
  } = config;
  const namesNoRelease =
    !configuredCapabilities?.supported_versions?.length && !configuredCapabilities?.major_versions?.length;
  // A host that configures no release serves DEFAULT_ADCP_VERSION and the
  // older releases of its major. Its handlers still read and write the shapes
  // of the SDK's types, which are ADCP_VERSION's.
  const servesDefaultRelease = configuredAdcpVersion === undefined && !config.identity33 && namesNoRelease;
  // `adcpVersion` on a newer major than the default opts into that release. The
  // default's major stays served beside it.
  const optsIntoNewerMajor =
    configuredAdcpVersion !== undefined &&
    namesNoRelease &&
    parseAdcpMajorVersion(configuredAdcpVersion) > parseAdcpMajorVersion(DEFAULT_ADCP_VERSION);
  const capConfig = normalizeListingCapabilityConfig(
    (servesDefaultRelease || optsIntoNewerMajor) && DEFAULT_ADCP_VERSION !== ADCP_VERSION
      ? {
          ...configuredCapabilities,
          major_versions: [
            parseAdcpMajorVersion(DEFAULT_ADCP_VERSION),
            ...(optsIntoNewerMajor ? [parseAdcpMajorVersion(configuredAdcpVersion)] : []),
          ],
        }
      : configuredCapabilities
  );
  if (
    capConfig?.major_versions?.some(major => major < 3) ||
    capConfig?.supported_versions?.some(version => parseAdcpMajorVersion(version) < 3)
  ) {
    throw new ConfigurationError(
      'AdCP 2 reached end of life on 2026-08-01. Server capabilities must advertise AdCP 3 only.',
      'capabilities'
    );
  }
  if (taskRegistry !== undefined && taskRegistry.scopeVersion !== 1) {
    throw new Error(
      'createAdcpServer: taskRegistry.scopeVersion must be 1. Migrate custom registries to the account/principal-scoped TaskRegistry signatures before use.'
    );
  }
  if (!['auto', 'media-buy', 'all'].includes(mcpToolProfile)) {
    throw new Error(
      `createAdcpServer: mcpToolProfile must be "auto", "media-buy", or "all"; got ${JSON.stringify(mcpToolProfile)}`
    );
  }
  if (
    typeof structuredContentTextFallback !== 'function' &&
    !['always', 'never', 'auto'].includes(structuredContentTextFallback)
  ) {
    throw new Error(
      'createAdcpServer: structuredContentTextFallback must be "always", "never", "auto", or a predicate'
    );
  }
  const notificationHandlerConfigured = typeof config.protocol?.syncAgentNotificationConfigs === 'function';
  const notificationCapabilitySupported = capConfig?.capability_changes?.notifications?.supported === true;
  if (notificationHandlerConfigured !== notificationCapabilitySupported) {
    throw new Error(
      'createAdcpServer: syncAgentNotificationConfigs and capabilities.capability_changes.notifications.supported must be enabled together'
    );
  }
  if (notificationHandlerConfigured && typeof config.protocol?.resolveScope !== 'function') {
    throw new Error(
      'createAdcpServer: protocol.resolveScope is required to isolate sync_agent_notification_configs by authenticated caller'
    );
  }
  const principalHandlerConfigured =
    typeof config.protocol?.getPrincipal === 'function' || typeof config.protocol?.syncPrincipal === 'function';
  if (principalHandlerConfigured && typeof config.protocol?.resolvePrincipalScope !== 'function') {
    throw new Error(
      'createAdcpServer: protocol.resolvePrincipalScope is required to isolate principal state by authenticated caller'
    );
  }
  if (
    typeof config.governance?.reportPlanAdjustment === 'function' &&
    typeof config.governance.resolveReportPlanAdjustmentScope !== 'function'
  ) {
    throw new Error(
      'createAdcpServer: governance.resolveReportPlanAdjustmentScope is required to authorize report_plan_adjustment'
    );
  }
  const frameworkInputSchemaFor = (toolName: string) =>
    config.exposeToolSchemas === true
      ? (shallowToolInputHintSchema(toolName) ?? PASSTHROUGH_INPUT_SCHEMA)
      : PASSTHROUGH_INPUT_SCHEMA;
  const mcpAppResources = normalizeMcpAppResources(config.resources);
  const mcpAppResourceUris = new Set<string>(mcpAppResources.map(resource => resource.uri));
  for (const [toolName, tool] of Object.entries(config.customTools ?? {})) {
    const resourceUri = mcpAppResourceUri(tool?._meta as Record<string, unknown> | undefined);
    if (resourceUri === undefined || mcpAppResourceUris.has(resourceUri)) continue;
    const message =
      `[adcp/createAdcpServer] customTools["${toolName}"]._meta.ui.resourceUri references ` +
      `"${resourceUri}", but no matching MCP App resource is configured in resources[].`;
    process.emitWarning(message, { type: 'AdcpServerConfigWarning', code: 'ADCP_MCP_APP_RESOURCE_MISSING' });
    logger.warn(message);
  }

  // One-shot construction-time warn when `testController` is wired without
  // both resolver paths. Account-bearing calls use `resolveAccount`; account-
  // less calls use `resolveAccountFromAuth`. The dispatch gate fails closed
  // when either path cannot produce an account, so make partial resolver
  // wiring diagnosable at construction time.
  //
  // Dual-emit: `process.emitWarning` writes to stderr by default so the
  // signal is visible even when `logger` is the default `noopLogger`
  // (the day-one case where the misconfig is most likely). `logger.warn`
  // also fires so adopters with configured logging pipelines see it in
  // their normal channel. The stable warning `code` lets logging pipelines
  // classify this configuration fault without parsing the message. See
  // `AdcpServerConfig.testController`
  // JSDoc § "Security — trust boundary" and #1784.
  if (testControllerBridge != null && (resolveAccount === undefined || resolveAccountFromAuth === undefined)) {
    const missingResolvers = [
      ...(resolveAccount === undefined ? ['resolveAccount'] : []),
      ...(resolveAccountFromAuth === undefined ? ['resolveAccountFromAuth'] : []),
    ];
    const message =
      `[adcp/createAdcpServer] testController is wired without ${missingResolvers.join(' and ')} — ` +
      'both account-bearing and account-less tools require a trusted resolved sandbox/mock account before seeded fixtures can be merged. Configure both resolver paths. Details: https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/VALIDATE-YOUR-AGENT.md';
    process.emitWarning(message, { type: 'AdcpServerConfigWarning', code: 'ADCP_BRIDGE_NO_RESOLVER' });
    logger.warn(message);
  }

  // Pre-resolve credential-policy patterns once. The patterns config is
  // a stable property of `CredentialPolicyConfig`; pulling it out here
  // keeps the per-call hot path (`scanArgsForCredentials`) free of the
  // string-vs-object discrimination on every dispatch.
  const credentialPolicyPatterns =
    credentialPolicy === undefined || typeof credentialPolicy === 'string' ? undefined : credentialPolicy.patterns;

  // Resolve `adcpVersion` early — the validator-call closures below capture
  // it by reference and would hit a TDZ ReferenceError if any of them ran
  // synchronously during setup. They don't today (`createAdcpServer`
  // registers handlers; the handlers fire on incoming requests after
  // `wrapMcpServer` returns), but the ordering hides a sharp edge for
  // future refactors. Throws `ConfigurationError` on cross-major pins
  // whose schema bundle isn't shipped — see utils/adcp-version-config.ts.
  // Registering a 3.2-only proposal tool is an explicit opt-in to the
  // bundled 3.2 server surface. Keep the SDK-wide client pin unchanged,
  // but make this server instance negotiate and advertise the release it
  // actually serves. An explicit older pin is rejected below.
  const adcpVersion = resolveAdcpVersion(configuredAdcpVersion ?? (config.identity33 ? '3.3' : ADCP_VERSION));
  // Handlers see requests in this release, so 3.3 seller rules key off it.
  if (config.identity33 && parseAdcpMajorVersion(adcpVersion) > 3) {
    // Its draft schemas are overlays on the AdCP 3.3 documents.
    throw new ConfigurationError(
      `createAdcpServer: identity33 is an AdCP 3.3 experiment and cannot serve ${JSON.stringify(adcpVersion)}. ` +
        'Serve AdCP 4 from a separate server without identity33.',
      'adcpVersion'
    );
  }
  const handlerRunsAdcp33 = isAdcpVersionAtLeast(adcpVersion, '3.3.0-beta.0');
  const toolVersionRanges = parseToolVersionRanges(config.toolVersions);
  const toolAvailableForRelease = (toolName: string, release: string): boolean =>
    toolIsAvailableInRelease(toolVersionRanges, toolName, release);
  /** The releases a caller can ask for `toolName` at. */
  const servedReleasesForTool = (toolName: string): string[] => {
    const configured = parseAdcpRelease(adcpVersion);
    return ((configured && servedAdcpReleases(capConfig, configured)) ?? [])
      .map(release => release.value)
      .filter(release => toolAvailableForRelease(toolName, release));
  };
  const movingSupportedVersion = capConfig?.supported_versions?.find(isMovingAdcpPrereleaseFamilyAlias);
  if (movingSupportedVersion) {
    throw new Error(
      `createAdcpServer: capabilities.supported_versions contains moving prerelease-family alias ${JSON.stringify(movingSupportedVersion)}; pin ${JSON.stringify(toReleasePrecisionVersion(ADCP_VERSION))} instead`
    );
  }
  const configuredDefaultVersion =
    configuredDefaultAdcpVersion === undefined
      ? unversionedRequestRelease(capConfig, adcpVersion)
      : resolveAdcpVersion(configuredDefaultAdcpVersion, 'defaultAdcpVersion');
  const maximumRelease = parseAdcpRelease(adcpVersion);
  const requestedDefaultRelease =
    configuredDefaultVersion === undefined ? undefined : parseAdcpRelease(configuredDefaultVersion);
  if (maximumRelease === undefined) {
    throw new ConfigurationError(
      `adcpVersion ${JSON.stringify(adcpVersion)} is not a selectable AdCP release`,
      'adcpVersion'
    );
  }
  if (requestedDefaultRelease !== undefined && compareAdcpRelease(requestedDefaultRelease, maximumRelease) > 0) {
    throw new ConfigurationError(
      `defaultAdcpVersion ${JSON.stringify(configuredDefaultVersion)} must not be newer than ` +
        `adcpVersion ${JSON.stringify(adcpVersion)}`,
      'defaultAdcpVersion'
    );
  }
  const selectedDefault = selectServedAdcpRelease({}, capConfig, adcpVersion, configuredDefaultVersion);
  if (isMcpToolResponse(selectedDefault)) {
    throw new ConfigurationError(
      `defaultAdcpVersion ${JSON.stringify(configuredDefaultVersion)} must be present in ` +
        `capabilities.supported_versions; advertised releases are ` +
        `${JSON.stringify(buildSupportedVersionsList(capConfig, adcpVersion))}`,
      'defaultAdcpVersion'
    );
  }
  if (
    requestedDefaultRelease !== undefined &&
    compareAdcpRelease(parseAdcpRelease(selectedDefault.validationVersion)!, requestedDefaultRelease) !== 0
  ) {
    throw new ConfigurationError(
      `defaultAdcpVersion ${JSON.stringify(configuredDefaultVersion)} must be present in ` +
        `capabilities.supported_versions; advertised releases are ` +
        `${JSON.stringify(buildSupportedVersionsList(capConfig, adcpVersion))}`,
      'defaultAdcpVersion'
    );
  }
  const defaultAdcpVersion =
    configuredDefaultVersion ?? selectedDefault.advertisedVersion ?? selectedDefault.validationVersion;
  // Wire-version aliases this server accepts: those whose target it serves
  // exactly. A prerelease pin never negotiates down, so an alias whose target
  // would be served as an older release stays refused.
  const wireVersionAliases = new Map<string, string>();
  if (acceptWireVersionAliases) {
    for (const [alias, target] of Object.entries(ADCP_WIRE_VERSION_ALIASES)) {
      const served = selectServedAdcpRelease({ adcp_version: target }, capConfig, adcpVersion, defaultAdcpVersion);
      if (!isMcpToolResponse(served) && toReleasePrecisionVersion(served.validationVersion) === target) {
        wireVersionAliases.set(alias, target);
      }
    }
  }
  const proposalRefinementCapabilities = config.proposalNegotiation
    ? defineProposalRefinementCapabilities(config.proposalNegotiation.capabilities)
    : undefined;
  const proposalRelease = parseAdcpRelease(adcpVersion);
  // Proposal negotiation exists from AdCP 3.2 on, including every later
  // major: reject only a pin below 3.2, never a 4.x pin.
  if (
    proposalRefinementCapabilities &&
    (!proposalRelease || proposalRelease.major < 3 || (proposalRelease.major === 3 && proposalRelease.minor < 2))
  ) {
    throw new Error('createAdcpServer: proposalNegotiation requires adcpVersion 3.2 or newer');
  }
  if (proposalRefinementCapabilities && capConfig?.supported_versions?.length) {
    const supportsProposalRelease = capConfig.supported_versions.some(value => {
      const release = parseAdcpRelease(value);
      return (
        release !== undefined &&
        (release.major > 3 || (release.major === 3 && release.minor >= 2)) &&
        proposalRelease !== undefined &&
        compareAdcpRelease(release, proposalRelease) <= 0
      );
    });
    if (!supportsProposalRelease) {
      throw new Error(
        'createAdcpServer: proposalNegotiation requires capabilities.supported_versions to include a served AdCP 3.2 or later release'
      );
    }
  }
  if (
    proposalRefinementCapabilities &&
    !capConfig?.supported_versions?.length &&
    capConfig?.major_versions?.length &&
    !capConfig.major_versions.some(major => major >= 3)
  ) {
    throw new Error(
      'createAdcpServer: proposalNegotiation requires capabilities.major_versions to include AdCP major 3 or later'
    );
  }
  if (proposalRefinementCapabilities && proposalRefinementCapabilities.supported_dimensions === undefined) {
    throw new Error(
      'createAdcpServer: proposalNegotiation.capabilities.supported_dimensions is required when refineProposals is registered'
    );
  }

  // Pre-resolved release-precision identifier the seller echoes for
  // unversioned requests per AdCP 3.1 spec PR `adcontextprotocol/adcp#3493`.
  // Explicitly versioned dispatches replace it with their selected release;
  // `undefined` means the default bundle predates the wire field.
  const protocolBundleKey = resolveBundleKey(adcpVersion);
  // What this server tells callers it can serve; `adcpVersion` stays the shape handlers use.
  const listsNewerThanDefault = [
    ...(capConfig?.supported_versions ?? []),
    ...(capConfig?.major_versions ?? []).map(String),
  ].some(version => parseAdcpMajorVersion(version) > parseAdcpMajorVersion(DEFAULT_ADCP_VERSION));
  const newestServedRelease =
    configuredAdcpVersion === undefined && !listsNewerThanDefault && !config.identity33
      ? DEFAULT_ADCP_VERSION
      : adcpVersion;
  const frameworkToolMeta = { adcp_version: newestServedRelease } as const;
  const servedAdcpVersion = (() => {
    const bundleKey = resolveBundleKey(defaultAdcpVersion);
    return bundleSupportsAdcpVersionField(bundleKey) ? bundleKey : undefined;
  })();
  const protocolTaskRelease = parseAdcpRelease(protocolBundleKey);
  const supportsProtocolTaskTools =
    protocolTaskRelease !== undefined &&
    (protocolTaskRelease.major > 3 || (protocolTaskRelease.major === 3 && protocolTaskRelease.minor >= 1));

  // Tool-name set for two-layer error emission. Computed once at server
  // build from the bundled response schemas: any tool whose top-level
  // `oneOf`/`anyOf` declares an arm with `required: ["errors"]` joins
  // the set, and the dispatcher mirrors `errors[]` ↔ `adcp_error` on
  // the failure path so both spec-mandated layers ride on every
  // failing response. Tools without an Error arm are untouched.
  // RFC: docs/proposals/adcperror-two-layer-emission.md.
  const identityOnboarding = capConfig?.account?.agent_onboarding ?? capConfig?.account?.agentOnboarding;
  if (identityOnboarding) {
    if (!config.identity33) throw new Error('agent_onboarding requires the identity33 experiment');
    validateAgentOnboarding(
      identityOnboarding,
      { sandbox: capConfig?.account?.sandbox, supported_billing: capConfig?.account?.supportedBilling },
      capConfig?.overrides?.experimental_features ?? []
    );
  }
  if (
    signedRequests?.webBotAuth &&
    (!config.identity33 ||
      !(capConfig?.overrides?.request_signing?.profiles ?? capConfig?.request_signing?.profiles)?.includes(
        'web-bot-auth'
      ))
  )
    throw new Error('Web Bot Auth verifier requires identity33 and request_signing.profiles advertisement');
  if (config.webhooks?.signingProfile === 'web-bot-auth')
    throw new Error('Select Web Bot Auth on each trusted webhook registration, not as a server-wide default');
  if (config.webhooks?.webBotAuth && !config.identity33)
    throw new Error('Web Bot Auth webhook signing requires the identity33 experiment');
  if (config.webhooks?.webBotAuth?.key) assertWebBotAuthSigningKey(config.webhooks.webBotAuth.key);

  // Defaults gated on `process.env.NODE_ENV`:
  //   - Production → both sides `'off'` (zero AJV overhead; trust the
  //     handler after its test suite has exercised it).
  //   - Dev/test/CI → BOTH sides `'strict'`. Request validation is now
  //     authoritative on both transports (#909) — we dropped the SDK
  //     Zod from `registerTool` inputSchema, so if our framework validator
  //     doesn't reject malformed payloads they reach the handler
  //     unchecked over A2A. Matching responses' existing `'strict'`
  //     default keeps behavior consistent across the wire in both
  //     directions.
  // Explicit `validation: { requests, responses }` on the config always
  // wins. `process.env.NODE_ENV` matches the convention every other SDK
  // consumer already tunes (Express, React, etc.); containers/CI that
  // want prod-like behavior set NODE_ENV=production before start.
  const isProduction = process.env.NODE_ENV === 'production';
  const requestValidationMode = validationConfig?.requests ?? (isProduction ? 'off' : 'strict');
  const responseValidationMode = validationConfig?.responses ?? (isProduction ? 'off' : 'strict');
  const effectiveRequestValidationMode = (extra: unknown): 'off' | 'warn' | 'strict' =>
    (extra as { enforceRequestSchema?: unknown } | undefined)?.enforceRequestSchema === true
      ? 'strict'
      : requestValidationMode;

  // Split the `idempotency` config field into "the active store" and
  // "explicitly opted out" so existing call sites keep working with a
  // single nullable variable while the disabled-mode branches stay
  // surgical. `idempotencyDisabled` gates: schema-level missing-key
  // tolerance, the missing-store guardrail log, the capability
  // declaration shift to `IdempotencyUnsupported`, and the runtime
  // production check below.
  const idempotencyDisabled = idempotencyConfig === 'disabled';
  const idempotency: IdempotencyStore | undefined = idempotencyDisabled ? undefined : idempotencyConfig;
  if (
    idempotency &&
    (!Number.isSafeInteger(idempotency.ttlSeconds) || idempotency.ttlSeconds < 3600 || idempotency.ttlSeconds > 604800)
  ) {
    throw new TypeError('createAdcpServer: idempotency.ttlSeconds must be a safe integer between 3600 and 604800.');
  }
  if (idempotency && typeof idempotency.renew !== 'function') {
    throw new TypeError(
      'createAdcpServer: idempotency.renew is required so long-running mutation handlers cannot outlive their owner claim.'
    );
  }
  if (idempotencyDisabled) {
    // Allowlist gate. The earlier draft refused the flag only when
    // NODE_ENV === 'production', which is a footgun: NODE_ENV defaults to
    // unset in raw Lambda, custom containers, and many K8s deployments,
    // so the strict equality returned `false` in exactly the
    // hard-to-debug environments where disabled mode is most dangerous.
    // Inverted to an allowlist of dev/test environments; any other value
    // (unset, 'production', 'staging', 'qa', custom names) requires the
    // operator to explicitly acknowledge the risk via
    // `ADCP_IDEMPOTENCY_DISABLED_ACK=1`. Hard to set by accident, makes
    // the choice deliberate, and turns a missing-NODE_ENV config into a
    // startup crash instead of a silent money-flow incident on retry.
    const env = process.env.NODE_ENV;
    const acknowledged = process.env.ADCP_IDEMPOTENCY_DISABLED_ACK === '1';
    const isAllowlistedDevEnv = env === 'test' || env === 'development';
    if (!isAllowlistedDevEnv && !acknowledged) {
      throw new Error(
        "createAdcpServer: idempotency: 'disabled' refuses to start with NODE_ENV=" +
          (env === undefined ? '<unset>' : JSON.stringify(env)) +
          '. Disabled mode skips replay enforcement and silently double-executes mutating handlers on retry, ' +
          'so the SDK only allows it under NODE_ENV=test or NODE_ENV=development by default. ' +
          'Either: (a) wire a real store via `createIdempotencyStore({ backend, ttlSeconds })`, ' +
          '(b) set NODE_ENV=test or NODE_ENV=development if this is a dev-only environment, or ' +
          '(c) set ADCP_IDEMPOTENCY_DISABLED_ACK=1 to explicitly acknowledge the risk for non-standard environments.'
      );
    }
    logger.warn(
      "createAdcpServer: idempotency: 'disabled' is set. Mutating requests will not be replay-checked and " +
        '`get_adcp_capabilities` will declare `idempotency.supported: false`. Use only in non-production test fleets.'
    );
  }

  // Production gate on the default in-memory `stateStore`. Mirrors
  // `buildDefaultTaskRegistry` policy in `from-platform.ts` and the
  // `idempotency: 'disabled'` allowlist above: the module-singleton
  // default is correct for dev and single-tenant agents, but
  // multi-tenant production deployments that mint one
  // `createAdcpServer` per resolved tenant would silently share state
  // across tenants. Refuse outside `{NODE_ENV=test, NODE_ENV=development}`
  // unless the adopter sets `ADCP_DECISIONING_ALLOW_INMEMORY_STATE=1` as
  // an explicit ops escape hatch. v6.0 shipped this as a one-time warn;
  // 6.0.1 promotes it to a hard refusal so the production footgun closes
  // before any adopter trips on it.
  //
  // Ordered AFTER the idempotency-disabled gate so adopters who hit
  // both surface the higher-severity error (idempotency-disabled
  // double-executes mutations on retry; state-store sharing leaks
  // tenant data — both bad, idempotency goes first because the
  // recovery is "wire a store" while state-store recovery is "pass
  // your own").
  if (stateStore === DEFAULT_STATE_STORE) {
    const env = process.env.NODE_ENV;
    const safe = env === 'test' || env === 'development';
    const ack = process.env.ADCP_DECISIONING_ALLOW_INMEMORY_STATE === '1';
    if (!safe && !ack) {
      throw new Error(
        'createAdcpServer: in-memory state store refused outside ' +
          '{NODE_ENV=test, NODE_ENV=development}. The default ' +
          '`InMemoryStateStore` is a process-shared module singleton — ' +
          'single-tenant agents get the documented `ctx.store` cross-request ' +
          'persistence, but multi-tenant deployments would silently share ' +
          'state across resolved tenants. Pick one of:\n' +
          '  1. (Recommended) Pass `stateStore: new PostgresStateStore({ pool })` ' +
          'to keep state across restarts AND partition across tenants. See ' +
          '`@adcp/sdk/server` for the migration helper.\n' +
          '  2. Pass `stateStore: new InMemoryStateStore()` explicitly if you ' +
          'accept that state is per-process and shared across all resolved ' +
          'tenants. Single-tenant agents only.\n' +
          '  3. ADCP_DECISIONING_ALLOW_INMEMORY_STATE=1 env flag is the ops ' +
          'escape hatch (same effect as #2 but config-only); prefer #2 in ' +
          'adopter code so the choice is visible at the call site.'
      );
    }
  }

  // Enforce that the verifier config has a buyer-visible discovery surface.
  // When `signedRequests` is set but neither the deprecated `signed-requests`
  // specialism claim NOR `capabilities.request_signing.supported: true` is
  // declared, buyers can't discover the signing requirement from
  // `get_adcp_capabilities` — they won't sign, the verifier rejects every
  // mutating call, and the agent is dead on arrival. Two discovery surfaces
  // are accepted:
  //
  // - **3.1+ canonical (recommended):** `capabilities.request_signing.supported: true`.
  //   The universal signed_requests storyboard runs on this signal alone and
  //   the runner emits `request_signing_required_in_4_0` notices for buyers.
  // - **Back-compat:** `specialisms: ['signed-requests']`. The 3.0-era enum
  //   is preserved through the AdCP 4.0 deprecation cycle (adcp#3075). The
  //   runner emits `signed_requests_specialism_deprecated` notice when this
  //   path is taken (adcp-client#2082, adcp#4796).
  //
  // The opposite direction — advertising signing without a `signedRequests`
  // config — is only wrong when the agent also doesn't wire a verifier via
  // `serve({ preTransport })`. Legacy servers that hand-build the middleware
  // fall into this case and are still conformant. We log a loud error so
  // operators notice (matching the idempotency guardrail precedent) but
  // don't throw, leaving the manual path working.
  const specialismsClaimed = capConfig?.specialisms ?? [];
  const claimsSignedRequests = specialismsClaimed.includes('signed-requests');
  const declaresRequestSigningCapability = capConfig?.request_signing?.supported === true;
  if (signedRequests && !claimsSignedRequests && !declaresRequestSigningCapability) {
    throw new Error(
      'createAdcpServer: `signedRequests` is configured but neither ' +
        '`capabilities.request_signing.supported: true` nor `capabilities.specialisms: ["signed-requests"]` is declared. ' +
        'Buyers discover the signing requirement from get_adcp_capabilities — ' +
        'set `capabilities.request_signing = { supported: true, ... }` (canonical 3.1+ form, recommended) ' +
        'or claim the deprecated `signed-requests` specialism (back-compat). ' +
        "Omitting both surfaces means buyers won't sign their requests."
    );
  }
  if (claimsSignedRequests && !signedRequests) {
    logger.error(
      'createAdcpServer: `capabilities.specialisms` claims "signed-requests" but no `signedRequests` config was provided. ' +
        'Either pass `signedRequests: { jwks, replayStore, revocationStore }` to auto-wire the verifier, or ensure you wire ' +
        'one manually via `serve({ preTransport })`. Claiming the specialism without verifying signatures is a spec violation.'
    );
  }
  // The specialism is only meaningful when `capabilities.request_signing.supported`
  // is true — the compliance storyboard treats a missing or false `supported`
  // flag as "not opted in" and silently skips the whole conformance run. Claim
  // + supported:false is the worst failure mode: the claim advertises
  // signature enforcement while the capability block tells buyers the agent
  // doesn't verify. Fail fast so the mismatch is caught at construction.
  if (claimsSignedRequests && capConfig?.request_signing?.supported !== true) {
    throw new Error(
      'createAdcpServer: `capabilities.specialisms` claims "signed-requests" but `capabilities.request_signing.supported` is not true. ' +
        'Set `capabilities.request_signing = { supported: true, ... }` — the compliance storyboard skips conformance entirely when ' +
        '`supported` is falsy, and buyers cannot discover the signing requirement without the capability block.'
    );
  }

  // Cross-domain specialism declaration check. When a domain handler group
  // is wired, `capabilities.specialisms` SHOULD include at least one of that
  // domain's specialisms — otherwise the conformance runner grades the agent
  // as "No applicable tracks found for this agent" silently, even when every
  // tool works. The matrix v18 run (issue #785) had this drift class account
  // for ~30% of "agent built every tool but storyboard reports no applicable
  // tracks" cases.
  //
  // Logged via `logger.error` (matching the idempotency-disabled precedent)
  // rather than thrown because middleware-only test harnesses legitimately
  // wire handlers without declaring specialisms — production agents will see
  // the warning and conformance fail loudly, but tests stay passing.
  //
  // mediaBuy is intentionally excluded — its specialism choices
  // (sales-non-guaranteed vs sales-guaranteed vs sales-broadcast-tv vs
  // sales-social etc.) are commercially significant and an agent wiring
  // `mediaBuy.getProducts` may legitimately defer the specialism
  // declaration to a follow-up. The skill examples in build-seller-agent
  // already cover the right declaration; the runtime guardrail floor is
  // set at "if you wire creative/signals/brand/governance handlers,
  // you SHOULD claim a specialism."
  //
  // governance is intentionally COARSE: any governance specialism
  // satisfies the check even though individual handlers map to specific
  // specialisms (createPropertyList → property-lists, calibrateContent →
  // content-standards, etc.). Per-handler-subgroup mapping is a
  // follow-up; the coarse rule catches the drift class (governance
  // handlers wired, no claim at all) without false-positives on
  // legitimate cross-cutting reads (e.g., a sales agent that calls
  // getPropertyList for read-only joins and claims its sales specialism).
  const isWired = (handlers: Record<string, unknown> | undefined): boolean => {
    // Filter to function-valued keys so `{ listCreativeFormats: undefined }`
    // (a key set to undefined, e.g. via `{ ...maybeHandlers }` spread) is
    // treated as not wired. `Object.keys` would otherwise count the key.
    if (!handlers) return false;
    return Object.values(handlers).some(v => typeof v === 'function');
  };

  const DOMAIN_SPECIALISM_REQUIREMENTS = [
    {
      domain: 'creative' as const,
      wired: isWired(config.creative as Record<string, unknown> | undefined),
      specialisms: ['creative-ad-server', 'creative-generative', 'creative-template', 'creative-transformers'] as const,
    },
    {
      domain: 'signals' as const,
      wired: isWired(config.signals as Record<string, unknown> | undefined),
      specialisms: ['signal-marketplace', 'signal-owned'] as const,
    },
    {
      domain: 'brandRights' as const,
      wired: isWired(config.brandRights as Record<string, unknown> | undefined),
      specialisms: ['brand-rights'] as const,
    },
    {
      domain: 'governance' as const,
      wired: isWired(config.governance as Record<string, unknown> | undefined),
      specialisms: [
        'governance-spend-authority',
        'governance-delivery-monitor',
        'property-lists',
        'collection-lists',
        'content-standards',
      ] as const,
    },
  ];

  for (const req of DOMAIN_SPECIALISM_REQUIREMENTS) {
    if (!req.wired) continue;
    const claimedFromDomain = req.specialisms.filter(s => (specialismsClaimed as readonly string[]).includes(s));
    if (claimedFromDomain.length === 0) {
      logger.error(
        `createAdcpServer: ${req.domain} handlers are wired but capabilities.specialisms ` +
          `does not include any ${req.domain} specialism. Add at least one of ` +
          `${req.specialisms.map(s => `'${s}'`).join(', ')} to capabilities.specialisms — ` +
          `without it, the conformance runner reports "No applicable tracks found" and ` +
          `the agent grades as failing despite working tools.`
      );
    }
  }

  // Instantiate the emitter once — handler contexts expose its `emit`
  // bound method so per-request code calls `ctx.emitWebhook(...)` without
  // knowing about the emitter's construction or options.
  const configuredWebhookStore = webhooks?.deliveryStore ?? webhooks?.idempotencyKeyStore;
  if (
    webhooks &&
    process.env.NODE_ENV !== 'test' &&
    process.env.NODE_ENV !== 'development' &&
    configuredWebhookStore?.durability !== 'durable'
  ) {
    throw new Error(
      'createAdcpServer: production webhook emission requires a durable WebhookDeliveryStore. ' +
        'The store atomically retains each delivery key, canonical payload fingerprint, and first-attempt time ' +
        'through the advertised retry horizon. Pass the shared store as webhooks.deliveryStore; ' +
        'memoryWebhookDeliveryStore() is for development and tests only.'
    );
  }
  if (
    webhooks &&
    process.env.NODE_ENV !== 'test' &&
    process.env.NODE_ENV !== 'development' &&
    webhooks.deliveryRecovery?.durability !== 'durable'
  ) {
    throw new Error(
      'createAdcpServer: production webhook emission requires durable deliveryRecovery. ' +
        'Checkpoint the exact destination, payload/timestamp, authentication reference, and retry policy before ' +
        'the first attempt, then recover unsettled deliveries after restart.'
    );
  }
  const webhookEmitter = webhooks
    ? createWebhookEmitter({
        ...webhooks,
        publisherScope: webhooks.publisherScope ?? name,
        // Intentionally unbound until handler dispatch derives trusted scope.
        tenantScope: undefined,
      })
    : undefined;
  const configuredWebhookTenantScope = webhooks?.tenantScope;
  const configuredWebhookEmitter =
    webhookEmitter && configuredWebhookTenantScope !== undefined
      ? webhookEmitter.forTenantScope(configuredWebhookTenantScope)
      : webhookEmitter;

  // Resolve `instructions` — sync function form is evaluated at construction.
  // Under `serve({ reuseAgent: false })` (the default) the factory runs
  // per HTTP request, so the function fires per session. Under
  // `reuseAgent: true` the function would fire once and never again —
  // `serve()` refuses that combination via `ADCP_INSTRUCTIONS_FN`.
  // Async function form: a Promise return is stored here; resolution is
  // deferred to the MCP `initialize` handler via `wrapInitializeHandler`.
  const instructionsIsFn = typeof instructionsOption === 'function';
  let resolvedInstructions: string | undefined;
  let pendingInstructions: Promise<string | undefined> | undefined;
  let resolveInstructionsForTransport: (() => Promise<string | undefined>) | undefined;
  if (typeof instructionsOption === 'string') {
    resolvedInstructions = instructionsOption;
  } else if (instructionsIsFn) {
    try {
      const result = (instructionsOption as (ctx: SessionContext) => string | undefined | Promise<string | undefined>)(
        {}
      );
      // Promise detection — must guard for null + non-object before reading
      // `.then`, otherwise `typeof null.then` throws TypeError and the user
      // sees a confusing framework-internal stack instead of their own bug.
      const isThenable =
        result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function';
      if (isThenable) {
        // Async return: store the running Promise; resolution happens in the
        // wrapInitializeHandler block below, just before the MCP response.
        pendingInstructions = Promise.resolve(result as Promise<string | undefined>);
        // Mark eager rejection as observed immediately. The original promise
        // remains rejected and is awaited by the transport resolver later,
        // where onInstructionsError decides fail vs skip. Without this
        // observer, stateless modern tool requests that never run discovery
        // could surface an unhandled rejection from an async instructions fn.
        void pendingInstructions.catch(() => {});
      } else {
        // Reject non-string non-undefined sync returns instead of silently coercing
        // (`String({})` → "[object Object]" would ship as instructions otherwise).
        // The TS signature constrains return to `string | undefined`; this catches
        // `as any` escapees and untyped JS callers.
        if (result !== undefined && typeof result !== 'string') {
          throw new Error(
            `function-form \`instructions\` must return string | undefined, got ${result === null ? 'null' : typeof result}. ` +
              `Return a string for the prose, or undefined for "no instructions on this session."`
          );
        }
        resolvedInstructions = result;
      }
    } catch (err) {
      if (onInstructionsError === 'fail') {
        throw err;
      }
      // 'skip' — log server-side, surface no instructions to MCP `initialize`.
      logger.warn('[adcp/createAdcpServer] instructions() threw; skipping (onInstructionsError: "skip")', {
        error: err instanceof Error ? err.message : String(err),
      });
      resolvedInstructions = undefined;
    }
  } else {
    resolvedInstructions = undefined;
  }

  const mcpTaskStore = taskStore ?? new InMemoryTaskStore();
  const server = createTaskCapableServer(name, version, {
    taskStore: mcpTaskStore,
    taskMessageQueue,
    instructions: resolvedInstructions,
  });
  if (wireVersionAliases.size > 0) installWireVersionAliases(server, wireVersionAliases);
  installListingRenameBridge(server, defaultAdcpVersion, (tool, release, renames) =>
    reportListingRename(tool, 'request', release, renames, listingVocabularyForRelease(release))
  );

  // The release a framework error is stamped with when the request selected
  // none, matching the spec-tool dispatcher.
  const defaultErrorRelease: ServedAdcpRelease = {
    validationVersion: selectedDefault.validationVersion,
    ...(servedAdcpVersion !== undefined && { wireVersion: servedAdcpVersion }),
  };
  // Give a framework-built rejection on an auxiliary path the envelope fields
  // spec-tool errors get: status, the caller's context, the served release.
  // Without `release`, the release is selected from `rejection.releaseArgs`.
  const finishFrameworkRejection = (
    toolName: string,
    response: McpToolResponse,
    rejection: DeclaredInputRejection,
    release?: ServedAdcpRelease
  ): McpToolResponse => {
    let served = release;
    if (served === undefined) {
      const releaseArgs = isPlainObject(rejection.releaseArgs) ? rejection.releaseArgs : {};
      const selected = selectServedAdcpRelease(releaseArgs, capConfig, adcpVersion, defaultAdcpVersion);
      served = isMcpToolResponse(selected) ? defaultErrorRelease : selected;
    }
    response = downgradeResponseErrors(response, toolName, served.validationVersion);
    injectEnvelopeStatusIntoResponse(response, toolName, served.validationVersion);
    injectContextIntoResponse(response, rejection.context);
    injectVersionIntoResponse(response, served.wireVersion);
    return response;
  };
  // The comply_test_controller helpers register after this returns, outside
  // the spec-tool dispatcher. Serve them at the caller's release all the same:
  // refuse a pin this server cannot serve before the controller runs, convert
  // its response down to the served release, and echo that release (DR-0024,
  // adcp-client#3769).
  const serveAtSelectedRelease: DeclaredToolReleaseServer = async (toolName, call, run) => {
    const releaseArgs = isPlainObject(call.releaseArgs) ? call.releaseArgs : {};
    const selected = selectServedAdcpRelease(releaseArgs, capConfig, adcpVersion, defaultAdcpVersion);
    if (isMcpToolResponse(selected)) return finishFrameworkRejection(toolName, selected, call, defaultErrorRelease);
    const produced = await run();
    const structured = produced.structuredContent;
    // A framework rejection was already finished at this release.
    if (!isPlainObject(structured) || 'adcp_error' in structured) return produced;
    // Copy before stamping per-call fields: a store may return a cached body.
    const response = cloneFormattedResponse(produced);
    if (translationSteps(adcpVersion, selected.validationVersion).length > 0) {
      const downgraded = downgradeResponse(toolName, structured, {
        fromVersion: adcpVersion,
        toVersion: selected.validationVersion,
      });
      if (downgraded.data !== structured) {
        const mirrors = contentTextMirrorsStructuredContent(response, structured);
        response.structuredContent = downgraded.data;
        syncContentJsonText(response, downgraded.data, mirrors);
      }
      if (downgraded.drifts.length > 0) {
        reportVersionTranslation({
          tool: toolName,
          direction: 'response',
          fromVersion: adcpVersion,
          toVersion: selected.validationVersion,
          drifts: downgraded.drifts,
        });
      }
      // A value the served release cannot express (a 3.3-only enum value such
      // as `forced.arm: 'unable'`) is dropped, which leaves a body that release
      // rejects. Refuse rather than answer with a malformed success.
      if (
        validateResponse(toolName, structured, adcpVersion).valid &&
        !validateResponse(toolName, response.structuredContent, selected.validationVersion).valid
      ) {
        return finishFrameworkRejection(
          toolName,
          adcpError('VERSION_UNSUPPORTED', {
            message: `The ${toolName} result cannot be expressed in AdCP ${selected.validationVersion}; call it at a release that defines it.`,
            details: { supported_versions: buildSupportedVersionsList(capConfig, adcpVersion) },
          }),
          call,
          selected
        );
      }
    }
    injectVersionIntoResponse(response, selected.wireVersion);
    return response;
  };
  // Tools that declare a zod input schema (customTools, tasks_get, and the
  // comply_test_controller helpers registered after this returns) validate it
  // at the AdCP layer, and their rejections are finished the same way.
  configureDeclaredInputErrors(server, {
    exposeSchemaPath: exposeErrorDetails,
    finalize: (toolName, response, rejection) => finishFrameworkRejection(toolName, response, rejection),
    serveAtRelease: serveAtSelectedRelease,
  });

  // The v1 SDK server remains the canonical legacy path. The modern adapter
  // separately mirrors these validated definitions onto every per-request
  // MCP v2 server reconstruction.
  for (const resource of mcpAppResources) {
    registerMcpAppResource(server as unknown as Parameters<typeof registerMcpAppResource>[0], resource, (async (
      uri,
      extra
    ) =>
      readMcpAppResource(resource, uri, {
        signal: (extra as unknown as { signal: AbortSignal }).signal,
      })) as Parameters<typeof registerMcpAppResource>[2]);
  }

  // Wire async instructions resolution into the MCP `initialize` handler.
  // The function returned a Promise at construction time; await it here
  // (just before the initialize response) so the resolved string is included
  // in the MCP handshake without making createAdcpServer itself async.
  if (pendingInstructions !== undefined) {
    const pending = pendingInstructions;
    let resolvedOnce: Promise<string | undefined> | undefined;
    resolveInstructionsForTransport = () => {
      resolvedOnce ??= (async () => {
        try {
          const resolved = await pending;
          if (resolved !== undefined && typeof resolved !== 'string') {
            throw new Error(
              `function-form \`instructions\` resolved to ${typeof resolved}, expected string | undefined. ` +
                `Return a string for the prose, or undefined for "no instructions on this session."`
            );
          }
          setSdkServerInstructions(server, resolved);
          return resolved;
        } catch (err) {
          if (onInstructionsError === 'fail') throw err;
          logger.warn('[adcp/createAdcpServer] async instructions threw; skipping (onInstructionsError: "skip")', {
            error: err instanceof Error ? err.message : String(err),
          });
          return undefined;
        }
      })();
      return resolvedOnce;
    };
    wrapInitializeHandler(server, async (origHandler, req, extra) => {
      await resolveInstructionsForTransport?.();
      return origHandler(req, extra);
    });
  }

  const registeredToolNames = new Set<string>();
  let warnedAboutOptionalReplayWithoutIdempotency = false;

  const applyResponseEnhancer = (
    response: McpToolResponse,
    toolName: string,
    servedVersion: string
  ): McpToolResponse => {
    responseEnhancer?.(response, Object.freeze({ toolName, servedAdcpVersion: servedVersion }));
    return response;
  };

  const requestServedRelease = (params: Record<string, unknown>): ServedAdcpRelease | undefined => {
    const selected = selectServedAdcpRelease(params, capConfig, adcpVersion, defaultAdcpVersion);
    return isMcpToolResponse(selected) ? undefined : selected;
  };

  /**
   * A task's stored result is in the server's release. Convert it down by its
   * task type for a buyer polling `get_task_status` (or `tasks_get`) on an
   * older release. A failed or rejected task's result is converted too: its
   * `errors[]` go through `core/error.json`, which covers a task type whose
   * schema has no Error arm, as does the failed task's `error` summary.
   *
   * A completed task whose drafts this buyer's release cannot carry reads as
   * failed. `stored` is the task's result when the poll does not ask for it,
   * so that both kinds of poll say the same.
   */
  const downgradeTaskStatusResult = (
    toolName: string,
    response: McpToolResponse,
    servedVersion: string,
    stored: unknown
  ): McpToolResponse => {
    if (toolName !== 'get_task_status' && toolName !== 'tasks_get') return response;
    if (response.isError === true) return response;
    if (translationSteps(adcpVersion, servedVersion).length === 0 && !isAdcp4OrLater(servedVersion)) return response;
    const body = response.structuredContent as Record<string, unknown> | undefined;
    if (!body || typeof body.task_type !== 'string') return response;
    const range = { fromVersion: adcpVersion, toVersion: servedVersion };
    const drifts: VersionDrift[] = [];
    const changes: Record<string, unknown> = {};
    if (body.result && typeof body.result === 'object') {
      const converted = projectTaskResultForRelease(body.task_type, body.result, range, {
        status: String(body.status),
        servedReleases: servedReleasesForTool(body.task_type),
      });
      drifts.push(...converted.drifts);
      if (converted.data !== body.result) changes.result = converted.data;
      if (converted.refused) Object.assign(changes, { status: 'failed', error: converted.refused });
    } else {
      const refused = unreadableTaskResult(body.task_type, String(body.status), stored, servedVersion);
      if (refused) Object.assign(changes, { status: 'failed', error: refused });
    }
    if (changes.error === undefined && isPlainObject(body.error)) {
      const converted = convertErrorToRelease(body.task_type, body.error, range);
      drifts.push(...converted.drifts);
      if (converted.data !== body.error) changes.error = converted.data;
    }
    if (drifts.length > 0) {
      reportVersionTranslation({
        tool: body.task_type,
        direction: 'response',
        fromVersion: adcpVersion,
        toVersion: servedVersion,
        drifts,
      });
    }
    if (Object.keys(changes).length === 0) return response;
    const mirrors = contentTextMirrorsStructuredContent(response, body);
    const next = cloneFormattedResponse(response);
    const nextBody = { ...(next.structuredContent as Record<string, unknown>), ...changes };
    next.structuredContent = nextBody;
    syncContentJsonText(next, nextBody, mirrors);
    if (toolName === 'tasks_get' && changes.status !== undefined) {
      next.content = [{ type: 'text', text: `Task ${String(body.task_id)} status: ${String(changes.status)}` }];
    }
    return next;
  };

  /** Whether a task's result has to be converted to know how the task reads at `servedVersion`. */
  const mayReadAsFailed = (taskType: string, status: string, servedVersion: string): boolean =>
    status === 'completed' && DRAFT_TOOLS.has(taskType) && mayWithholdTerms(taskType, adcpVersion, servedVersion);

  /**
   * Why a completed task reads as failed at `servedVersion`: it made drafts and
   * that release can carry none of them. `undefined` for any other task.
   */
  const unreadableTaskResult = (
    taskType: string,
    status: string,
    result: unknown,
    servedVersion: string
  ): WithheldNotice | undefined => {
    if (!mayReadAsFailed(taskType, status, servedVersion) || !result || typeof result !== 'object') return undefined;
    return projectTaskResultForRelease(
      taskType,
      result,
      { fromVersion: adcpVersion, toVersion: servedVersion },
      { status, servedReleases: servedReleasesForTool(taskType) }
    ).refused;
  };

  /**
   * Whether `unreadableTaskResult` applies to a listed task. A finished task's
   * answer never changes, so the last ones are kept for the next page or list.
   */
  const unreadableTasks = new Map<string, boolean>();
  const readsAsFailed = (task: TaskRecord, servedVersion: string): boolean => {
    const type = readRegistryTaskType(task);
    if (type === undefined || !mayReadAsFailed(type, task.status, servedVersion)) return false;
    const key = JSON.stringify([servedVersion, task.accountId, task.ownerScope, task.taskId, task.updatedAt]);
    let unreadable = unreadableTasks.get(key);
    if (unreadable === undefined) {
      unreadable = unreadableTaskResult(type, task.status, task.result, servedVersion) !== undefined;
      if (unreadableTasks.size >= 10_000) unreadableTasks.delete(unreadableTasks.keys().next().value!);
      unreadableTasks.set(key, unreadable);
    }
    return unreadable;
  };

  /**
   * Report a listing rename (adcontextprotocol/adcp#9543) through the same
   * channel as other version translations. `release` is the release whose
   * names the payload was rewritten into. Only called when something moved.
   */
  const reportListingRename = (
    tool: string,
    direction: 'request' | 'response',
    release: string,
    renames: ListingRenameReport,
    to: 'legacy' | 'listed'
  ): void => {
    const drift = listingRenameDrift(renames, to);
    if (!drift) return;
    const event: AdcpVersionTranslationEvent = {
      tool,
      direction,
      fromVersion: drift.fromVersion,
      toVersion: release,
      drifts: [drift],
    };
    logger.debug(`Renamed ${tool} ${direction} listing fields to AdCP ${release} names`, {
      tool,
      drifts: event.drifts,
    });
    reportVersionTranslation(event);
  };

  const reportVersionTranslation = (event: AdcpVersionTranslationEvent): void => {
    if (!config.onVersionTranslation) return;
    try {
      config.onVersionTranslation(event);
    } catch (err) {
      logger.warn('onVersionTranslation callback threw', {
        tool: event.tool,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  /**
   * Convert a response's errors (`adcp_error` and `errors[]`) from the server's
   * release down to the served release. Every finishing seam runs this, so a
   * framework-built error (validation, version, idempotency, account) and a
   * handler's error reach an older buyer in that buyer's error shape. A
   * changed response is a copy: a handler may return a cached error object.
   */
  const downgradeResponseErrors = (
    response: McpToolResponse,
    toolName: string,
    servedVersion: string
  ): McpToolResponse => {
    const body = response.structuredContent as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object') return response;
    if (translationSteps(adcpVersion, servedVersion).length === 0) return response;
    const projected = projectErrorsForRelease(body, { toolName, fromVersion: adcpVersion, toVersion: servedVersion });
    if (projected.drifts.length > 0) {
      reportVersionTranslation({
        tool: toolName,
        direction: 'response',
        fromVersion: adcpVersion,
        toVersion: servedVersion,
        drifts: projected.drifts,
      });
    }
    if (projected.data === body) return response;
    const mirrors = contentTextMirrorsStructuredContent(response, body);
    const next = cloneFormattedResponse(response);
    next.structuredContent = projected.data;
    syncContentJsonText(next, projected.data, mirrors);
    return next;
  };

  // A release defines a tool when its request schema for the tool compiles.
  // A release whose schema data cannot be resolved defines no tool. This holds
  // for `refine_proposals` too: it registers a shallow MCP input shape, but its
  // request schema exists only from 3.2, so 3.0 and 3.1 refuse it (#3599).
  const releaseDefinesTool = (toolName: string, release: ServedAdcpRelease): boolean => {
    try {
      return definesToolRequest(toolName, release.validationVersion);
    } catch {
      return false;
    }
  };

  const finalizeProtocolTaskToolResponse = (
    toolName: 'get_task_status' | 'list_tasks',
    params: Record<string, unknown>,
    response: McpToolResponse,
    opts: { echoContext?: boolean } = {}
  ): McpToolResponse => {
    const release = requestServedRelease(params) ?? {
      validationVersion: selectedDefault.validationVersion,
      ...(servedAdcpVersion !== undefined && { wireVersion: servedAdcpVersion }),
    };
    const stored = storedTaskResultOf(response);
    sanitizeAdcpErrorEnvelope(response);
    response = downgradeResponseErrors(response, toolName, release.validationVersion);
    enrichErrorTwoLayer(response, toolName, release.validationVersion);
    // A failed or rejected task's poll is error-classified by its status, and
    // its result still needs the served release's shape.
    response = downgradeTaskStatusResult(toolName, response, release.validationVersion, stored);
    if (!isErrorResponse(response)) {
      normalizeMediaBuyStatusCollision(response, toolName, release.validationVersion);
      injectEnvelopeStatusIntoResponse(response, toolName, release.validationVersion);
      const validationError = protocolTaskResponseValidationError(toolName, response, params);
      if (validationError) return finalizeProtocolTaskToolResponse(toolName, params, validationError, opts);
    }
    if (opts.echoContext !== false) injectContextIntoResponse(response, params.context);
    injectVersionIntoResponse(response, release.wireVersion);
    return applyResponseEnhancer(response, toolName, release.validationVersion);
  };

  const unsupportedVersionResponse = (
    toolName: 'get_task_status' | 'list_tasks',
    params: Record<string, unknown>
  ): McpToolResponse | undefined => {
    const selected = selectServedAdcpRelease(params, capConfig, adcpVersion, defaultAdcpVersion);
    if (isMcpToolResponse(selected)) return selected;
    const defined = releaseDefinesTool(toolName, selected);
    if (!defined || !toolAvailableForRelease(toolName, selected.validationVersion)) {
      return adcpError('VERSION_UNSUPPORTED', {
        message: `${toolName} is ${defined ? 'not available' : 'not defined'} in the selected AdCP release ${selected.validationVersion}.`,
        details: { supported_versions: supportedVersionsForTool(toolName, toolVersionRanges, capConfig, adcpVersion) },
      });
    }
    return undefined;
  };

  const protocolTaskAccountExtensionIssues = (params: Record<string, unknown>): ValidationIssue[] => {
    if (params.account === undefined) return [];
    const parsed = AccountReferenceSchema.safeParse(params.account);
    if (parsed.success) return [];
    return [
      {
        pointer: '/account',
        message: 'must be a valid AccountReference',
        keyword: 'oneOf',
        schemaPath: '#/properties/account',
      },
    ];
  };

  const protocolTaskRequestValidationError = (
    toolName: 'get_task_status' | 'list_tasks',
    params: Record<string, unknown>,
    extra?: unknown
  ): McpToolResponse | undefined => {
    const validationMode = effectiveRequestValidationMode(extra);
    const accountIssues = protocolTaskAccountExtensionIssues(params);
    const outcome =
      validationMode === 'off'
        ? ({ valid: true, issues: [], schemaId: undefined } as const)
        : validateRequest(toolName, params, requestServedRelease(params)?.validationVersion ?? adcpVersion);
    // Account-extension errors force rejection even in warn mode. Keep that
    // reason first when serialized diagnostics reach their cap.
    const issues = [...accountIssues, ...(outcome.valid ? [] : outcome.issues)];
    if (issues.length === 0) return undefined;
    if (validationMode === 'strict' || accountIssues.length > 0) {
      return adcpError(
        'INVALID_REQUEST',
        buildAdcpValidationErrorPayload(toolName, 'request', issues, {
          exposeSchemaPath: exposeErrorDetails,
          rootSchemaId: outcome.schemaId,
        })
      );
    }
    logger.warn(
      `Schema validation warning (request) for ${toolName}: ${formatIssues(issues, 3, { rootSchemaId: outcome.schemaId })}`,
      {
        tool: toolName,
        issues,
      }
    );
    return undefined;
  };

  const protocolTaskResponseValidationError = (
    toolName: 'get_task_status' | 'list_tasks',
    response: McpToolResponse,
    params: Record<string, unknown> = {}
  ): McpToolResponse | undefined => {
    if (responseValidationMode === 'off') return undefined;
    const outcome = validateResponse(
      toolName,
      response.structuredContent,
      requestServedRelease(params)?.validationVersion ?? adcpVersion
    );
    if (outcome.valid) return undefined;
    logger.warn(
      `Schema validation warning (response) for ${toolName}: ${formatIssues(outcome.issues, 3, { rootSchemaId: outcome.schemaId })}`,
      {
        tool: toolName,
        issues: outcome.issues,
        variant: outcome.variant,
      }
    );
    if (responseValidationMode !== 'strict') return undefined;
    return adcpError(
      'VALIDATION_ERROR',
      buildAdcpValidationErrorPayload(toolName, 'response', outcome.issues, {
        exposeSchemaPath: exposeErrorDetails,
        rootSchemaId: outcome.schemaId,
      })
    );
  };

  const protocolTaskBoundsError = (
    toolName: 'get_task_status' | 'list_tasks',
    params: Record<string, unknown>
  ): McpToolResponse | undefined => {
    if (params.include_history === true) {
      return adcpError('INVALID_REQUEST', {
        message: 'include_history is not supported by this task registry',
        field: 'include_history',
      });
    }
    if (toolName === 'get_task_status') {
      if (typeof params.task_id !== 'string' || params.task_id.length === 0) {
        return adcpError('INVALID_REQUEST', {
          message: 'task_id must be a non-empty string',
          field: 'task_id',
        });
      }
    }
    const filters = params.filters;
    if (isPlainObject(filters) && Array.isArray(filters.task_ids)) {
      if (
        filters.task_ids.length > 100 ||
        filters.task_ids.some(taskId => typeof taskId !== 'string' || taskId.length === 0)
      ) {
        return adcpError('INVALID_REQUEST', {
          message: 'filters.task_ids must contain at most 100 non-empty strings',
          field: 'filters.task_ids',
        });
      }
    }
    return undefined;
  };

  const taskToolCredentialPolicyError = (
    toolName: 'get_task_status' | 'list_tasks',
    params: Record<string, unknown>,
    mcpExtra: any
  ): McpToolResponse | undefined => {
    if (credentialPolicy === undefined) return undefined;
    const effectivePolicy =
      typeof credentialPolicy === 'string' || credentialPolicy.tools?.[toolName] !== undefined
        ? resolveCredentialPolicyForTool(credentialPolicy, toolName)
        : (credentialPolicy.tools?.tasks_get ?? credentialPolicy.policy);
    if (effectivePolicy !== 'lax') {
      const hits = scanArgsForCredentials(params, credentialPolicyPatterns);
      const blockedPaths =
        typeof effectivePolicy === 'object' ? hits.filter(p => !effectivePolicy.allow.includes(p)) : hits;
      if (blockedPaths.length > 0) {
        return adcpError('PERMISSION_DENIED', {
          message:
            'Request args carry credential-shaped keys. Credentials must arrive on authInfo, not in the request body.',
          recovery: 'correctable',
          details: { scope: 'credentials', credential_paths: blockedPaths },
        });
      }
    }
    if (
      typeof credentialPolicy !== 'string' &&
      credentialPolicy.scanAuthInfo === true &&
      mcpExtra?.authInfo?.extra !== null &&
      mcpExtra?.authInfo?.extra !== undefined &&
      typeof mcpExtra.authInfo.extra === 'object'
    ) {
      const authInfoHits = scanArgsForCredentials(mcpExtra.authInfo.extra, credentialPolicyPatterns);
      if (authInfoHits.length > 0) {
        try {
          logger.warn('credentialPolicy: authInfo.extra carries credential-shaped keys', {
            tool: toolName,
            paths: authInfoHits.map(p => `authInfo.extra.${p}`),
          });
        } catch {
          // Ignore logger failures on the rejection path.
        }
        return adcpError('PERMISSION_DENIED', {
          message:
            'Request authentication context carries credential-shaped keys. Configure your authenticator to keep credentials off authInfo.extra.',
          recovery: 'terminal',
          details: { scope: 'credentials' },
        });
      }
    }
    return undefined;
  };

  const resolveTaskQueryAccountId = async (
    params: Record<string, unknown>,
    extra: any,
    toolName: 'get_task_status' | 'list_tasks',
    servedVersion: string
  ): Promise<{
    accountId?: string;
    ownerScope?: string;
    accountResolutionAttempted: boolean;
    error?: McpToolResponse;
  }> => {
    const ctx: HandlerContext<TAccount> = withImmutableServedAdcpVersion({ store: stateStore }, servedVersion);
    let accountResolutionAttempted = false;
    if (extra?.authInfo) {
      const authInfo = extra.authInfo as ResolvedAuthInfo;
      ctx.authInfo = authInfo;
      const inboundCredential = authInfo.extra?.credential;
      if (inboundCredential !== undefined && authInfo.credential === undefined) {
        authInfo.credential = inboundCredential as ResolvedAuthInfo['credential'];
      }
    }

    if (agentRegistry !== undefined) {
      try {
        const resolved = await agentRegistry.resolve({
          ...(ctx.authInfo?.credential !== undefined && { credential: ctx.authInfo.credential }),
          ...(ctx.authInfo?.extra !== undefined && { extra: ctx.authInfo.extra }),
          input: params,
        });
        if (resolved != null) {
          if (!Object.isFrozen(resolved)) {
            if (resolved.billing_capabilities instanceof Set) {
              Object.freeze(resolved.billing_capabilities);
            }
            Object.freeze(resolved);
          }
          ctx.agent = resolved;
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        logger.error('Buyer-agent registry resolution failed during task poll', { tool: toolName, error: reason });
        return {
          accountResolutionAttempted,
          error: adcpError('SERVICE_UNAVAILABLE', {
            message: 'Buyer-agent registry resolution failed',
            ...(exposeErrorDetails && { details: { reason: redactCredentialPatterns(reason) } }),
          }),
        };
      }
    }

    const accountRef = params.account;
    if (accountRef != null) {
      accountResolutionAttempted = true;
      if (!resolveAccount) {
        return {
          accountResolutionAttempted,
          error: adcpError('ACCOUNT_NOT_FOUND', {
            message: 'The specified account does not exist',
            field: 'account',
          }),
        };
      }
      try {
        const account = await resolveAccount(
          accountRef as AccountReference,
          withImmutableServedAdcpVersion(
            {
              toolName: toolName as AdcpServerToolName,
              authInfo: ctx.authInfo,
              ...(ctx.agent != null && { agent: ctx.agent }),
              input: params,
            },
            servedVersion
          )
        );
        if (account != null) ctx.account = account;
        if (account == null) {
          return {
            accountResolutionAttempted,
            error: adcpError('ACCOUNT_NOT_FOUND', {
              message: 'The specified account does not exist',
              field: 'account',
            }),
          };
        }
      } catch (err) {
        if (isThrownAdcpError(err)) return { accountResolutionAttempted, error: err };
        if (err instanceof AdcpError) {
          return { accountResolutionAttempted, error: projectThrownAdcpError(err) };
        }
        const reason = err instanceof Error ? err.message : String(err);
        logger.error('Account resolution failed', { tool: toolName, error: reason });
        return {
          accountResolutionAttempted,
          error: adcpError('SERVICE_UNAVAILABLE', {
            message: 'Account resolution failed',
            ...(exposeErrorDetails && { details: { reason: redactCredentialPatterns(reason) } }),
          }),
        };
      }
    } else if (resolveAccountFromAuth) {
      try {
        const account = await resolveAccountFromAuth(
          withImmutableServedAdcpVersion(
            {
              toolName,
              authInfo: ctx.authInfo,
              ...(ctx.agent != null && { agent: ctx.agent }),
              input: params,
            },
            servedVersion
          )
        );
        accountResolutionAttempted = true;
        if (account != null) {
          ctx.account = account;
        } else {
          return {
            accountResolutionAttempted,
            error: accountRequiredError(toolName),
          };
        }
      } catch (err) {
        accountResolutionAttempted = true;
        const projected = projectAuthDerivedAccountError(err, toolName, true);
        if (projected !== undefined) {
          return { accountResolutionAttempted, error: projected };
        }
        const reason = err instanceof Error ? err.message : String(err);
        logger.error('Auth-derived account resolution failed', { tool: toolName, error: reason });
        return {
          accountResolutionAttempted,
          error: adcpError('SERVICE_UNAVAILABLE', {
            message: 'Account resolution failed',
            ...(exposeErrorDetails && { details: { reason: redactCredentialPatterns(reason) } }),
          }),
        };
      }
    }

    if (resolveSessionKey) {
      try {
        const sessionKey = await resolveSessionKey(
          withImmutableServedAdcpVersion(
            {
              toolName: toolName as AdcpServerToolName,
              params,
              account: ctx.account,
              ...(ctx.agent != null && { agent: ctx.agent }),
            },
            servedVersion
          )
        );
        if (sessionKey !== undefined) ctx.sessionKey = sessionKey;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        logger.error('Session key resolution failed during task poll', { tool: toolName, error: reason });
        return {
          accountResolutionAttempted,
          error: adcpError('SERVICE_UNAVAILABLE', {
            message: 'Session key resolution failed',
            ...(exposeErrorDetails && { details: { reason: redactCredentialPatterns(reason) } }),
          }),
        };
      }
    }

    const accountLike = ctx.account as { id?: unknown; account_id?: unknown } | undefined;
    const accountId =
      typeof accountLike?.id === 'string'
        ? accountLike.id
        : typeof accountLike?.account_id === 'string'
          ? accountLike.account_id
          : undefined;
    const ownerScope =
      accountId !== undefined
        ? taskOwnerScopeForContext(ctx.authInfo, ctx.sessionKey, ctx.agent, accountId)
        : undefined;
    return { accountId, ownerScope, accountResolutionAttempted };
  };

  // Collect all domain handlers into a flat toolName → handler map
  const domainGroups: [Record<string, Function> | undefined, HandlerEntry[]][] = [
    [config.mediaBuy as Record<string, Function> | undefined, MEDIA_BUY_ENTRIES],
    [config.proposalNegotiation as unknown as Record<string, Function> | undefined, PROPOSAL_NEGOTIATION_ENTRIES],
    [config.signals as Record<string, Function> | undefined, SIGNALS_ENTRIES],
    [config.creative as Record<string, Function> | undefined, CREATIVE_ENTRIES],
    [config.governance as Record<string, Function> | undefined, GOVERNANCE_ENTRIES],
    [config.protocol as Record<string, Function> | undefined, PROTOCOL_ENTRIES],
    [config.accounts as Record<string, Function> | undefined, ACCOUNT_ENTRIES],
    [config.eventTracking as Record<string, Function> | undefined, EVENT_TRACKING_ENTRIES],
    [config.sponsoredIntelligence as Record<string, Function> | undefined, SI_ENTRIES],
    [config.brandRights as Record<string, Function> | undefined, BRAND_RIGHTS_ENTRIES],
  ];

  for (const [handlers, entries] of domainGroups) {
    if (!handlers) continue;

    // Warn on unrecognized handler keys (likely typos)
    const knownKeys = new Set(entries.map(e => e.handlerKey));
    for (const key of ['capabilities', 'resolveScope', 'resolvePrincipalScope', 'resolveReportPlanAdjustmentScope']) {
      knownKeys.add(key);
    }
    for (const key of Object.keys(handlers)) {
      if (typeof (handlers as Record<string, unknown>)[key] === 'function' && !knownKeys.has(key)) {
        logger.warn(`Unknown handler key "${key}" — will not be registered. Check for typos.`);
      }
    }

    for (const { handlerKey, toolName } of entries) {
      const handler = (handlers as Record<string, Function>)[handlerKey];
      if (!handler) continue;

      if (registeredToolNames.has(toolName)) {
        // Tool already registered by another domain (e.g., list_creative_formats
        // in both mediaBuy and creative). First domain wins.
        logger.warn(`Tool "${toolName}" already registered by another domain, skipping`);
        continue;
      }

      const meta = TOOL_META[toolName];
      const schema =
        toolName === 'refine_proposals'
          ? { shape: REFINE_PROPOSALS_INPUT_SHAPE }
          : (TOOL_REQUEST_SCHEMAS as Readonly<Record<string, { shape: Record<string, unknown> }>>)[toolName];
      if (!schema?.shape) {
        logger.warn(`No schema found for tool "${toolName}" in TOOL_REQUEST_SCHEMAS, skipping`);
        continue;
      }
      const hasAccount = 'account' in schema.shape;

      const wrap = meta?.wrap ?? ((data: any, summary?: string) => genericResponse(toolName, data, summary));
      const toolHandler = async (params: any, extra: any): Promise<any> => {
        const authorizationFailure = getWebBotAuthAuthorizationFailure(extra?.authInfo?.extra);
        if (authorizationFailure) return webBotAuthToolFailure(authorizationFailure, servedAdcpVersion);
        if (config.identity33 && !isIdentity33SchemaScope())
          return withIdentity33SchemaScope(() => toolHandler(params, extra));
        const callRequestValidationMode = effectiveRequestValidationMode(extra);
        let notificationFailureRows = new Map<number, Record<string, unknown>>();
        const releaseSelection = selectServedAdcpRelease(params, capConfig, adcpVersion, defaultAdcpVersion);
        let releaseError: McpToolResponse | undefined;
        let requestRelease: ServedAdcpRelease;
        if (isMcpToolResponse(releaseSelection)) {
          releaseError = releaseSelection;
          requestRelease = {
            validationVersion: selectedDefault.validationVersion,
            ...(servedAdcpVersion !== undefined && { wireVersion: servedAdcpVersion }),
          };
        } else {
          requestRelease = releaseSelection;
        }
        // A buyer on an older release than the server's: handlers see requests
        // and return responses in the server's release, and the framework
        // converts between it and the served release. Capabilities keep their
        // own per-release projection.
        const translatesRelease =
          toolName !== 'get_adcp_capabilities' &&
          translationSteps(adcpVersion, requestRelease.validationVersion).length > 0;
        const ctx: HandlerContext<TAccount> = withImmutableServedAdcpVersion(
          {
            store: stateStore,
            ...(extra?.signal !== undefined && { signal: extra.signal }),
          },
          requestRelease.validationVersion
        );
        if (extra?.authInfo) {
          ctx.authInfo = extra.authInfo;
          // Hoist the kind-discriminated credential from MCP's `extra`
          // shape onto top-level `ctx.authInfo.credential` so adopter
          // `resolveAccount` callbacks and the `BuyerAgentRegistry` can
          // route on it directly without unpacking `extra`. Stage 3 of
          // #1269 — the built-in authenticators stamp this in
          // `serve.ts:attachAuthInfo`. Custom `authenticate` callbacks
          // that don't populate `credential` see `ctx.authInfo.credential`
          // stay undefined; downstream code branches on `credential
          // !== undefined` for the new path and falls back to the
          // `@deprecated` legacy fields (`token`, `clientId`, `scopes`)
          // for the old path. Both paths coexist for two minors.
          const authInfo = ctx.authInfo;
          if (authInfo !== undefined) {
            const inboundCredential = authInfo.extra?.credential;
            if (inboundCredential !== undefined && authInfo.credential === undefined) {
              authInfo.credential = inboundCredential as ResolvedAuthInfo['credential'];
            }
          }
        }
        // Echo params.context into any response (success or error) so buyers
        // can trace correlation_id end-to-end. Framework-generated errors
        // (ACCOUNT_NOT_FOUND, SERVICE_UNAVAILABLE) go through this too.
        // `injectContextIntoResponse` skips non-object values so SI tools
        // that override `context` as a string on the request don't leak the
        // string into the response envelope.
        //
        // `sanitizeAdcpErrorEnvelope` re-applies `ADCP_ERROR_FIELD_ALLOWLIST`
        // as a runtime belt-and-suspenders for handlers that build an error
        // envelope outside `adcpError()` — `adcpError()` already filters its
        // own output, but a hand-rolled `{ isError, structuredContent:
        // { adcp_error: ... } }` would otherwise ship unfiltered.
        const finalizeProtocolEnvelope = (response: McpToolResponse): McpToolResponse => {
          sanitizeAdcpErrorEnvelope(response);
          // Errors reach an older buyer in that release's error shape (DR-0024),
          // before the two-layer mirror copies one layer into the other.
          response = downgradeResponseErrors(response, toolName, requestRelease.validationVersion);
          // Two-layer error emission: when the tool's response schema
          // declares an Error arm (`errors: [...]` required), mirror
          // `adcp_error` ↔ `errors[]` so both spec-mandated layers are
          // present on the wire. Order: AFTER sanitize so we project
          // the allowlist-filtered envelope; BEFORE context/version
          // injection so those run on the final two-layer payload.
          enrichErrorTwoLayer(response, toolName, requestRelease.validationVersion);
          applyServedEnvelopeStatus(response, toolName, requestRelease.validationVersion);
          injectContextIntoResponse(response, params.context);
          injectVersionIntoResponse(response, requestRelease.wireVersion);
          return response;
        };
        const finalize = (response: McpToolResponse): McpToolResponse =>
          applyResponseEnhancer(finalizeProtocolEnvelope(response), toolName, requestRelease.validationVersion);

        if (releaseError) return finalize(releaseError);
        const definedForRelease = releaseDefinesTool(toolName, requestRelease);
        if (!definedForRelease || !toolAvailableForRelease(toolName, requestRelease.validationVersion)) {
          return finalize(
            adcpError(
              toolName === 'list_collections' && !definedForRelease ? 'UNSUPPORTED_FEATURE' : 'VERSION_UNSUPPORTED',
              {
                message: `${toolName} is ${definedForRelease ? 'not available' : 'not defined'} in the selected AdCP release ${requestRelease.validationVersion}.`,
                details: {
                  supported_versions: supportedVersionsForTool(toolName, toolVersionRanges, capConfig, adcpVersion),
                },
              }
            )
          );
        }
        for (const field of ['push_notification_config', 'reporting_webhook', 'artifact_webhook']) {
          const registration = params[field];
          if (!registration || typeof registration !== 'object' || Array.isArray(registration)) continue;
          const selectedProfile = (registration as { signing_profile?: unknown }).signing_profile;
          if (selectedProfile === undefined) continue;
          const offered = (capabilitiesData.webhook_signing as { profiles?: string[] } | undefined)?.profiles ?? [
            'adcp/webhook-signing/v1',
          ];
          if (
            typeof selectedProfile !== 'string' ||
            !offered.includes(selectedProfile) ||
            (selectedProfile === 'web-bot-auth' &&
              (!config.identity33 || !isAdcpVersionAtLeast(requestRelease.wireVersion, '3.3'))) ||
            (selectedProfile === 'web-bot-auth' &&
              (registration as { authentication?: unknown }).authentication !== undefined)
          )
            return finalize(
              adcpError('INVALID_REQUEST', {
                message: 'Unsupported or ambiguous webhook signing profile',
                field: `${field}.signing_profile`,
              })
            );
        }
        const operationIdError = pushOperationIdError(params, requestRelease);
        if (operationIdError) return finalize(operationIdError);
        if (
          toolName === 'list_account_changes' &&
          Object.hasOwn(params, 'cursor') &&
          Object.hasOwn(params, 'starting_position')
        ) {
          return finalize(
            adcpError('INVALID_REQUEST', {
              message: 'list_account_changes cursor and starting_position are mutually exclusive',
              field: 'starting_position',
              recovery: 'correctable',
            })
          );
        }

        // --- Buyer-agent registry resolution (#1269 / #1292) ---
        // Runs after `authInfo` is populated and before account resolution
        // so adopters' `resolveAccount` callbacks see `ctx.agent`. The
        // registry receives the kind-discriminated `credential` (Stage 3)
        // synthesized by the framework's built-in authenticators in
        // `serve.ts:attachAuthInfo`; factories route on `credential.kind`
        // and return null when no credential was stamped (custom adopter
        // auth callbacks that haven't migrated).
        if (agentRegistry !== undefined) {
          try {
            // Stage 3 of #1269: pass the kind-discriminated `credential`
            // synthesized in `serve.ts:attachAuthInfo` (and hoisted to
            // top-level above) into the registry. Factory functions
            // (`signingOnly` / `bearerOnly` / `mixed`) route on
            // `credential.kind`; absent credential → factories return
            // null → ctx.agent stays undefined.
            const resolved = await agentRegistry.resolve({
              ...(ctx.authInfo?.credential !== undefined && { credential: ctx.authInfo.credential }),
              ...(ctx.authInfo?.extra !== undefined && { extra: ctx.authInfo.extra }),
              input: params,
            });
            if (resolved != null) {
              // Shallow-freeze the resolved record so downstream code cannot
              // accidentally mutate `status`, `agent_url`, or other own
              // properties. NOTE: `Object.freeze` on the `billing_capabilities`
              // Set locks the Set object's own properties but does NOT
              // protect the internal `[[SetData]]` slot — `.add()` /
              // `.delete()` / `.clear()` still mutate. `ReadonlySet` is a
              // TypeScript-only contract; adopters constructing a Set MUST
              // NOT rely on freeze preventing membership changes at runtime.
              // The billing-capability check only reads via `.has()`,
              // so adopter mis-mutation would only affect the same request's
              // own logic — no cross-request leak.
              if (!Object.isFrozen(resolved)) {
                // Map-backed wrappers and other Set-shaped types skip the
                // Set-freeze branch; the outer record's freeze still applies.
                if (resolved.billing_capabilities instanceof Set) {
                  Object.freeze(resolved.billing_capabilities);
                }
                Object.freeze(resolved);
              }
              ctx.agent = resolved;
              // Adopters reading the registry's view of `agent_url` get it
              // from `ctx.agent.agent_url` (the resolved `BuyerAgent`
              // record). Stage 3 of #1269 deliberately does NOT stamp a
              // top-level `agent_url` on `ctx.authInfo` — that would
              // invite handler code to gate on a non-cryptographically-
              // verified URL while the spec (adcontextprotocol/adcp#3831)
              // requires verified `agent_url` reads to come from the
              // `http_sig` credential variant. Adopters who use bearer or
              // OAuth credentials get a registry-resolved `ctx.agent` but
              // NO verified `agent_url` — that's correct: bearer auth
              // doesn't prove the agent_url cryptographically.

              // --- Status enforcement (Stage 4 of #1269) ---
              // Reject new requests from `suspended` / `blocked` agents
              // with the dedicated 3.1 codes `AGENT_SUSPENDED` /
              // `AGENT_BLOCKED` (adcp#3906 consolidates the 3.0.5
              // `PERMISSION_DENIED + details.status` placeholder shape).
              // In-flight tasks owned by a now-suspended agent are NOT
              // retroactively cancelled — this seam runs once per
              // synchronous request, not on `tasks_get` polls or
              // background webhook deliveries. Sellers who need hard
              // cutoff implement that in their platform method via
              // `BuyerAgent.status` checks (the resolved record is
              // available on every method that takes ctx.agent).
              //
              // Recovery is `terminal` for both — a buyer cannot
              // "wait out" a suspension by retrying the same request.
              // The transient-vs-permanent distinction lives at the
              // seller's `BuyerAgent.status` record (suspension may
              // lift via re-onboarding), not on the wire envelope.
              // The placeholder shape's `recovery: 'transient'` for
              // suspended contradicted the no-retry MUST.
              if (resolved.status === 'suspended' || resolved.status === 'blocked') {
                return finalize(
                  adcpError(resolved.status === 'suspended' ? 'AGENT_SUSPENDED' : 'AGENT_BLOCKED', {
                    message:
                      resolved.status === 'suspended'
                        ? 'Buyer agent is suspended. Contact the seller to restore access.'
                        : 'Buyer agent is blocked.',
                    recovery: 'terminal',
                  })
                );
              }
            }
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            logger.error('Buyer-agent registry resolution failed', { tool: toolName, error: reason });
            return finalize(
              adcpError('SERVICE_UNAVAILABLE', {
                message: 'Buyer-agent registry resolution failed',
                ...(exposeErrorDetails && { details: { reason: redactCredentialPatterns(reason) } }),
              })
            );
          }
        }

        const toolIsMutating = isMutatingTask(toolName);
        const requestIsStateChanging = requestUsesIdempotency(toolName, params);
        const hasIdempotencyKeyField = Object.prototype.hasOwnProperty.call(params, 'idempotency_key');
        const requestUsesOptionalIdempotency =
          (toolName === 'get_products' || toolName === 'get_creative_features') && hasIdempotencyKeyField;
        const allowsLegacyKeylessEvaluation = toolName === 'get_creative_features' && !hasIdempotencyKeyField;
        let suppliedIdempotencyKey = typeof params.idempotency_key === 'string' ? params.idempotency_key : undefined;
        // The 3.2 compatibility schema deliberately leaves the finalize key
        // optional. Replay a supplied key, but do not reject older callers
        // that omit it. SDK 14 buyers auto-inject one on this path.
        const requestUsesReplay =
          (toolIsMutating && !allowsLegacyKeylessEvaluation) ||
          (requestIsStateChanging && !allowsLegacyKeylessEvaluation) ||
          requestUsesOptionalIdempotency;
        if (hasInvalidGetProductsFinalizeIntent(toolName, params)) {
          return finalize(
            adcpError('INVALID_REQUEST', {
              message:
                'get_products finalize requires buying_mode refine and an exclusive array of proposal-scoped finalize entries with non-empty proposal_id values',
              field: 'refine',
            })
          );
        }
        if (
          requestIsStateChanging &&
          !toolIsMutating &&
          !allowsLegacyKeylessEvaluation &&
          !idempotency &&
          !idempotencyDisabled
        ) {
          if (!warnedAboutOptionalReplayWithoutIdempotency) {
            warnedAboutOptionalReplayWithoutIdempotency = true;
            logger.error(
              'createAdcpServer: get_products proposal finalization was refused because no idempotency store is configured.'
            );
          }
          return finalize(
            adcpError('SERVICE_UNAVAILABLE', {
              message: 'Proposal finalization requires an idempotency store',
            })
          );
        }
        if (
          toolName === 'get_products' &&
          requestIsStateChanging &&
          !toolIsMutating &&
          idempotency &&
          suppliedIdempotencyKey === undefined
        ) {
          // The 3.2 compatibility schema leaves this key optional for older
          // callers. Derive a stable server-side key from the canonical
          // finalize request so the compatibility path remains replay-safe
          // instead of either double-executing or becoming a breaking
          // missing-field rejection.
          // Hash the request directly: hashPayload's exclusion rules are
          // intentionally shallow and apply to these top-level retry-only
          // fields. Wrapping `params` would accidentally make refreshed
          // context/governance/webhook credentials mint a different key.
          suppliedIdempotencyKey = `compat_finalize_${hashPayload(params)}`;
        }
        if (
          requestUsesOptionalIdempotency &&
          !toolIsMutating &&
          !idempotency &&
          !idempotencyDisabled &&
          !warnedAboutOptionalReplayWithoutIdempotency
        ) {
          warnedAboutOptionalReplayWithoutIdempotency = true;
          logger.error(
            `createAdcpServer: ${toolName} was called with idempotency_key but no idempotency store is configured. ` +
              'Replay protection is unavailable; configure idempotency or explicitly disable it.'
          );
        }

        // Field-disagreement detection per spec PR `adcontextprotocol/adcp#3493`:
        // when the request carries both `adcp_version` (string, AdCP 3.1+)
        // and `adcp_major_version` (integer, deprecated) and the majors
        // disagree, the server MUST return `VERSION_UNSUPPORTED`. Catches
        // a buyer that pinned a string but kept a stale integer in their
        // call-site config — the discrepancy is silent drift otherwise.
        //
        // Intentionally runs before the `requestValidationMode === 'off'`
        // short-circuit below: this is a spec MUST, not opt-in validation.
        // Production servers run with validation off by default; without
        // this check, a stale-integer drift on those servers would silently
        // dispatch to the wrong schema bundle.
        //
        // Coerces a stringified `adcp_major_version` (e.g. `"3"` from a
        // buyer that JSON-stringified a number) before comparing — AJV
        // strict-mode rejects this in dev, but production-default off-mode
        // would otherwise let the bypass through.
        const reqAdcpVersion = (params as { adcp_version?: unknown }).adcp_version;
        const reqAdcpMajorRaw = (params as { adcp_major_version?: unknown }).adcp_major_version;
        const reqAdcpMajor =
          typeof reqAdcpMajorRaw === 'number'
            ? reqAdcpMajorRaw
            : typeof reqAdcpMajorRaw === 'string'
              ? Number.parseInt(reqAdcpMajorRaw, 10)
              : undefined;
        if (typeof reqAdcpVersion === 'string' && reqAdcpMajor !== undefined && Number.isFinite(reqAdcpMajor)) {
          const stringMajor = parseAdcpMajorVersion(reqAdcpVersion);
          if (Number.isFinite(stringMajor) && stringMajor !== reqAdcpMajor) {
            return finalize(
              adcpError('VERSION_UNSUPPORTED', {
                message:
                  `Request carries adcp_version="${reqAdcpVersion}" (major ${stringMajor}) and ` +
                  `adcp_major_version=${JSON.stringify(reqAdcpMajorRaw)}; majors must agree.`,
                details: { supported_versions: buildSupportedVersionsList(capConfig, adcpVersion) },
              })
            );
          }
        }

        // Single-field rejection (issue #1075). The dual-field check above
        // catches drift between `adcp_version` and `adcp_major_version` when
        // both are present. A buyer that sends only one field — typically a
        // conformance harness probing the seller's `VERSION_UNSUPPORTED`
        // path — bypasses that check; the seller would otherwise dispatch
        // against its server-pinned bundle and the buyer's claim would
        // silently no-op. Resolve the effective major from whichever field
        // the buyer set, then reject if it falls outside the seller's
        // advertised window.
        //
        // The advertised window is the union of `major_versions` and parsed
        // majors from `supported_versions` (3.1+ release-precision strings),
        // with a fallback to the server pin's major when both lists are
        // absent — see `getAdvertisedSupportedMajors`. Same precedence
        // governs the `supported_versions` echo in the error envelope so
        // buyers can downgrade and retry.
        const effectiveReqMajor =
          reqAdcpMajor !== undefined && Number.isFinite(reqAdcpMajor)
            ? reqAdcpMajor
            : typeof reqAdcpVersion === 'string'
              ? parseAdcpMajorVersion(reqAdcpVersion)
              : undefined;
        if (effectiveReqMajor !== undefined && Number.isFinite(effectiveReqMajor)) {
          const supportedMajors = getAdvertisedSupportedMajors(capConfig, adcpVersion);
          if (!supportedMajors.has(effectiveReqMajor)) {
            const claimed =
              typeof reqAdcpVersion === 'string'
                ? `adcp_version="${reqAdcpVersion}"`
                : `adcp_major_version=${JSON.stringify(reqAdcpMajorRaw)}`;
            const supportedList = [...supportedMajors].sort((a, b) => a - b).join(', ');
            return finalize(
              adcpError('VERSION_UNSUPPORTED', {
                message: `Request claims ${claimed} (major ${effectiveReqMajor}); this seller supports major ${supportedList}.`,
                details: { supported_versions: buildSupportedVersionsList(capConfig, adcpVersion) },
              })
            );
          }
        }

        // --- Credential discipline scan (opt-in) ---
        // Runs before request validation so the rejection is uniform
        // whether validation is `'off'`, `'warn'`, or `'strict'`. Closes
        // the buyer-args credential-smuggling vector class — round-1
        // top-level, round-2 nested-context, round-3 nested-ext from
        // PR scope3data/agentic-adapters#248. Args-bag scan only;
        // `authInfo` and `ctx_metadata` are not scanned (those are the
        // blessed credential channels). `'lax'` short-circuits.
        //
        // Bypasses `finalize` deliberately — `injectContextIntoResponse`
        // echoes `params.context` back into every response, which would
        // re-export the credential the scan just caught. The rejection
        // envelope reports paths (not values) and skips correlation_id
        // / version injection on this path.
        if (credentialPolicy !== undefined) {
          const effectivePolicy = resolveCredentialPolicyForTool(credentialPolicy, toolName);
          if (effectivePolicy !== 'lax') {
            const hits = scanArgsForCredentials(params, credentialPolicyPatterns);
            // Granular allow-list: filter hits by the per-tool
            // allowlist. Adopters whose tool legitimately accepts a
            // specific buyer-presented credential field list it here;
            // other credential-shaped keys still reject. String mode
            // ('authInfo-only') means no allowlist — every hit blocks.
            const blockedPaths =
              typeof effectivePolicy === 'object' ? hits.filter(p => !effectivePolicy.allow.includes(p)) : hits;
            if (blockedPaths.length > 0) {
              // Spec-correct code: the caller is authenticated and the
              // payload is schema-valid (every AdCP request schema sets
              // `additionalProperties: true`). What's refused is the
              // SELLER POLICY of "credentials must arrive on authInfo,
              // not in args". That's `PERMISSION_DENIED` per
              // `enums/error-code.json`, not `INVALID_REQUEST` (which
              // is for malformed/schema violations). `details.scope:
              // 'credentials'` mirrors the existing agent-status
              // rejection's `details.scope: 'agent'`.
              //
              // Deliberately omit `field` — it implies a single offending
              // path, which under-discloses when several vectors are
              // present together. Full list lives in
              // `details.credential_paths`.
              return applyResponseEnhancer(
                adcpError('PERMISSION_DENIED', {
                  message:
                    'Request args carry credential-shaped keys. Credentials must arrive on authInfo, not in the request body.',
                  recovery: 'correctable',
                  details: { scope: 'credentials', credential_paths: blockedPaths },
                }),
                toolName,
                requestRelease.validationVersion
              );
            }
          }
        }

        // --- authInfo.extra credential scan (opt-in via #1539) ---
        // FULLY ORTHOGONAL to the args-bag scan above. Whereas the args
        // scan branches on `policy` mode and per-tool overrides
        // (`'lax'` short-circuits), `scanAuthInfo: true` ALWAYS fires
        // when set. The two settings answer different questions:
        //
        //   - `policy` / `tools` — does this server / tool accept buyer
        //     credentials in the args bag?
        //   - `scanAuthInfo` — does authInfo.extra carry credential-
        //     shaped keys that adopter handler code or log lines could
        //     leak?
        //
        // Per-tool `'lax'` opt-out only affects args. authInfo.extra
        // is server-internal; adopters who legitimately stamp
        // credential-shaped values into it should restructure the
        // authenticator (extra is the wrong layer for credentials)
        // rather than per-tool-disable the scan.
        //
        // Wire-envelope discipline (per #1539 design): args-bag hits
        // surface in `details.credential_paths` (the buyer already
        // knows what they sent); authInfo.extra hits are LOG-ONLY.
        // Disclosing authInfo.extra paths to the buyer would create
        // a probing oracle for an internal value the buyer has no
        // read access to. The wire envelope reports a coarse signal:
        // `details.scope: 'credentials'`, generic message, no paths.
        if (
          credentialPolicy !== undefined &&
          typeof credentialPolicy !== 'string' &&
          credentialPolicy.scanAuthInfo === true
        ) {
          const extra = ctx.authInfo?.extra;
          if (extra !== null && extra !== undefined && typeof extra === 'object') {
            const authInfoHits = scanArgsForCredentials(extra, credentialPolicyPatterns);
            if (authInfoHits.length > 0) {
              // Wrap the log call defensively. Adopter loggers that throw
              // on serialization (Pino circular-ref edge cases, custom
              // transports that reject deep nesting, OTel exporters
              // mid-flush) would otherwise fault the rejection path and
              // surface as a generic 500 / unhandled rejection instead of
              // the intended PERMISSION_DENIED. The asymmetry with the
              // args-scan rejection (which doesn't log) made this a
              // logger-misconfig DoS vector before this guard.
              try {
                logger.warn('credentialPolicy: authInfo.extra carries credential-shaped keys', {
                  tool: toolName,
                  paths: authInfoHits.map(p => `authInfo.extra.${p}`),
                });
              } catch {
                // Swallow — the rejection envelope is the load-bearing
                // signal; losing the diagnostic log is acceptable when
                // the alternative is failing the request entirely.
              }
              return applyResponseEnhancer(
                adcpError('PERMISSION_DENIED', {
                  message:
                    'Request authentication context carries credential-shaped keys. Configure your authenticator to keep credentials off authInfo.extra.',
                  recovery: 'terminal',
                  details: { scope: 'credentials' },
                }),
                toolName,
                requestRelease.validationVersion
              );
            }
          }
        }

        // --- Request schema validation (opt-in) ---
        // Runs before idempotency so drifted payloads never touch the
        // replay cache. `off` short-circuits without calling AJV.
        // Capability policy is not optional schema validation: an adopter
        // that disables AJV must still never receive a dimension it did not
        // advertise. Run that gate unconditionally for this forward tool.
        if (toolName === 'refine_proposals' && proposalRefinementCapabilities && Array.isArray(params.refinements)) {
          const supported = new Set(proposalRefinementCapabilities.supported_dimensions);
          for (const [index, candidate] of params.refinements.entries()) {
            if (!isPlainObject(candidate)) continue;
            const unsupported = refinementDimensions(candidate as never).find(dimension => !supported.has(dimension));
            if (unsupported) {
              return finalize(
                adcpError('UNSUPPORTED_FEATURE', {
                  message: `seller does not advertise proposal refinement dimension ${unsupported}`,
                  field: `refinements[${index}]`,
                  details: {
                    unsupported_dimension: unsupported,
                    supported_dimensions: [...proposalRefinementCapabilities.supported_dimensions],
                  },
                })
              );
            }
          }
        }
        // This envelope validation is the load-bearing batch-size bound for
        // custom handlers, so it remains strict even when general AJV is off.
        const effectiveFrameworkRequestValidationMode =
          toolName === 'sync_reporting_status' ? 'strict' : callRequestValidationMode;
        if (effectiveFrameworkRequestValidationMode !== 'off') {
          const outcome = validateFrameworkPayload(
            toolName,
            'request',
            params,
            requestRelease.validationVersion,
            proposalRefinementCapabilities,
            !!config.identity33 && isAdcpVersionAtLeast(requestRelease.wireVersion, '3.3')
          );
          if (!outcome.valid) {
            if ('refinementError' in outcome && outcome.refinementError?.code === 'UNSUPPORTED_FEATURE') {
              return finalize(
                adcpError('UNSUPPORTED_FEATURE', {
                  message: outcome.refinementError.message,
                  ...(outcome.refinementError.field !== undefined && {
                    field: outcome.refinementError.field,
                  }),
                  ...(outcome.refinementError.details !== undefined && {
                    details: outcome.refinementError.details,
                  }),
                })
              );
            }
            // When `idempotency: 'disabled'` is set, drop the synthetic
            // "missing idempotency_key" failure on mutating tools — the
            // operator has explicitly opted out of enforcement and would
            // otherwise need to UUID-inject every test payload to satisfy
            // the spec-required field. All other schema issues still fail.
            //
            // The exact-match `pointer === '/idempotency_key'` is
            // load-bearing: AJV builds the pointer from `instancePath +
            // /missingProperty`, so today every mutating tool's
            // idempotency_key sits at the top level (instancePath = '',
            // pointer = '/idempotency_key'). If a future spec revision
            // ever nests this field under another object, the new pointer
            // (`/foo/idempotency_key`) won't match this filter and the
            // strict-mode failure will correctly bubble up — drift is
            // surfaced rather than silently swallowed.
            let issues =
              idempotencyDisabled && requestIsStateChanging
                ? outcome.issues.filter(
                    i =>
                      !(
                        i.keyword === 'required' &&
                        i.pointer === '/idempotency_key' &&
                        !validationDiagnosticsTruncated([i])
                      )
                  )
                : outcome.issues;
            if (toolName === 'sync_accounts' && effectiveFrameworkRequestValidationMode === 'strict') {
              const eventIssues = issues.filter(isAccountNotificationEventIssue);
              // Do not construct account identities from otherwise malformed
              // entries; strict mode rejects the remaining issues below. Sole
              // event-type failures become account rows instead of a
              // request-level rejection. Warn mode stays advisory, as in 14.0:
              // the full request reaches the handler with a logged warning.
              if (eventIssues.length > 0 && eventIssues.length === issues.length) {
                const failedRows = accountNotificationFailureRows(
                  params.accounts,
                  eventIssues,
                  params.delete_missing === true
                );
                // Older releases require brand/operator on failed rows and
                // cannot represent an opaque settings-update account reference.
                // Keep request-level validation when the negotiated response
                // cannot express these failures, before any sibling can commit.
                if (
                  validateResponse(
                    'sync_accounts',
                    { accounts: [...failedRows.values()] },
                    requestRelease.validationVersion
                  ).valid
                ) {
                  notificationFailureRows = failedRows;
                  issues = [];
                }
              }
            }
            if (issues.length > 0) {
              if (effectiveFrameworkRequestValidationMode === 'strict') {
                // Thread `exposeSchemaPath` the same way response-side does
                // so request-side schemaPath also ships in dev and stays
                // gated in production. Prior to this, request-side silently
                // stripped schemaPath even in dev — asymmetric with response-side.
                const payload = buildAdcpValidationErrorPayload(toolName, 'request', issues, {
                  exposeSchemaPath: exposeErrorDetails,
                  rootSchemaId: outcome.schemaId,
                });
                return finalize(adcpError(frameworkRequestRejectionCode(outcome), payload));
              }
              logger.warn(
                `Schema validation warning (request) for ${toolName}: ${formatIssues(issues, 3, { rootSchemaId: outcome.schemaId })}`,
                {
                  tool: toolName,
                  issues,
                }
              );
            }
          }
        }

        if (config.identity33) {
          try {
            await config.identity33.authorize(ctx, toolName, params);
          } catch (error) {
            // A trust-record outage is retryable, never a denial.
            if (error instanceof TrustRecordUnavailableError)
              return finalize(adcpError('SERVICE_UNAVAILABLE', { message: error.message, recovery: 'transient' }));
            if (error instanceof IdentityAuthorizationError)
              return finalize(
                adcpError('PERMISSION_DENIED', {
                  message: error.message,
                  ...(error.details && { details: { ...error.details } }),
                })
              );
            if (error instanceof AdcpError) return finalize(projectThrownAdcpError(error));
            return finalize(adcpError('PERMISSION_DENIED', { message: 'Agent authorization failed' }));
          }
        }

        // --- Account resolution ---
        let unresolvedAccountPassThrough = false;
        // AdCP 3.3 requires unresolved discovery references to fail closed.
        // Keep the explicit legacy compatibility policy on older routes.
        const requireVerifiedAccountReferences =
          strictAccountReferences || isAdcpVersionAtLeast(requestRelease.validationVersion, '3.3.0-beta.0');
        // `list_accounts.account` is a filter. Strict mode treats it as one;
        // the SDK 14.0 default still resolves it as the request's account.
        const suppliedAccountRef =
          hasAccount && params.account != null && !(requireVerifiedAccountReferences && toolName === 'list_accounts');
        if (suppliedAccountRef && toolName === 'list_accounts') {
          warnAccountReferenceDeprecation(
            logger,
            'ADCP_LIST_ACCOUNTS_FILTER_RESOLVED',
            '[adcp/createAdcpServer] DEPRECATED: list_accounts.account is resolved as the request account ' +
              '(SDK 14.0 behavior). AdCP 3.3 routes, or strictAccountReferences: true, treat it as a ' +
              'filter: resolveAccount is not called for it and ctx.account comes from resolveAccountFromAuth.',
            { tool: toolName }
          );
        }
        if (suppliedAccountRef && resolveAccount) {
          try {
            const account = await resolveAccount(
              params.account,
              withImmutableServedAdcpVersion(
                {
                  toolName: toolName as AdcpServerToolName,
                  provisioning: isAccountProvisioningTask(toolName),
                  authInfo: ctx.authInfo,
                  ...(ctx.agent != null && { agent: ctx.agent }),
                  input: params,
                },
                requestRelease.validationVersion
              )
            );
            if (account == null) {
              logger.warn('Account not found', { tool: toolName, account: params.account });
              return finalize(
                adcpError('ACCOUNT_NOT_FOUND', {
                  message: 'The specified account does not exist',
                  field: 'account',
                  suggestion: 'Use list_accounts to discover available accounts, or sync_accounts to create one',
                })
              );
            }
            ctx.account = account;
          } catch (err) {
            // Typed errors propagate verbatim — both the already-projected
            // envelope shape (`isThrownAdcpError`) and the raw class throw
            // (`AdcpError instanceof`). Resolvers can surface
            // `INVALID_REQUEST` for inline `account_id` against an
            // `'implicit'`-resolution platform (#1364), or any other typed
            // wire error, without coercion. Generic exceptions still
            // project to SERVICE_UNAVAILABLE so upstream leaks don't cross
            // the trust boundary.
            if (isThrownAdcpError(err)) return finalize(err);
            if (err instanceof AdcpError) {
              return finalize(projectThrownAdcpError(err));
            }
            const reason = err instanceof Error ? err.message : String(err);
            logger.error('Account resolution failed', { tool: toolName, error: reason });
            return finalize(
              adcpError('SERVICE_UNAVAILABLE', {
                message: 'Account resolution failed',
                ...(exposeErrorDetails && { details: { reason: redactCredentialPatterns(reason) } }),
              })
            );
          }
        } else if (suppliedAccountRef) {
          // An auth-derived resolver cannot authorize an arbitrary
          // buyer-supplied reference. The rc.7 `list_creative_formats`
          // selector has always been refused; other tools keep the SDK 14.0
          // pass-through unless the seller opts in to strict references.
          if (requireVerifiedAccountReferences || toolName === 'list_creative_formats') {
            return finalize(
              adcpError('ACCOUNT_NOT_FOUND', {
                message: 'The specified account cannot be resolved',
                field: 'account',
                suggestion:
                  'The seller must configure resolveAccount to authorize supplied references; use list_accounts to discover an authorized account',
              })
            );
          }
          if (toolName !== 'list_accounts') {
            warnAccountReferenceDeprecation(
              logger,
              'ADCP_UNRESOLVED_ACCOUNT_REFERENCE',
              '[adcp/createAdcpServer] DEPRECATED: a request carried a buyer-supplied account reference, but no ' +
                'resolveAccount is configured. The reference reached the handler unverified (ctx.account is ' +
                'undefined). AdCP 3.3 routes refuse it with ACCOUNT_NOT_FOUND. Configure a ' +
                'reference-aware resolveAccount that returns null for unknown or unauthorized references, then ' +
                'set strictAccountReferences: true. See ' +
                'https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/account-resolution.md',
              { tool: toolName }
            );
          }
          unresolvedAccountPassThrough = true;
        } else if (!suppliedAccountRef && resolveAccountFromAuth) {
          // Auth-derived path for tools without a supplied `account` field
          // (provide_performance_feedback, list_creative_formats, the
          // `tasks/get` polling path). Single-tenant agents return their
          // singleton; principal-keyed agents look up by authInfo. A `null`
          // return is allowed for publisher-wide tools whose schema has no
          // account field. Framework-known account-required tools fail below
          // with the shared correctable ACCOUNT_REQUIRED envelope.
          try {
            const account = await resolveAccountFromAuth(
              withImmutableServedAdcpVersion(
                {
                  toolName: toolName as AdcpServerToolName,
                  provisioning: isAccountProvisioningTask(toolName),
                  authInfo: ctx.authInfo,
                  ...(ctx.agent != null && { agent: ctx.agent }),
                  input: params,
                },
                requestRelease.validationVersion
              )
            );
            if (account != null) ctx.account = account;
          } catch (err) {
            // Typed auth-derived failures propagate. For a framework-known
            // account-required mutation, ACCOUNT_NOT_FOUND is projected to
            // ACCOUNT_REQUIRED because no buyer reference was supplied. An
            // anonymous compact call instead falls through so AUTH_MISSING
            // retains precedence over account recovery guidance.
            const compactAccountRequired =
              requireCompactMutationAccountScope && COMPACT_MEDIA_BUY_MUTATION_TOOLS.has(toolName);
            const hasAuthenticatedPrincipal = authenticatedPrincipalForContext(ctx.authInfo, ctx.agent) !== undefined;
            const anonymousCompactNotFound =
              compactAccountRequired && !hasAuthenticatedPrincipal && isAuthDerivedAccountNotFound(err);
            if (!anonymousCompactNotFound) {
              const projected = projectAuthDerivedAccountError(
                err,
                toolName,
                compactAccountRequired && hasAuthenticatedPrincipal
              );
              if (projected !== undefined) return finalize(projected);
              const reason = err instanceof Error ? err.message : String(err);
              logger.error('Auth-derived account resolution failed', { tool: toolName, error: reason });
              return finalize(
                adcpError('SERVICE_UNAVAILABLE', {
                  message: 'Account resolution failed',
                  ...(exposeErrorDetails && { details: { reason: redactCredentialPatterns(reason) } }),
                })
              );
            }
          }
        }

        if (
          (toolName === 'get_products' || toolName === 'list_products') &&
          capConfig?.account?.requiredForProducts &&
          ctx.account == null &&
          // A supplied reference the compatibility pass-through handed to the
          // handler satisfies the seller's declared requirement.
          !unresolvedAccountPassThrough
        ) {
          if (!requireVerifiedAccountReferences) {
            warnAccountReferenceDeprecation(
              logger,
              'ADCP_REQUIRED_FOR_PRODUCTS_NOT_ENFORCED',
              '[adcp/createAdcpServer] DEPRECATED: this seller declares account.required_for_products, but ' +
                `${toolName} ran without an account (SDK 14.0 behavior). AdCP 3.3 routes, or ` +
                'strictAccountReferences: true, refuses it with ACCOUNT_REQUIRED.',
              { tool: toolName }
            );
          } else {
            return finalize(
              adcpError('ACCOUNT_REQUIRED', {
                message: 'This seller requires an account for product discovery',
                field: 'account',
                suggestion: 'Provision an account with sync_accounts or discover one with list_accounts',
              })
            );
          }
        }

        // --- Sandbox-only enforcement (Phase 1.5 of #1269) ---
        // Runs after account resolution so we can compare the resolved
        // account's `sandbox` flag against the agent's `sandbox_only`
        // capability. Account-less tools (provide_performance_feedback,
        // list_creative_formats, etc.) pass the gate — they don't
        // operate on a specific account, so the sandbox/production axis
        // doesn't apply.
        //
        // Defense-in-depth for test agents (CI runners, internal QA
        // agents, partner pre-prod environments): if a sandbox-only
        // agent's credential leaks, blast radius is bounded to sandbox
        // accounts. Production agents leave `sandbox_only` unset.
        // Strict-by-default: any non-Account shape (legacy v5 adopters,
        // bespoke account types) lacking the `sandbox` field reads as
        // `undefined !== true → reject`. That's correct: a sandbox-only
        // agent operating against an unknown-shape account is the
        // case where rejection is the safe default — adopters who want
        // to opt in either flip the agent's `sandbox_only` off or
        // populate `sandbox: true` on their resolved account.
        if (
          ctx.agent?.sandbox_only === true &&
          ctx.account !== undefined &&
          (ctx.account as { sandbox?: boolean }).sandbox !== true
        ) {
          return finalize(
            adcpError('PERMISSION_DENIED', {
              message: 'Buyer agent is sandbox-only; this request targets a non-sandbox account.',
              recovery: 'terminal',
              details: { scope: 'agent', reason: 'sandbox-only' },
            })
          );
        }

        // --- Session key resolution ---
        if (resolveSessionKey) {
          try {
            const sessionKey = await resolveSessionKey(
              withImmutableServedAdcpVersion(
                {
                  toolName: toolName as AdcpServerToolName,
                  params,
                  account: ctx.account,
                  ...(ctx.agent != null && { agent: ctx.agent }),
                },
                requestRelease.validationVersion
              )
            );
            if (sessionKey !== undefined) ctx.sessionKey = sessionKey;
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            logger.error('Session key resolution failed', { tool: toolName, error: reason });
            return finalize(
              adcpError('SERVICE_UNAVAILABLE', {
                message: 'Session key resolution failed',
                ...(exposeErrorDetails && { details: { reason: redactCredentialPatterns(reason) } }),
              })
            );
          }
        }

        // `sync_reporting_status` deposits a receipt for the calling consumer and
        // is namespaced by that identity in `resolveExtraScope`. Without a
        // derivable canonical principal every such caller would collapse into
        // one namespace, so a second caller's identical request would be served
        // the first's cached response and never record its own receipt. Refuse
        // before the idempotency lookup rather than scope on nothing.
        //
        // The requirement holds whatever resolves the *idempotency* principal. An
        // earlier revision skipped the gate when a `resolveIdempotencyPrincipal`
        // was configured, which disabled it everywhere:
        // `createAdcpServerFromPlatform` always installs a default resolver, and
        // that default falls back to `sessionKey` and then `account.id` --
        // values several consumers on one account share, and which are absent
        // entirely for an anonymous caller. Only a live replay store can serve
        // one caller's response to another, so a deployment with idempotency
        // disabled keeps its existing dispatch.
        //
        // What is required depends on who names the consumer. A configured
        // `resolveReportingConsumerId` *is* the authoritative mapping, so an
        // authenticated caller only has to be authenticated: a custom
        // authenticator may identify its consumer entirely through
        // `authInfo.operator` or `authInfo.extra` and carry no credential kind,
        // client id or registered agent, and demanding a canonical credential
        // identity rejected exactly the deployments that had told the framework
        // how to name the consumer. Without that resolver the canonical
        // credential identity is the namespace, so it is required.
        if (
          (toolName === 'sync_reporting_status' || toolName === 'sync_reporting_receipts') &&
          idempotency !== undefined
        ) {
          const namedByResolver = resolveReportingConsumerId !== undefined;
          const unidentified = namedByResolver
            ? ctx.authInfo === undefined && ctx.agent === undefined
            : reportingConsumerPrincipalForContext(ctx.authInfo, ctx.agent) === undefined;
          if (unidentified) {
            return finalize(
              adcpError('AUTH_MISSING', {
                message: `${toolName} requires an authenticated caller principal`,
              })
            );
          }
        }
        // The receipt is deposited for the resolved reporting consumer, so that
        // is the identity the replay namespace has to carry. The credential is
        // only a proxy for it: two operator seats can share one OAuth
        // client_id and still be distinct consumers.
        let reportingConsumerIdentity: string | undefined;
        if (
          (toolName === 'sync_reporting_status' || toolName === 'sync_reporting_receipts') &&
          idempotency !== undefined &&
          resolveReportingConsumerId
        ) {
          try {
            const resolved = await resolveReportingConsumerId(ctx, params);
            if (typeof resolved !== 'string' || resolved.length === 0 || resolved.length > 255) {
              throw new Error('resolveReportingConsumerId must return a durable id of 1-255 characters');
            }
            reportingConsumerIdentity = resolved;
          } catch (err) {
            if (err instanceof AdcpError) return finalize(projectThrownAdcpError(err));
            const reason = err instanceof Error ? err.message : String(err);
            logger.error('Reporting consumer resolution failed', { tool: toolName, error: reason });
            return finalize(
              adcpError('SERVICE_UNAVAILABLE', {
                message: 'Reporting consumer resolution failed',
                ...(exposeErrorDetails && { details: { reason: redactCredentialPatterns(reason) } }),
              })
            );
          }
        }
        const callerScopedResolver =
          config.identity33 &&
          (toolName === 'get_principal' || (toolName === 'sync_principal' && params.dry_run === true)) &&
          isIdentity33UnboundContext(ctx)
            ? undefined
            : toolName === 'sync_agent_notification_configs'
              ? config.protocol?.resolveScope
              : toolName === 'get_principal' || toolName === 'sync_principal'
                ? config.protocol?.resolvePrincipalScope
                : undefined;
        if (callerScopedResolver || toolName === 'report_plan_adjustment') {
          if (ctx.authInfo === undefined && ctx.agent === undefined) {
            return finalize(
              adcpError('AUTH_MISSING', {
                message: `${toolName} requires an authenticated caller principal`,
              })
            );
          }
          try {
            const scope =
              toolName === 'report_plan_adjustment'
                ? await config.governance!.resolveReportPlanAdjustmentScope!(ctx, params)
                : await callerScopedResolver!(ctx, params as never);
            if (!scope?.tenant_id || !scope.principal_id) {
              throw new Error('scope resolver must return non-empty tenant_id and principal_id');
            }
            ctx.callerMutationScope = Object.freeze({ ...scope });
          } catch (err) {
            if (err instanceof AdcpError) return finalize(projectThrownAdcpError(err));
            const reason = err instanceof Error ? err.message : String(err);
            logger.error('Caller-scoped mutation resolution failed', { tool: toolName, error: reason });
            return finalize(
              adcpError('SERVICE_UNAVAILABLE', {
                message: 'Caller-scoped mutation resolution failed',
                ...(exposeErrorDetails && { details: { reason: redactCredentialPatterns(reason) } }),
              })
            );
          }
        }

        // Proposal discovery is account-private even with schema validation off.
        if (toolName === 'list_proposals') {
          if (authenticatedPrincipalForContext(ctx.authInfo, ctx.agent) === undefined)
            return finalize(
              adcpError('AUTH_MISSING', { message: 'list_proposals requires an authenticated buyer principal' })
            );
          if (ctx.account == null) return finalize(accountRequiredError(toolName));
        }

        // Compact lifecycle mutations are account- and principal-scoped.
        // Enforce both before idempotency lookup: a cache hit returns without
        // invoking the adopter handler, so a handler-only gate would allow an
        // unauthenticated retry to receive a prior authenticated response
        // whenever a custom principal resolver collapses their namespaces.
        if (COMPACT_MEDIA_BUY_MUTATION_TOOLS.has(toolName)) {
          if (authenticatedPrincipalForContext(ctx.authInfo, ctx.agent) === undefined) {
            return finalize(
              adcpError('AUTH_MISSING', {
                message: `${toolName} requires an authenticated buyer principal`,
              })
            );
          }
          if (requireCompactMutationAccountScope && ctx.account == null) {
            if (params.account != null) {
              return finalize(
                adcpError('ACCOUNT_NOT_FOUND', {
                  message: 'The specified account does not exist',
                  field: 'account',
                })
              );
            }
            return finalize(accountRequiredError(toolName));
          }
        }

        if (toolName === 'refine_proposals') {
          if (ctx.authInfo === undefined && ctx.agent === undefined) {
            return finalize(
              adcpError('AUTH_MISSING', {
                message: 'refine_proposals requires an authenticated buyer principal',
              })
            );
          }
          try {
            const scope = await config.proposalNegotiation!.resolveScope(ctx);
            if (!scope?.tenant_id || !scope.principal_id) {
              throw new Error('resolveScope must return non-empty tenant_id and principal_id');
            }
            ctx.proposalRefinementScope = Object.freeze({ ...scope });
          } catch (err) {
            if (err instanceof AdcpError) return finalize(projectThrownAdcpError(err));
            const reason = err instanceof Error ? err.message : String(err);
            logger.error('Proposal refinement scope resolution failed', { tool: toolName, error: reason });
            return finalize(
              adcpError('SERVICE_UNAVAILABLE', {
                message: 'Proposal refinement scope resolution failed',
                ...(exposeErrorDetails && { details: { reason: redactCredentialPatterns(reason) } }),
              })
            );
          }
        }

        // AdCP 3.3: a seller without media_buy.features.creative_start_policy
        // MUST refuse an opted-in package before mutation (#3649). Runs
        // whatever the validation mode, and before the replay lookup so a
        // cached response never answers it. Handlers see the server's release,
        // so the gate applies when that release is 3.3 or later. `false` and
        // omission pass without reading capabilities. The declaration is this
        // server's own capabilities (per tenant under createTenantRegistry).
        if (toolName === 'control_media_buy' && handlerRunsAdcp33) {
          const optedIn = creativeStartPolicyOptInFields(params);
          if (optedIn.length > 0 && !declaresCreativeStartPolicy(capabilitiesData)) {
            return finalize(
              adcpError('UNSUPPORTED_FEATURE', {
                ...undeclaredCreativeStartPolicyRefusal(optedIn),
                mutation_outcome: 'not_applied',
              })
            );
          }
        }

        // --- idempotency_key shape gate (runs even in disabled mode) ---
        // Defense-in-depth against buyers that bypass MCP schema
        // validation (different transport, bespoke client) AND against
        // disabled-mode environments where the replay middleware below is
        // skipped. Low-entropy keys pollute the cache and enable
        // enumeration; keys containing the internal scope-separator byte
        // would collide with the cache's scope tuple. Even in disabled
        // mode (no cache, no enforcement) a malformed key flowing into
        // handler logs is a debuggability hazard — so we reject the
        // shape whenever a key was supplied, regardless of whether the
        // replay middleware will execute. Missing-key enforcement
        // remains scoped to the middleware below (gated on `idempotency`),
        // so disabled mode tolerates absence per the schema-filter
        // contract earlier in this dispatcher.
        if (
          (requestIsStateChanging || requestUsesOptionalIdempotency) &&
          hasIdempotencyKeyField &&
          (typeof params.idempotency_key !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(params.idempotency_key))
        ) {
          return finalize(
            adcpError('INVALID_REQUEST', {
              message: 'idempotency_key must match the spec pattern ^[A-Za-z0-9_.:-]{16,255}$',
              field: 'idempotency_key',
            })
          );
        }

        // --- Idempotency (mutating tools + get_products proposal finalize) ---
        let idempotencyCheck:
          | { key: string; principal: string; payloadHash: string; claimToken: string; extraScope?: string }
          | undefined;
        if (idempotency && requestUsesReplay) {
          const key = suppliedIdempotencyKey;
          if (!key) {
            return finalize(
              adcpError('INVALID_REQUEST', {
                message: 'idempotency_key is required on state-changing requests',
                field: 'idempotency_key',
              })
            );
          }
          // Pattern check already ran in the shape gate above. By this
          // point `key` is guaranteed to match IDEMPOTENCY_KEY_PATTERN.
          const callerMutationPrincipal = ctx.callerMutationScope
            ? JSON.stringify([
                ctx.callerMutationScope.tenant_id,
                ctx.callerMutationScope.principal_id,
                ctx.callerMutationScope.account_id ?? null,
              ])
            : undefined;
          const resolvedPrincipal =
            (resolveIdempotencyPrincipal
              ? resolveIdempotencyPrincipal(ctx, params, toolName as AdcpServerToolName)
              : (callerMutationPrincipal ?? ctx.sessionKey)) ?? '';
          const serveScope = (server as unknown as Record<symbol, unknown>)[ADCP_SERVE_IDEMPOTENCY_SCOPE];
          const principal =
            resolvedPrincipal && typeof serveScope === 'string' && serveScope.length > 0
              ? JSON.stringify([serveScope, resolvedPrincipal])
              : resolvedPrincipal;
          if (!principal) {
            logger.error('Idempotency principal unresolved', { tool: toolName });
            return finalize(
              adcpError('SERVICE_UNAVAILABLE', {
                message:
                  'Idempotency principal could not be resolved — configure resolveSessionKey or resolveIdempotencyPrincipal',
              })
            );
          }
          // SI `si_send_message` is scoped per-session — the same key under
          // two different sessions must not replay into each other. The
          // caller's session_id enters the scope tuple so each session has
          // its own idempotency namespace.
          const extraScope = resolveExtraScope(
            toolName,
            params,
            ctx.account,
            ctx.sessionKey,
            ctx.proposalRefinementScope,
            ctx.callerMutationScope,
            // The resolved reporting consumer when the deployment can name it,
            // and otherwise the canonical credential identity, so callers
            // differing only by credential -- including two behind one
            // registered buyer agent -- do not share a replay namespace.
            reportingConsumerIdentity !== undefined
              ? `consumer:${reportingConsumerIdentity}`
              : reportingConsumerPrincipalForContext(ctx.authInfo, ctx.agent)
          );
          const idempotencyPayload = buildIdempotencyPayload(toolName, params, ctx.account, ctx.sessionKey);

          try {
            const checkResult = await idempotency.check({ principal, key, payload: idempotencyPayload, extraScope });
            if (checkResult.kind === 'replay') {
              // The cache stores the already-formatted envelope (so
              // non-deterministic wrap fields like `confirmed_at` are
              // pinned to the first execution's values). Clone before
              // mutating so envelope stamps (replayed, echo-back context)
              // don't leak into the cache — the backend also clones on
              // read, but belt-and-suspenders: handler-returned objects
              // can alias pieces of the formatted envelope.
              // A response an earlier SDK version cached gets today's governance
              // agent form, as a fresh response would.
              const cachedFormatted = withFormattedGovernanceAgents(
                cloneFormattedResponse(checkResult.response as McpToolResponse)
              );
              // A response cached before AdCP 3.3 platform identifier dual
              // emission carries one name; give it the names the request's
              // release defines, as a fresh response would.
              if (
                toolHasPlatformIdRows(toolName) &&
                !isErrorEnvelope(cachedFormatted) &&
                cachedFormatted.structuredContent
              ) {
                const projected = projectPlatformIdsForRelease(
                  cachedFormatted.structuredContent,
                  requestRelease.validationVersion
                );
                if (projected !== cachedFormatted.structuredContent) {
                  const mirrors = contentTextMirrorsStructuredContent(
                    cachedFormatted,
                    cachedFormatted.structuredContent
                  );
                  cachedFormatted.structuredContent = projected;
                  syncContentJsonText(cachedFormatted, projected, mirrors);
                }
              }
              // Only stamp `replayed: true` on success envelopes — the
              // field is defined for successful replays, and transient
              // error cache entries (VALIDATION_ERROR from strict-mode
              // drift) are retry-storm guards, not spec replays. Those are
              // error envelopes; a cached `status` can be a 3.0 decision
              // such as a rejected `acquire_rights`, which is a success.
              if (!isErrorEnvelope(cachedFormatted) || isAdcpErrorCode(cachedFormatted, 'COMMITTED_RESOURCE_PURGED')) {
                stampReplayed(cachedFormatted);
              }
              // The cached envelope has already passed through the adopter's
              // response enhancer. Reapply only protocol-owned per-request
              // stamps here: enhancers may be non-idempotent (for example,
              // appending audit metadata), so invoking one again would make
              // a replay differ from the original response.
              return finalizeProtocolEnvelope(cachedFormatted);
            }
            if (checkResult.kind === 'conflict') {
              return finalize(
                adcpError('IDEMPOTENCY_CONFLICT', {
                  message:
                    'idempotency_key was used earlier with a different canonical payload. Do not blindly retry with a fresh key: reconcile the prior operation by natural key, then continue only after confirming whether it succeeded.',
                })
              );
            }
            if (checkResult.kind === 'expired') {
              return finalize(
                adcpError('IDEMPOTENCY_EXPIRED', {
                  message: `idempotency_key is past the seller's replay window (${idempotency.ttlSeconds}s). Use a fresh UUID v4, or look up the resource by natural key if the prior call succeeded.`,
                })
              );
            }
            if (checkResult.kind === 'in-flight') {
              // A parallel request is currently executing this same key.
              // Surface AdCP 3.1's `IDEMPOTENCY_IN_FLIGHT` with a transient
              // recovery + store-derived `retry_after`. Buyer SDKs that
              // already auto-retry transient + retry_after replay shortly;
              // the prior request either lands the cached response or
              // (different payload) triggers IDEMPOTENCY_CONFLICT.
              return finalize(
                adcpError('IDEMPOTENCY_IN_FLIGHT', {
                  message: 'A parallel request with the same idempotency_key is still in flight. Retry shortly.',
                  recovery: 'transient',
                  retry_after: checkResult.retryAfterSeconds,
                })
              );
            }
            idempotencyCheck = {
              key,
              principal,
              payloadHash: checkResult.payloadHash,
              claimToken: checkResult.claimToken,
              extraScope,
            };
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            logger.error('Idempotency check failed', { tool: toolName, error: reason });
            return finalize(
              adcpError('SERVICE_UNAVAILABLE', {
                message: 'Idempotency check failed',
                ...(exposeErrorDetails && { details: { reason: redactCredentialPatterns(reason) } }),
              })
            );
          }
        }

        // Keep the request owner fence alive for the entire handler and
        // response-publication path. Without renewal, a mutation running
        // longer than the 120-second claim lease could be reclaimed and
        // executed concurrently by a retry. Renewal is serialized so a
        // slow backend cannot accumulate overlapping timer callbacks; the
        // final save/release CAS remains the authoritative ownership check.
        let claimRenewalTimer: ReturnType<typeof setInterval> | undefined;
        let claimRenewalPending: Promise<void> | undefined;
        if (idempotencyCheck && idempotency) {
          const renewClaim = () => {
            if (claimRenewalPending) return;
            claimRenewalPending = idempotency
              .renew({
                principal: idempotencyCheck.principal,
                key: idempotencyCheck.key,
                claimToken: idempotencyCheck.claimToken,
                extraScope: idempotencyCheck.extraScope,
              })
              .catch(err => {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('Idempotency claim renewal failed; final publication will re-check ownership', {
                  tool: toolName,
                  error: reason,
                });
              })
              .finally(() => {
                claimRenewalPending = undefined;
              });
          };
          claimRenewalTimer = setInterval(renewClaim, IDEMPOTENCY_CLAIM_RENEW_INTERVAL_MS);
          if (typeof claimRenewalTimer === 'object' && 'unref' in claimRenewalTimer) claimRenewalTimer.unref();
        }

        // --- Handler ---
        let mutationHandlerCompleted = false;
        const acceptedAccountIndices: number[] | undefined =
          notificationFailureRows.size > 0
            ? params.accounts.flatMap((_entry: unknown, index: number) =>
                notificationFailureRows.has(index) ? [] : [index]
              )
            : undefined;
        const restoreHandlerErrorIndices = (response: McpToolResponse) =>
          acceptedAccountIndices === undefined
            ? response
            : restoreSyncAccountEnvelopeErrorIndices(response, acceptedAccountIndices);
        try {
          if (webhookEmitter) {
            const tenantScope = webhookTenantScopeForContext(ctx);
            const scopedEmitter =
              tenantScope === undefined ? configuredWebhookEmitter! : webhookEmitter.forTenantScope(tenantScope);
            const profileBindings = ['push_notification_config', 'reporting_webhook', 'artifact_webhook'].flatMap(
              field => {
                const value = params[field] as
                  | { url?: string; signing_profile?: 'adcp/webhook-signing/v1' | 'web-bot-auth' }
                  | undefined;
                return value?.url && value.signing_profile ? [{ url: value.url, profile: value.signing_profile }] : [];
              }
            );
            ctx.emitWebhook = delivery =>
              scopedEmitter.emit({
                ...delivery,
                ...(delivery.signingProfile === undefined &&
                  profileBindings.some(binding => binding.url === delivery.url) && {
                    signingProfile: profileBindings.find(binding => binding.url === delivery.url)!.profile,
                  }),
              });
          }
          // Preserve the original params through authorization and replay
          // lookup above. Filter only at dispatch, so the replay fingerprint
          // includes rejected entries and they never reach a subscriber writer.
          const handlerParams =
            notificationFailureRows.size === 0
              ? params
              : {
                  ...params,
                  accounts: params.accounts.filter(
                    (_entry: unknown, index: number) => !notificationFailureRows.has(index)
                  ),
                };
          const upgraded = translatesRelease
            ? upgradeRequest(toolName, handlerParams, {
                fromVersion: requestRelease.validationVersion,
                toVersion: adcpVersion,
              })
            : undefined;
          if (upgraded && upgraded.drifts.length > 0) {
            logger.debug(`Converted ${toolName} request up to AdCP ${adcpVersion}`, {
              tool: toolName,
              drifts: upgraded.drifts,
            });
            reportVersionTranslation({
              tool: toolName,
              direction: 'request',
              fromVersion: requestRelease.validationVersion,
              toVersion: adcpVersion,
              drifts: upgraded.drifts,
            });
          }
          // Handlers are written against the SDK's types, so they see the
          // listing names of the release those are generated from, whatever
          // the pinned release's schemas call them.
          const inHandlerNames = <T>(value: T): T =>
            listingVocabularyForRelease(adcpVersion) === GENERATED_LISTING_VOCABULARY
              ? value
              : renameListingVocabulary(value, GENERATED_LISTING_VOCABULARY);
          const result =
            notificationFailureRows.size > 0 && handlerParams.accounts.length === 0
              ? { accounts: [], ...(params.dry_run === true && { dry_run: true }) }
              : await handler(inHandlerNames(upgraded ? upgraded.params : handlerParams), ctx);
          mutationHandlerCompleted = true;
          // Narrow Error / Submitted arms of the *Response union before
          // reaching the success-arm builder: wrap() on an Error payload
          // would still serialize it but apply success-shaped defaults
          // (revision, confirmed_at, 'Media buy undefined created') to
          // a shape that doesn't have those fields. Routing here keeps
          // the wire shape correct regardless of which arm the handler
          // chose to return.
          let formatted: McpToolResponse;
          if (isFormattedResponse(result)) {
            formatted = result;
          } else if (isSubmittedEnvelope(result)) {
            formatted = wrapSubmittedEnvelope(result);
          } else if (isErrorArm(result)) {
            // Log-warn (always) on spec-violating Error items — required
            // `code`/`message` are spec-mandatory on core/error.json. We
            // must fail closed here: error envelopes skip response-schema
            // validation, and blindly wrapping malformed primitives can leak
            // secret-bearing strings in `errors[]`.
            const malformed = (result.errors as unknown[]).some(
              e =>
                e == null ||
                typeof e !== 'object' ||
                typeof (e as Record<string, unknown>).code !== 'string' ||
                typeof (e as Record<string, unknown>).message !== 'string'
            );
            if (malformed) {
              logger.warn(`Handler returned ${toolName} Error arm with spec-violating errors[]`, {
                tool: toolName,
                count: (result.errors as unknown[]).length,
              });
              const errPayload = buildAdcpValidationErrorPayload(
                toolName,
                'response',
                [
                  {
                    pointer: '/errors',
                    message: 'must contain Error objects with string code and message fields',
                    keyword: 'type',
                    schemaPath: '#/properties/errors/items',
                    hint: 'Return errors as `{ code, message }` objects; do not return raw strings or exception values.',
                  },
                ],
                { exposeSchemaPath: exposeErrorDetails }
              );
              formatted = adcpError('VALIDATION_ERROR', errPayload);
            } else {
              formatted = wrapErrorArm(result);
            }
          } else {
            formatted = wrap(result);
          }
          formatted = restoreHandlerErrorIndices(formatted);

          if (
            notificationFailureRows.size > 0 &&
            !isErrorResponse(formatted) &&
            !(Array.isArray(formatted.structuredContent?.errors) && formatted.structuredContent?.accounts === undefined)
          ) {
            // Adopters may return cached or frozen formatted responses. The
            // JSON mirror update below must never modify handler-owned data.
            formatted = cloneFormattedResponse(formatted);
            const body = formatted.structuredContent!;
            // Platform policy errors use request-relative accounts[i] paths.
            // Restore those indices after removing notification-invalid rows.
            const acceptedRows = Array.isArray(body.accounts)
              ? body.accounts.map(row => restoreSyncAccountErrorIndices(row, acceptedAccountIndices!))
              : body.accounts;
            const submitted = isSubmittedEnvelope(body);
            let accounts: Record<string, unknown>[];
            if (submitted) {
              if (acceptedRows !== undefined && !Array.isArray(acceptedRows)) {
                throw new Error('sync_accounts submitted accounts must be an array when present');
              }
              // Report terminal validation failures in the acknowledgement.
              // Accepted entries remain pending under the adopter's task_id;
              // the framework does not own their eventual task completion.
              accounts = [
                ...(Array.isArray(acceptedRows) ? acceptedRows : []),
                ...[...notificationFailureRows.entries()].sort(([a], [b]) => a - b).map(([, row]) => row),
              ];
            } else {
              if (!Array.isArray(acceptedRows) || acceptedRows.length !== handlerParams.accounts.length) {
                throw new Error('sync_accounts handler must return one result row for each accepted account entry');
              }
              let acceptedIndex = 0;
              accounts = params.accounts.map(
                (_entry: unknown, index: number) => notificationFailureRows.get(index) ?? acceptedRows[acceptedIndex++]
              );
            }
            const merged = { ...body, accounts };
            if (isFormattedResponse(result)) {
              const mirrorsStructuredContent = contentTextMirrorsStructuredContent(formatted, body);
              formatted = { ...formatted, structuredContent: wrap(merged).structuredContent };
              syncContentJsonText(formatted, formatted.structuredContent!, mirrorsStructuredContent);
            } else {
              const rejected = accounts.filter(row => row.action === 'failed').length;
              const synced = accounts.length - rejected;
              const summary = submitted
                ? typeof body.message === 'string'
                  ? body.message
                  : `Task ${body.task_id} submitted`
                : `Synced ${synced} account${synced === 1 ? '' : 's'}`;
              formatted = wrap(merged, `${summary}; ${rejected} account${rejected === 1 ? '' : 's'} rejected`);
            }
          }

          // --- Test-controller bridge: augment read-side tools with seeded fixtures. ---
          // Each per-tool callback (`getSeededProducts`, `getSeededCreatives`, ...)
          // is opt-in by presence on the bridge interface. All callbacks share the
          // same triply-gated contract:
          //   1. The bridge is registered AND has the matching callback;
          //   2. The handler returned a success envelope (not an `adcp_error`);
          //   3. The request carries a sandbox marker (account.sandbox === true or
          //      context.sandbox === true) AND the applicable resolver produced
          //      a trusted account in sandbox/mock mode (legacy sandbox:true is
          //      accepted during migration). Unresolved accounts fail closed.
          // For array-collection tools, seeded entries append to the handler's
          // response with seeded winning on id collision (same as `getSeededProducts`).
          // `get_account_financials` is the exception — singleton response, so the
          // seeded entry REPLACES the handler payload when its `account.account_id`
          // matches the request's `account.account_id`.
          // Diagnostic for adopters chasing "why aren't my fixtures showing":
          // when the request carries a sandbox marker but the resolved account
          // is explicitly non-sandbox, the gate rejects silently. Emit a
          // `debug` line so the rejection is observable in dev logs without
          // adding noise to production traffic (where the gate's first check
          // — `isSandboxRequestForSeeding` — fails first and never reaches
          // this branch).
          if (
            testControllerBridge &&
            !isErrorResponse(formatted) &&
            isSandboxRequestForSeeding(params) &&
            ctx.account !== undefined &&
            !isSandboxOrMockAccount(ctx.account)
          ) {
            // Include the resolved account_id so the log line is self-
            // diagnostic — an adopter chasing "why aren't my fixtures
            // showing" can match the rejected account against their
            // resolveAccount source without correlating across log lines.
            // account_ids appear in normal request logs already; no new
            // PII surface.
            const resolvedAccountId =
              typeof ctx.account === 'object' &&
              ctx.account !== null &&
              typeof (ctx.account as { account_id?: unknown }).account_id === 'string'
                ? ((ctx.account as { account_id?: unknown }).account_id as string)
                : undefined;
            logger.debug(
              'test-controller bridge: request is sandbox-flagged but resolved account is not sandbox; skipping merge',
              { tool: toolName, resolved_account_id: resolvedAccountId }
            );
          }

          if (
            testControllerBridge &&
            !isErrorResponse(formatted) &&
            isSandboxRequestForSeeding(params) &&
            isSandboxOrMockAccount(ctx.account)
          ) {
            const bridgeCtx: TestControllerBridgeContext<TAccount> = { input: params, account: ctx.account };

            // get_products
            if (toolName === 'get_products' && testControllerBridge.getSeededProducts) {
              try {
                const rawSeeded = await testControllerBridge.getSeededProducts(bridgeCtx);
                const seeded = filterValidSeededProducts(rawSeeded, logger);
                if (seeded.length > 0) {
                  const sc = formatted.structuredContent as
                    | import('../types/tools.generated').GetProductsResponse
                    | undefined;
                  if (sc && typeof sc === 'object') {
                    const merged = mergeSeededProductsIntoResponse(sc, seeded);
                    formatted = wrap(merged, _getExplicitResponseSummary(formatted));
                    stampBridge(formatted, 'getSeededProducts', toolName, seeded.length);
                  }
                }
              } catch (err) {
                // Bridge failures are sandbox-only by construction, so logging +
                // returning the handler's response is the right default — a broken
                // test fixture shouldn't tank the request under test.
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededProducts failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // list_creatives
            else if (toolName === 'list_creatives' && testControllerBridge.getSeededCreatives) {
              try {
                const rawSeeded = await testControllerBridge.getSeededCreatives(bridgeCtx);
                const seeded = filterValidSeededCreatives(rawSeeded, logger);
                if (seeded.length > 0) {
                  const sc = formatted.structuredContent as
                    | import('../types/tools.generated').ListCreativesResponse
                    | undefined;
                  if (sc && typeof sc === 'object') {
                    const merged = mergeSeededCreativesIntoResponse(sc, seeded);
                    formatted = wrap(merged);
                    stampBridge(formatted, 'getSeededCreatives', toolName, seeded.length);
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededCreatives failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // get_media_buys
            else if (toolName === 'get_media_buys' && testControllerBridge.getSeededMediaBuys) {
              try {
                const rawSeeded = await testControllerBridge.getSeededMediaBuys(bridgeCtx);
                const seeded = filterValidSeededMediaBuys(rawSeeded, logger);
                if (seeded.length > 0) {
                  const sc = formatted.structuredContent as
                    | import('../types/tools.generated').GetMediaBuysResponse
                    | undefined;
                  if (sc && typeof sc === 'object') {
                    const merged = mergeSeededMediaBuysIntoResponse(sc, seeded);
                    formatted = wrap(merged);
                    stampBridge(formatted, 'getSeededMediaBuys', toolName, seeded.length);
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededMediaBuys failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // get_media_buy_delivery
            else if (toolName === 'get_media_buy_delivery' && testControllerBridge.getSeededMediaBuyDelivery) {
              try {
                const rawSeeded = await testControllerBridge.getSeededMediaBuyDelivery(bridgeCtx);
                const seeded = filterValidSeededMediaBuyDeliveries(rawSeeded, logger);
                if (seeded.length > 0) {
                  const sc = formatted.structuredContent as
                    | import('../types/tools.generated').GetMediaBuyDeliveryResponse
                    | undefined;
                  if (sc && typeof sc === 'object') {
                    const merged = mergeSeededMediaBuyDeliveryIntoResponse(sc, seeded);
                    formatted = wrap(merged);
                    stampBridge(formatted, 'getSeededMediaBuyDelivery', toolName, seeded.length);
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededMediaBuyDelivery failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // list_accounts
            else if (toolName === 'list_accounts' && testControllerBridge.getSeededAccounts) {
              try {
                const rawSeeded = await testControllerBridge.getSeededAccounts(bridgeCtx);
                const seeded = filterValidSeededAccounts(rawSeeded, logger);
                if (seeded.length > 0) {
                  const sc = formatted.structuredContent as
                    | import('../types/tools.generated').ListAccountsResponse
                    | undefined;
                  if (sc && typeof sc === 'object') {
                    const merged = mergeSeededAccountsIntoResponse(sc, seeded);
                    formatted = wrap(merged);
                    stampBridge(formatted, 'getSeededAccounts', toolName, seeded.length);
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededAccounts failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // get_account_financials (singleton — replace, not append)
            else if (toolName === 'get_account_financials' && testControllerBridge.getSeededAccountFinancials) {
              try {
                const rawSeeded = await testControllerBridge.getSeededAccountFinancials(bridgeCtx);
                const seeded = filterValidSeededAccountFinancials(rawSeeded, logger);
                if (seeded.length > 0) {
                  const sc = formatted.structuredContent as
                    | import('../types/tools.generated').GetAccountFinancialsResponse
                    | undefined;
                  if (sc && typeof sc === 'object') {
                    // Brand+operator `AccountReference` variants don't carry
                    // `account_id` on the wire — the framework's resolved
                    // account does, so prefer it for the match key.
                    const resolvedAccountId =
                      ctx.account && typeof ctx.account === 'object' && !Array.isArray(ctx.account)
                        ? ((ctx.account as { account_id?: unknown }).account_id as string | undefined)
                        : undefined;
                    const merged = replaceAccountFinancialsIfSeeded(
                      params as import('../types/tools.generated').GetAccountFinancialsRequest,
                      sc,
                      seeded,
                      typeof resolvedAccountId === 'string' && resolvedAccountId.length > 0
                        ? resolvedAccountId
                        : undefined
                    );
                    if (merged !== sc) {
                      formatted = wrap(merged);
                      stampBridge(formatted, 'getSeededAccountFinancials', toolName, seeded.length);
                    }
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededAccountFinancials failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // list_creative_formats
            else if (toolName === 'list_creative_formats' && testControllerBridge.getSeededCreativeFormats) {
              try {
                const rawSeeded = await testControllerBridge.getSeededCreativeFormats(bridgeCtx);
                const seeded = filterValidSeededCreativeFormats(rawSeeded, logger);
                if (seeded.length > 0) {
                  const sc = formatted.structuredContent as
                    | import('../types/tools.generated').ListCreativeFormatsResponse
                    | undefined;
                  if (sc && typeof sc === 'object') {
                    const merged = mergeSeededCreativeFormatsIntoResponse(sc, seeded);
                    formatted = wrap(merged);
                    stampBridge(formatted, 'getSeededCreativeFormats', toolName, seeded.length);
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededCreativeFormats failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // list_property_lists / get_property_list — one seeded fixture array
            // feeds both. List path: append-merge with seeded-wins on `list_id`
            // collision. Get path: pick by request.list_id and replace the
            // response's `list` field, preserving handler's resolved data
            // (`identifiers` / `pagination` / `resolved_at` / `cache_valid_until`
            // / `coverage_gaps` / `context` / `ext`).
            else if (
              (toolName === 'list_property_lists' || toolName === 'get_property_list') &&
              testControllerBridge.getSeededPropertyLists
            ) {
              try {
                const rawSeeded = await testControllerBridge.getSeededPropertyLists(bridgeCtx);
                const seeded = filterValidSeededPropertyLists(rawSeeded, logger);
                if (seeded.length > 0) {
                  if (toolName === 'list_property_lists') {
                    const sc = formatted.structuredContent as
                      | import('../types/tools.generated').ListPropertyListsResponse
                      | undefined;
                    if (sc && typeof sc === 'object') {
                      const merged = mergeSeededPropertyListsIntoResponse(sc, seeded);
                      formatted = wrap(merged);
                      stampBridge(formatted, 'getSeededPropertyLists', toolName, seeded.length);
                    }
                  } else {
                    const sc = formatted.structuredContent as
                      | import('../types/tools.generated').GetPropertyListResponse
                      | undefined;
                    if (sc && typeof sc === 'object') {
                      const merged = replacePropertyListIfSeeded(
                        params as import('../types/tools.generated').GetPropertyListRequest,
                        sc,
                        seeded
                      );
                      if (merged !== sc) {
                        formatted = wrap(merged);
                        stampBridge(formatted, 'getSeededPropertyLists', toolName, seeded.length);
                      }
                    }
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededPropertyLists failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // list_collection_lists / get_collection_list — symmetric with
            // property lists.
            else if (
              (toolName === 'list_collection_lists' || toolName === 'get_collection_list') &&
              testControllerBridge.getSeededCollectionLists
            ) {
              try {
                const rawSeeded = await testControllerBridge.getSeededCollectionLists(bridgeCtx);
                const seeded = filterValidSeededCollectionLists(rawSeeded, logger);
                if (seeded.length > 0) {
                  if (toolName === 'list_collection_lists') {
                    const sc = formatted.structuredContent as
                      | import('../types/tools.generated').ListCollectionListsResponse
                      | undefined;
                    if (sc && typeof sc === 'object') {
                      const merged = mergeSeededCollectionListsIntoResponse(sc, seeded);
                      formatted = wrap(merged);
                      stampBridge(formatted, 'getSeededCollectionLists', toolName, seeded.length);
                    }
                  } else {
                    const sc = formatted.structuredContent as
                      | import('../types/tools.generated').GetCollectionListResponse
                      | undefined;
                    if (sc && typeof sc === 'object') {
                      const merged = replaceCollectionListIfSeeded(
                        params as import('../types/tools.generated').GetCollectionListRequest,
                        sc,
                        seeded
                      );
                      if (merged !== sc) {
                        formatted = wrap(merged);
                        stampBridge(formatted, 'getSeededCollectionLists', toolName, seeded.length);
                      }
                    }
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededCollectionLists failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // get_signals — append-merge by signal_id. Works uniformly across
            // signal-marketplace and signal-owned specialisms (one bridge, both
            // dispatched on the same tool; the per-signal `signal_type` field
            // is the marketplace-vs-owned discriminator).
            else if (toolName === 'get_signals' && testControllerBridge.getSeededSignals) {
              try {
                const rawSeeded = await testControllerBridge.getSeededSignals(bridgeCtx);
                const seeded = filterValidSeededSignals(rawSeeded, logger);
                if (seeded.length > 0) {
                  const sc = formatted.structuredContent as
                    | import('../types/tools.generated').GetSignalsResponse
                    | undefined;
                  if (sc && typeof sc === 'object') {
                    const merged = mergeSeededSignalsIntoResponse(sc, seeded);
                    formatted = wrap(merged);
                    stampBridge(formatted, 'getSeededSignals', toolName, seeded.length);
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededSignals failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // get_creative_delivery — append-merge by creative_id;
            // `pagination.total` (when set by the handler) updates by the
            // count of new non-colliding seeded entries. No aggregated-totals
            // recomputation — this response has no top-level totals envelope.
            else if (toolName === 'get_creative_delivery' && testControllerBridge.getSeededCreativeDelivery) {
              try {
                const rawSeeded = await testControllerBridge.getSeededCreativeDelivery(bridgeCtx);
                const seeded = filterValidSeededCreativeDelivery(rawSeeded, logger);
                if (seeded.length > 0) {
                  const sc = formatted.structuredContent as
                    | import('../types/tools.generated').GetCreativeDeliveryResponse
                    | undefined;
                  if (sc && typeof sc === 'object') {
                    const merged = mergeSeededCreativeDeliveryIntoResponse(sc, seeded);
                    formatted = wrap(merged);
                    stampBridge(formatted, 'getSeededCreativeDelivery', toolName, seeded.length);
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededCreativeDelivery failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // get_creative_features — `oneOf` envelope. Success arm: merge
            // seeded `CreativeFeatureResult[]` into `results` (dedup by
            // `feature_id`, seeded wins). Error arm: no-op (the helper
            // discriminates by presence of `results: []`).
            else if (toolName === 'get_creative_features' && testControllerBridge.getSeededCreativeFeatures) {
              try {
                const rawSeeded = await testControllerBridge.getSeededCreativeFeatures(bridgeCtx);
                const seeded = filterValidSeededCreativeFeatures(rawSeeded, logger);
                if (seeded.length > 0) {
                  const sc = formatted.structuredContent as
                    | import('../types/tools.generated').GetCreativeFeaturesResponse
                    | undefined;
                  if (sc && typeof sc === 'object') {
                    const merged = mergeSeededCreativeFeaturesIntoResponse(sc, seeded);
                    if (merged !== sc) {
                      formatted = wrap(merged);
                      stampBridge(formatted, 'getSeededCreativeFeatures', toolName, seeded.length);
                    }
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededCreativeFeatures failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // get_brand_identity — singleton replace keyed by `brand_id`.
            // Seeded fixture is authoritative on the GetBrandIdentitySuccess
            // body; handler's `context` / `ext` round-trip. The response is
            // a union (success | error) — the dispatcher already gated on
            // `!isErrorResponse`, so we narrow defensively when reading.
            else if (toolName === 'get_brand_identity' && testControllerBridge.getSeededBrandIdentity) {
              try {
                const rawSeeded = await testControllerBridge.getSeededBrandIdentity(bridgeCtx);
                const seeded = filterValidSeededBrandIdentity(rawSeeded, logger);
                if (seeded.length > 0) {
                  const sc = formatted.structuredContent as
                    | import('../types/core.generated').GetBrandIdentityResponse
                    | undefined;
                  if (sc && typeof sc === 'object') {
                    const merged = replaceBrandIdentityIfSeeded(
                      params as import('../types/core.generated').GetBrandIdentityRequest,
                      sc,
                      seeded
                    );
                    if (merged !== sc) {
                      formatted = wrap(merged);
                      stampBridge(formatted, 'getSeededBrandIdentity', toolName, seeded.length);
                    }
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededBrandIdentity failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // get_rights — append-merge keyed by `rights_id`. Discovery /
            // search tool (NL `query`); the response carries `rights[]`.
            // Drops to a no-op on the error arm of the response union.
            else if (toolName === 'get_rights' && testControllerBridge.getSeededRights) {
              try {
                const rawSeeded = await testControllerBridge.getSeededRights(bridgeCtx);
                const seeded = filterValidSeededRights(rawSeeded, logger);
                if (seeded.length > 0) {
                  const sc = formatted.structuredContent as
                    | import('../types/core.generated').GetRightsResponse
                    | undefined;
                  if (sc && typeof sc === 'object') {
                    const merged = mergeSeededRightsIntoResponse(sc, seeded);
                    if (merged !== sc) {
                      formatted = wrap(merged);
                      stampBridge(formatted, 'getSeededRights', toolName, seeded.length);
                    }
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededRights failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // si_get_offering — singleton replace keyed by `offering_id`.
            // Stateless catalog lookup; the response's `offering_token` is
            // produced for a future session but the lookup itself does not
            // consume one. Handler's `context` / `ext` round-trip.
            else if (toolName === 'si_get_offering' && testControllerBridge.getSeededSiOffering) {
              try {
                const rawSeeded = await testControllerBridge.getSeededSiOffering(bridgeCtx);
                const seeded = filterValidSeededSiOffering(rawSeeded, logger);
                if (seeded.length > 0) {
                  const sc = formatted.structuredContent as
                    | import('../types/tools.generated').SIGetOfferingResponse
                    | undefined;
                  if (sc && typeof sc === 'object') {
                    const merged = replaceSiOfferingIfSeeded(
                      params as import('../types/tools.generated').SIGetOfferingRequest,
                      sc,
                      seeded
                    );
                    if (merged !== sc) {
                      formatted = wrap(merged);
                      stampBridge(formatted, 'getSeededSiOffering', toolName, seeded.length);
                    }
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededSiOffering failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }

            // list_content_standards / get_content_standards — list returns
            // `{ standards: ContentStandards[] }` (success arm of a union; the
            // error arm is gated out upstream). Get returns `ContentStandards`
            // directly (success arm); replace the ContentStandards body and
            // round-trip handler's `context` / `ext` (both are framework-
            // managed envelope fields per the spec).
            else if (
              (toolName === 'list_content_standards' || toolName === 'get_content_standards') &&
              testControllerBridge.getSeededContentStandards
            ) {
              try {
                const rawSeeded = await testControllerBridge.getSeededContentStandards(bridgeCtx);
                const seeded = filterValidSeededContentStandards(rawSeeded, logger);
                if (seeded.length > 0) {
                  if (toolName === 'list_content_standards') {
                    const sc = formatted.structuredContent as
                      | import('../types/tools.generated').ListContentStandardsResponse
                      | undefined;
                    if (sc && typeof sc === 'object') {
                      const merged = mergeSeededContentStandardsIntoResponse(sc, seeded);
                      if (merged !== sc) {
                        formatted = wrap(merged);
                        stampBridge(formatted, 'getSeededContentStandards', toolName, seeded.length);
                      }
                    }
                  } else {
                    const sc = formatted.structuredContent as
                      | import('../types/tools.generated').GetContentStandardsResponse
                      | undefined;
                    if (sc && typeof sc === 'object') {
                      const merged = replaceContentStandardsIfSeeded(
                        params as import('../types/tools.generated').GetContentStandardsRequest,
                        sc,
                        seeded
                      );
                      if (merged !== sc) {
                        formatted = wrap(merged);
                        stampBridge(formatted, 'getSeededContentStandards', toolName, seeded.length);
                      }
                    }
                  }
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('testController.getSeededContentStandards failed; returning handler response unchanged', {
                  tool: toolName,
                  error: reason,
                });
              }
            }
          }

          // The response builders already give governance agents their response
          // form. A handler that formats its own response, or returns an envelope
          // the builders do not see, gets the same form here, before the replay
          // cache stores it.
          formatted = withFormattedGovernanceAgents(formatted);

          if (!isErrorResponse(formatted)) {
            if (toolName === 'get_products') {
              formatted =
                normalizeGetProductsCacheScope(formatted, params, ctx.account, ctx.authInfo, exposeErrorDetails) ??
                formatted;
            }
            if (!isErrorResponse(formatted)) {
              // Builders still carry the server's schema here; translate to
              // the request release below, then finalize with that release.
              normalizeMediaBuyStatusCollision(formatted, toolName, adcpVersion);
              injectEnvelopeStatusIntoResponse(formatted, toolName, adcpVersion);
            }
          }

          // Classify the handler's outcome in the server's release, where a
          // task's own decision is not its status. AdCP 3.0 carries some
          // decisions in `status` (a rejected `acquire_rights` or media buy),
          // and that business outcome is still validated and cached for
          // replay like any other completed task (adcp-client#3743).
          const handlerFailed = isErrorResponse(formatted);

          // Reject a handler's response the framework cannot send. A mutating
          // handler has already returned, so its side effect may be committed
          // even though the representation is rejected. Fence that ambiguity
          // for the full replay window: a short-lived retry-storm entry could
          // disappear and permit the same mutation to execute again. Read-only
          // keyed operations retain the short transient-error behavior.
          const rejectHandlerResponse = async (errEnvelope: McpToolResponse): Promise<McpToolResponse> => {
            if (idempotencyCheck && idempotency) {
              try {
                if (toolIsMutating || requestIsStateChanging) {
                  // The handler may already have committed; the rejected
                  // response leaves its outcome ambiguous. Keep the owner
                  // claim unresolved instead of publishing an expiring
                  // error record that could later permit re-execution.
                  await idempotency.renew({
                    principal: idempotencyCheck.principal,
                    key: idempotencyCheck.key,
                    claimToken: idempotencyCheck.claimToken,
                    extraScope: idempotencyCheck.extraScope,
                  });
                } else if (idempotency.saveTransientError) {
                  await idempotency.saveTransientError({
                    principal: idempotencyCheck.principal,
                    key: idempotencyCheck.key,
                    payloadHash: idempotencyCheck.payloadHash,
                    claimToken: idempotencyCheck.claimToken,
                    response: errEnvelope,
                    extraScope: idempotencyCheck.extraScope,
                  });
                } else {
                  await idempotency.release({
                    principal: idempotencyCheck.principal,
                    key: idempotencyCheck.key,
                    claimToken: idempotencyCheck.claimToken,
                    extraScope: idempotencyCheck.extraScope,
                  });
                }
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('Idempotency validation-error publication failed', {
                  tool: toolName,
                  error: reason,
                });
                return finalize(
                  adcpError('SERVICE_UNAVAILABLE', {
                    message:
                      err instanceof IdempotencyClaimOwnershipError
                        ? 'The request lost its idempotency claim before its response could be published. Retry safely.'
                        : 'The response could not be published to the idempotency store. Reconcile by natural key before retrying.',
                  })
                );
              }
            }
            return errEnvelope;
          };

          // AdCP 3.3 renamed the platform identifier on sync_event_sources and
          // sync_audiences rows to platform_id and kept seller_id as an alias.
          // Whichever name the handler returned, send both at 3.3 and later and
          // seller_id alone below 3.3. Two different values are a response the
          // framework cannot repair.
          if (!handlerFailed && toolHasPlatformIdRows(toolName) && formatted.structuredContent) {
            const mismatch = findPlatformIdMismatch(formatted.structuredContent);
            if (mismatch) {
              logger.error(`${toolName} handler returned different platform_id and seller_id`, {
                tool: toolName,
                pointer: mismatch.pointer,
              });
              return rejectHandlerResponse(
                finalize(
                  adcpError('INTERNAL_ERROR', {
                    message: `${toolName} returned a row whose platform_id and seller_id differ (${mismatch.pointer}). The seller must report one platform identifier.`,
                    recovery: 'terminal',
                  })
                )
              );
            }
            const projected = projectPlatformIdsForRelease(
              formatted.structuredContent,
              requestRelease.validationVersion
            );
            if (projected !== formatted.structuredContent) {
              const mirrors = contentTextMirrorsStructuredContent(formatted, formatted.structuredContent);
              formatted = cloneFormattedResponse(formatted);
              formatted.structuredContent = projected;
              syncContentJsonText(formatted, projected, mirrors);
            }
          }

          // A handler may answer in either listing vocabulary (`listing_version`
          // or `wholesale_feed_version`, `'listed'` or `'wholesale'`). Read it
          // in the server's release before the conversion below.
          const serverListingVocabulary = listingVocabularyForRelease(adcpVersion);
          if (formatted.structuredContent) {
            const renames = createListingRenameReport();
            const bridged = renameListingVocabulary(formatted.structuredContent, serverListingVocabulary, renames);
            if (bridged !== formatted.structuredContent) {
              const mirrors = contentTextMirrorsStructuredContent(formatted, formatted.structuredContent);
              formatted = cloneFormattedResponse(formatted);
              formatted.structuredContent = bridged;
              syncContentJsonText(formatted, bridged, mirrors);
              reportListingRename(toolName, 'response', adcpVersion, renames, serverListingVocabulary);
            }
          }

          // Convert the handler's response down to the served release before
          // validating it against that release. Every removed field is logged.
          // Error-classified bodies (an `errors[]` arm, a failed, rejected or
          // canceled status) are converted too; the envelope `adcp_error` is
          // left to `finalize`, which converts every error the same way.
          // On AdCP 4 a handler may also answer in the 3.3 names and forms, which an
          // AdCP 4 caller needs converted up.
          let unaccepted: ServedResponse['unaccepted'];
          if ((translatesRelease || isAdcp4OrLater(requestRelease.validationVersion)) && formatted.structuredContent) {
            const answered = responseInServedRelease(toolName, formatted.structuredContent, {
              serverVersion: adcpVersion,
              servedVersion: requestRelease.validationVersion,
              servedReleases: servedReleasesForTool(toolName),
              failed: handlerFailed,
            });
            if (answered.data !== formatted.structuredContent) {
              const mirrors = contentTextMirrorsStructuredContent(formatted, formatted.structuredContent);
              formatted = cloneFormattedResponse(formatted);
              formatted.structuredContent = answered.data;
              syncContentJsonText(formatted, answered.data, mirrors);
            }
            if (answered.drifts.length > 0) {
              logger.info(`Converted ${toolName} response to AdCP ${requestRelease.validationVersion}`, {
                tool: toolName,
                drifts: answered.drifts,
              });
              reportVersionTranslation({
                tool: toolName,
                direction: 'response',
                fromVersion: answered.fromVersion,
                toVersion: requestRelease.validationVersion,
                drifts: answered.drifts,
              });
            }
            // A read of one thing that the served release cannot carry as it
            // was hashed, or drafts of which it can carry none.
            if (answered.refused) {
              const { code, ...first } = answered.refused[0]!;
              const unread: McpToolResponse = adcpError(code, first);
              // The rest of what was refused, and what the seller reported itself, where this release has a place for it.
              const { errors } = answered.data as { errors: unknown[] };
              const { validationVersion } = requestRelease;
              const hasPlace =
                getErrorArmDescriptor(toolName, validationVersion) !== undefined ||
                hasRoomFor(toolName, 'sync', validationVersion, { errors }, 'errors');
              if (errors.length > 1 && hasPlace) {
                unread.structuredContent = { ...unread.structuredContent, errors };
                syncContentJsonText(unread, unread.structuredContent, true);
              } else if (errors.length > 1) {
                logger.warn(`${toolName} errors were left out of a refused answer`, {
                  tool: toolName,
                  errors: errors.slice(1),
                });
              }
              const refusal = finalize(unread);
              if (!idempotencyCheck || !idempotency || !(toolIsMutating || requestIsStateChanging)) {
                return rejectHandlerResponse(refusal);
              }
              // The seller made the drafts. A retry with the same key has to get
              // this answer again, never a second set, so it is stored like a
              // success rather than fenced as an unknown outcome.
              try {
                await idempotency.save({
                  principal: idempotencyCheck.principal,
                  key: idempotencyCheck.key,
                  payloadHash: idempotencyCheck.payloadHash,
                  claimToken: idempotencyCheck.claimToken,
                  response: stripEnvelopeEcho(refusal),
                  extraScope: idempotencyCheck.extraScope,
                });
              } catch (err) {
                logger.warn('Idempotency save failed — a refused draft answer will not be replayed', {
                  tool: toolName,
                  error: err instanceof Error ? err.message : String(err),
                });
                return rejectHandlerResponse(refusal);
              }
              return refusal;
            }
            unaccepted = answered.unaccepted;
          }
          // The served release's listing names, when they differ from the
          // server's (never while both are AdCP 3, so no second walk then).
          const servedListingVocabulary = listingVocabularyForRelease(requestRelease.validationVersion);
          if (formatted.structuredContent && servedListingVocabulary !== serverListingVocabulary) {
            const renames = createListingRenameReport();
            const served = renameListingVocabulary(formatted.structuredContent, servedListingVocabulary, renames);
            if (served !== formatted.structuredContent) {
              const mirrors = contentTextMirrorsStructuredContent(formatted, formatted.structuredContent);
              formatted = cloneFormattedResponse(formatted);
              formatted.structuredContent = served;
              syncContentJsonText(formatted, served, mirrors);
              reportListingRename(
                toolName,
                'response',
                requestRelease.validationVersion,
                renames,
                servedListingVocabulary
              );
            }
          }
          // The status above was stamped at the server's release. Restamp it at
          // the served release before validating, as `finalize` will, so the
          // payload validated is the one sent: 3.2 `decline_proposals` has no
          // completed `status` (adcp-client#3754).
          if (!isErrorResponse(formatted)) {
            applyServedEnvelopeStatus(formatted, toolName, requestRelease.validationVersion);
          }

          // --- Response schema validation (opt-in) ---
          // Runs on the structured payload the handler produced. Errors
          // have their own envelope (`adcp_error`) and are skipped here —
          // their shape is enforced by the adcpError() builder.
          // Committed terms the served release cannot carry were sent as they
          // were hashed: the check looks past exactly those objects.
          if (responseValidationMode !== 'off' && !handlerFailed) {
            const payload = unaccepted
              ? withStandIns(formatted.structuredContent, unaccepted)
              : formatted.structuredContent;
            const outcome = validateFrameworkPayload(
              toolName,
              'response',
              payload,
              requestRelease.validationVersion,
              undefined,
              !!config.identity33 && isAdcpVersionAtLeast(requestRelease.wireVersion, '3.3')
            );
            if (!outcome.valid) {
              logger.warn(
                `Schema validation warning (response) for ${toolName}: ${formatIssues(outcome.issues, 3, { rootSchemaId: outcome.schemaId })}`,
                {
                  tool: toolName,
                  issues: outcome.issues,
                  variant: outcome.variant,
                }
              );
              if (responseValidationMode === 'strict') {
                const errPayload = buildAdcpValidationErrorPayload(toolName, 'response', outcome.issues, {
                  exposeSchemaPath: exposeErrorDetails,
                  rootSchemaId: outcome.schemaId,
                });
                return rejectHandlerResponse(finalize(adcpError('VALIDATION_ERROR', errPayload)));
              }
            }
          }
          // Complete every potentially-throwing framework transformation
          // before publishing the successful idempotency record. If an
          // enhancer or envelope normalizer fails, the catch below still
          // owns the request claim and can replace it with an ambiguity
          // fence; publishing success first would make that replacement
          // impossible and an exact retry would re-trigger the same broken
          // post-processing path.
          formatted = finalize(formatted);

          // Cache successful mutations for replay. Errors and commercial
          // rejection rows re-execute on retry, not replayed — capability /
          // status changes in the seller's ledger must take effect without
          // waiting for an idempotency TTL to expire. Release the in-flight
          // claim on uncacheable responses so a retry can re-execute.
          //
          // Cache the FORMATTED envelope, not the raw handler return:
          // some wrap functions inject non-deterministic fields
          // (`confirmed_at = new Date().toISOString()`) when the handler
          // omits them. Re-wrapping on replay would produce a different
          // `confirmed_at` each time, breaking the "same response on
          // replay" contract. Caching the formatted envelope pins those
          // fields to their first-execution values.
          if (idempotencyCheck && idempotency) {
            if (shouldCacheIdempotencyResponse(formatted, handlerFailed)) {
              try {
                // Strip `context` before caching — it's a per-request echo
                // field (buyer's correlation_id), not part of the cached
                // payload. If we cached it, replays would return the
                // FIRST caller's correlation_id to every subsequent
                // retry, breaking end-to-end request tracing. On replay,
                // `finalize()` re-injects the current request's context.
                const cacheable = stripEnvelopeEcho(formatted);
                await idempotency.save({
                  principal: idempotencyCheck.principal,
                  key: idempotencyCheck.key,
                  payloadHash: idempotencyCheck.payloadHash,
                  claimToken: idempotencyCheck.claimToken,
                  response: cacheable,
                  extraScope: idempotencyCheck.extraScope,
                });
              } catch (err) {
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('Idempotency save failed — response will not be cached', {
                  tool: toolName,
                  error: reason,
                });
                return finalize(
                  adcpError('SERVICE_UNAVAILABLE', {
                    message:
                      err instanceof IdempotencyClaimOwnershipError
                        ? 'The request lost its idempotency claim before its response could be published. Retry safely.'
                        : 'The response could not be published to the idempotency store. Reconcile by natural key before retrying.',
                  })
                );
              }
              // Fresh-path responses omit `replayed` — per envelope spec,
              // absence signals fresh execution. The replay path stamps
              // `replayed: true` on the cached copy at retrieval.
            } else {
              try {
                await idempotency.release({
                  principal: idempotencyCheck.principal,
                  key: idempotencyCheck.key,
                  claimToken: idempotencyCheck.claimToken,
                  extraScope: idempotencyCheck.extraScope,
                });
              } catch (err) {
                // Best-effort release; if it fails the claim TTL will
                // eventually evict. Log and move on.
                const reason = err instanceof Error ? err.message : String(err);
                logger.warn('Idempotency release failed — in-flight claim will expire on TTL', {
                  tool: toolName,
                  error: reason,
                });
                return finalize(
                  adcpError('SERVICE_UNAVAILABLE', {
                    message:
                      err instanceof IdempotencyClaimOwnershipError
                        ? 'The request lost its idempotency claim before its response could be published. Retry safely.'
                        : 'The response could not be released from the idempotency store. Reconcile by natural key before retrying.',
                  })
                );
              }
            }
          }
          return formatted;
        } catch (err) {
          if (idempotencyCheck && idempotency && (toolIsMutating || requestIsStateChanging)) {
            // Once a mutating application handler has been invoked, a thrown
            // exception cannot prove that no side effect committed. Never
            // release that claim for blind re-execution. Stable typed errors
            // are cached as the handler outcome; unknown exceptions and
            // post-handler framework failures become a full-window ambiguity
            // fence that requires natural-key reconciliation.
            let thrownTypedEnvelope: McpToolResponse | undefined;
            if (isThrownAdcpError(err)) {
              const env = (err.structuredContent as { adcp_error: { code: string; message: string } }).adcp_error;
              logger.warn('Handler threw an adcpError envelope — prefer `return` over `throw` for typed errors', {
                tool: toolName,
                handler: handlerKey,
                code: env.code,
                message: env.message,
                stack: err instanceof Error ? err.stack : undefined,
              });
              thrownTypedEnvelope = err;
            } else if (err instanceof AdcpError) {
              logger.warn('Handler threw an AdcpError', {
                tool: toolName,
                handler: handlerKey,
                code: err.code,
                message: err.message,
                stack: err.stack,
              });
              thrownTypedEnvelope = projectThrownAdcpError(err);
            }
            if (thrownTypedEnvelope !== undefined) {
              thrownTypedEnvelope = restoreHandlerErrorIndices(thrownTypedEnvelope);
            }

            const thrownRecovery = thrownTypedEnvelope ? thrownAdcpErrorRecovery(thrownTypedEnvelope) : undefined;
            let stableTypedOutcome =
              !mutationHandlerCompleted && !!thrownTypedEnvelope && thrownRecovery !== 'transient';
            let replayEnvelope: McpToolResponse;
            if (stableTypedOutcome) {
              // A terminal typed rejection thrown directly by the handler is
              // a stable outcome. Cache it so exact retry cannot re-enter the
              // mutation. Transient typed errors are intentionally not
              // replayed as retryable for the full window: after handler
              // admission they are indistinguishable from commit-then-throw.
              replayEnvelope = thrownTypedEnvelope!;
            } else {
              const reason = err instanceof Error ? err.message : String(err);
              logger.error('Mutating handler outcome is uncertain and requires reconciliation', {
                tool: toolName,
                handler: handlerKey,
                error: reason,
                stack: err instanceof Error ? err.stack : undefined,
              });
              replayEnvelope = adcpError('SERVICE_UNAVAILABLE', {
                message:
                  'The mutating handler did not produce a safely publishable response. Reconcile the operation by natural key before retrying.',
              });
            }

            try {
              replayEnvelope = finalize(replayEnvelope);
            } catch (finalizeErr) {
              stableTypedOutcome = false;
              const finalizeReason = finalizeErr instanceof Error ? finalizeErr.message : String(finalizeErr);
              logger.error('Response processing failed while formatting a fenced mutation outcome', {
                tool: toolName,
                error: finalizeReason,
              });
              replayEnvelope = adcpError('SERVICE_UNAVAILABLE', {
                message:
                  'The mutating handler did not produce a safely publishable response. Reconcile the operation by natural key before retrying.',
              });
            }

            try {
              if (stableTypedOutcome) {
                await idempotency.save({
                  principal: idempotencyCheck.principal,
                  key: idempotencyCheck.key,
                  payloadHash: idempotencyCheck.payloadHash,
                  claimToken: idempotencyCheck.claimToken,
                  response: stripEnvelopeEcho(replayEnvelope),
                  extraScope: idempotencyCheck.extraScope,
                });
              } else {
                await idempotency.renew({
                  principal: idempotencyCheck.principal,
                  key: idempotencyCheck.key,
                  claimToken: idempotencyCheck.claimToken,
                  extraScope: idempotencyCheck.extraScope,
                });
              }
            } catch (saveErr) {
              const saveReason = saveErr instanceof Error ? saveErr.message : String(saveErr);
              logger.error('Idempotency mutation-outcome fencing failed; retaining the live owner claim', {
                tool: toolName,
                error: saveReason,
              });
              return adcpError('SERVICE_UNAVAILABLE', {
                message:
                  'The mutating handler outcome could not be published to the idempotency store. Reconcile by natural key before retrying.',
              });
            }
            return replayEnvelope;
          }
          // Non-mutating thrown paths may release their optional claim: no
          // state-changing handler was invoked, so exact retry is safe.
          let idempotencyReleaseError: unknown;
          if (idempotencyCheck && idempotency) {
            try {
              await idempotency.release({
                principal: idempotencyCheck.principal,
                key: idempotencyCheck.key,
                claimToken: idempotencyCheck.claimToken,
                extraScope: idempotencyCheck.extraScope,
              });
            } catch (releaseErr) {
              const releaseReason = releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
              logger.warn('Idempotency release failed — in-flight claim will expire on TTL', {
                tool: toolName,
                error: releaseReason,
              });
              idempotencyReleaseError = releaseErr;
            }
          }
          if (idempotencyReleaseError !== undefined) {
            return finalize(
              adcpError('SERVICE_UNAVAILABLE', {
                message:
                  idempotencyReleaseError instanceof IdempotencyClaimOwnershipError
                    ? 'The failed request lost its idempotency claim before the claim could be released. Retry safely.'
                    : 'The failed request could not be released from the idempotency store. Reconcile by natural key before retrying.',
              })
            );
          }
          // Auto-unwrap `throw adcpError(...)`. Handlers that throw an
          // envelope (instead of returning it) should behave identically —
          // otherwise the envelope surfaces as `[object Object]` inside
          // SERVICE_UNAVAILABLE and the buyer loses the typed domain code.
          // Matrix harnesses and fresh-built agents consistently get this
          // wrong; unwrapping at the dispatcher closes the class of bugs
          // instead of relying on every skill to show `return` over `throw`.
          if (isThrownAdcpError(err)) {
            const env = (err.structuredContent as { adcp_error: { code: string; message: string } }).adcp_error;
            // Log message + stack so forensic review sees what was thrown
            // (not just the code). The thrown envelope is a plain object so
            // `.stack` is typically absent, but authors sometimes subclass
            // `Error` and attach envelope fields; capture it defensively.
            logger.warn('Handler threw an adcpError envelope — prefer `return` over `throw` for typed errors', {
              tool: toolName,
              handler: handlerKey,
              code: env.code,
              message: env.message,
              stack: err instanceof Error ? err.stack : undefined,
            });
            return finalize(restoreHandlerErrorIndices(err));
          }
          // Raw `AdcpError` class throws — distinct from the
          // already-projected envelope above. The framework has long
          // documented `throw new AdcpError(...)` as the canonical way
          // to signal structured rejection from any specialism method
          // (see `AdcpError` JSDoc). Project to the typed envelope so
          // the buyer sees the typed code, not `SERVICE_UNAVAILABLE`.
          if (err instanceof AdcpError) {
            logger.warn('Handler threw an AdcpError', {
              tool: toolName,
              handler: handlerKey,
              code: err.code,
              message: err.message,
              stack: err.stack,
            });
            return finalize(restoreHandlerErrorIndices(projectThrownAdcpError(err)));
          }
          const reason = err instanceof Error ? err.message : String(err);
          // Log the full stack — `logger.error` with just the message turned
          // every "Handler failed" into a guessing game for agent authors.
          // Stack tells you which import/typo/access chain blew up.
          logger.error('Handler failed', {
            tool: toolName,
            handler: handlerKey,
            error: reason,
            stack: err instanceof Error ? err.stack : undefined,
          });
          return finalize(
            adcpError('SERVICE_UNAVAILABLE', {
              // Include the cause message directly in the response text when
              // `exposeErrorDetails` is on. The opaque
              // "Tool X encountered an internal error" string cost us weeks
              // of diagnostic time on the matrix harness — dev callers want
              // the real reason at the call site, not hidden in server logs.
              message: exposeErrorDetails
                ? `Tool ${toolName} handler threw: ${redactCredentialPatterns(reason)}`
                : `Tool ${toolName} encountered an internal error`,
              ...(exposeErrorDetails && {
                details: { reason: redactCredentialPatterns(reason), handler: handlerKey },
              }),
            })
          );
        } finally {
          if (claimRenewalTimer !== undefined) clearInterval(claimRenewalTimer);
          if (claimRenewalPending) await claimRenewalPending;
        }
      };

      // Register a PASSTHROUGH input schema by default (#909). The MCP
      // SDK's Zod validator only fires on the MCP transport — A2A calls
      // the handler via AdcpServer.invoke(), bypassing it. Registering the
      // real per-tool Zod schema meant MCP and A2A produced different
      // verdicts and different error shapes for the same malformed request.
      // Our framework request validator (AJV, loaded from
      // schemas/cache/<version>/) runs inside the handler closure on BOTH
      // transports and produces a structured adcp_error envelope; make it
      // authoritative unless the adopter opts into MCP discovery schemas.
      //
      // Passthrough (not omit): the SDK's `validateToolInput` returns
      // `undefined` when `inputSchema` is absent (see @modelcontextprotocol/sdk
      // server/mcp.js), and passes that `undefined` verbatim to the
      // handler — destroying the actual arguments. `z.object({}).passthrough()`
      // keeps every key intact, so args still reach the closure.
      //
      // Trade-off: default MCP `tools/list` publishes `{ type: 'object' }`
      // for every tool (no per-tool parameter schema). This is intentional,
      // not a wiring gap — inlining full request schemas in `tools/list`
      // would balloon the context window for LLM consumers. Tool shapes
      // live in `docs/llms.txt`, the SKILL.md files, and `schemas/cache/`,
      // which curated agents read on demand instead of paying the cost
      // every connection. AdCP-native discovery via `get_adcp_capabilities`
      // already works over both transports; upstream #3057 proposes a
      // `get_schema` capability tool for programmatic per-tool shape
      // discovery. For generic MCP clients that need hints directly in
      // `tools/list`, set `exposeToolSchemas: true` to publish shallow
      // top-level key hints derived from `TOOL_INPUT_SHAPES`. Those hint
      // schemas use optional `unknown` fields plus passthrough so MCP keeps
      // all args intact and leaves substantive validation under the
      // framework validator.
      //
      // Implication for downstream consumers: if you need a tool's shape
      // (cross-version field-stripping, gating, validation), read raw
      // JSON from `schemas/cache/{version}/` via `schema-loader.ts` —
      // see `schemaAllowsTopLevelField` for the canonical pattern (#940).
      // Don't try to recover the canonical shape from `tools/list` when
      // `exposeToolSchemas` is off; it's empty by design and will fail open.
      server.registerTool(
        toolName,
        {
          inputSchema: frameworkInputSchemaFor(toolName),
          ...(meta?.annotations != null && { annotations: meta.annotations }),
          _meta: frameworkToolMeta,
        },
        toolHandler as Parameters<typeof server.registerTool>[2]
      );

      registeredToolNames.add(toolName);
    }
  }

  if (supportsProtocolTaskTools && taskRegistry !== undefined) {
    server.registerTool(
      'get_task_status',
      {
        inputSchema: frameworkInputSchemaFor('get_task_status'),
        annotations: RO,
        _meta: frameworkToolMeta,
      },
      (async (params: any, extra: any) => {
        const identityError = await authorizeAuxiliaryIdentityTool('get_task_status', params, extra);
        if (identityError) return finalizeProtocolTaskToolResponse('get_task_status', params ?? {}, identityError);
        const credentialError = taskToolCredentialPolicyError('get_task_status', params ?? {}, extra);
        if (credentialError) {
          return finalizeProtocolTaskToolResponse('get_task_status', params ?? {}, credentialError, {
            echoContext: false,
          });
        }
        const validationError = protocolTaskRequestValidationError('get_task_status', params ?? {}, extra);
        if (validationError) return finalizeProtocolTaskToolResponse('get_task_status', params ?? {}, validationError);
        const boundsError = protocolTaskBoundsError('get_task_status', params ?? {});
        if (boundsError) return finalizeProtocolTaskToolResponse('get_task_status', params ?? {}, boundsError);
        const versionError = unsupportedVersionResponse('get_task_status', params ?? {});
        if (versionError) return finalizeProtocolTaskToolResponse('get_task_status', params ?? {}, versionError);
        const requestRelease = requestServedRelease(params ?? {}) ?? selectedDefault;
        const taskId = typeof params?.task_id === 'string' ? params.task_id : '';
        const { accountId, ownerScope, error } = await resolveTaskQueryAccountId(
          params ?? {},
          extra,
          'get_task_status',
          requestRelease.validationVersion
        );
        if (error) return finalizeProtocolTaskToolResponse('get_task_status', params ?? {}, error);
        let task: TaskRecord | null = null;
        try {
          task =
            taskId && taskRegistry !== undefined && accountId !== undefined && ownerScope !== undefined
              ? await taskRegistry.getTask(taskId, { accountId, ownerScope })
              : null;
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          logger.error('Task registry read failed during task poll', { tool: 'get_task_status', error: reason });
          return finalizeProtocolTaskToolResponse(
            'get_task_status',
            params ?? {},
            adcpError('SERVICE_UNAVAILABLE', {
              message: 'Task registry read failed',
              ...(exposeErrorDetails && { details: { reason: redactCredentialPatterns(reason) } }),
            })
          );
        }
        if (
          task == null ||
          accountId === undefined ||
          ownerScope === undefined ||
          !taskBelongsToCaller(task, accountId, ownerScope)
        ) {
          return finalizeProtocolTaskToolResponse(
            'get_task_status',
            params ?? {},
            adcpError('REFERENCE_NOT_FOUND', {
              message: taskId ? `Task ${taskId} not found` : 'Task not found',
              field: 'task_id',
            })
          );
        }

        const response = toProtocolTaskStatus(task);
        if (response === undefined) {
          return finalizeProtocolTaskToolResponse(
            'get_task_status',
            params ?? {},
            adcpError('REFERENCE_NOT_FOUND', {
              message: taskId ? `Task ${taskId} not found` : 'Task not found',
              field: 'task_id',
            })
          );
        }
        if (
          params?.include_result === true &&
          (response.status === 'completed' || response.status === 'failed' || response.status === 'rejected') &&
          task.result !== undefined
        ) {
          const sanitized = _sanitizeStoredTaskResultForWire(task.result, {
            taskId: task.taskId,
            accountId,
            ownerScope,
            ...(taskRegistry.registryId !== undefined && { registryId: taskRegistry.registryId }),
          });
          // Stored rows carry whichever platform identifier name the seller
          // wrote. Give them the names the server's release defines; an older
          // reader's projection below converts them again (AdCP 3.3).
          const result = toolHasPlatformIdRows(task.tool)
            ? projectPlatformIdsForRelease(sanitized, adcpVersion)
            : sanitized;
          if (result !== undefined) response.result = result as GetTaskStatusResponse['result'];
          else logger.warn('Omitting unsafe stored task result during get_task_status poll');
        }
        if (isPlainObject(params?.context)) response.context = params.context;
        return finalizeProtocolTaskToolResponse(
          'get_task_status',
          params ?? {},
          noteStoredTaskResult(genericResponse('get_task_status', response), task.result)
        );
      }) as Parameters<typeof server.registerTool>[2]
    );
    registeredToolNames.add('get_task_status');
  }

  if (supportsProtocolTaskTools && taskRegistry?.list !== undefined) {
    server.registerTool(
      'list_tasks',
      {
        inputSchema: frameworkInputSchemaFor('list_tasks'),
        annotations: RO,
        _meta: frameworkToolMeta,
      },
      (async (params: any, extra: any) => {
        const identityError = await authorizeAuxiliaryIdentityTool('list_tasks', params, extra);
        if (identityError) return finalizeProtocolTaskToolResponse('list_tasks', params ?? {}, identityError);
        const credentialError = taskToolCredentialPolicyError('list_tasks', params ?? {}, extra);
        if (credentialError) {
          return finalizeProtocolTaskToolResponse('list_tasks', params ?? {}, credentialError, { echoContext: false });
        }
        const validationError = protocolTaskRequestValidationError('list_tasks', params ?? {}, extra);
        if (validationError) return finalizeProtocolTaskToolResponse('list_tasks', params ?? {}, validationError);
        const boundsError = protocolTaskBoundsError('list_tasks', params ?? {});
        if (boundsError) return finalizeProtocolTaskToolResponse('list_tasks', params ?? {}, boundsError);
        const versionError = unsupportedVersionResponse('list_tasks', params ?? {});
        if (versionError) return finalizeProtocolTaskToolResponse('list_tasks', params ?? {}, versionError);
        const requestRelease = requestServedRelease(params ?? {}) ?? selectedDefault;
        const { accountId, ownerScope, error } = await resolveTaskQueryAccountId(
          params ?? {},
          extra,
          'list_tasks',
          requestRelease.validationVersion
        );
        if (error) return finalizeProtocolTaskToolResponse('list_tasks', params ?? {}, error);
        let cursor: ReturnType<typeof parseTaskListCursor>;
        try {
          cursor = parseTaskListCursor(isPlainObject(params?.pagination) ? params.pagination.cursor : undefined);
        } catch (err) {
          return finalizeProtocolTaskToolResponse(
            'list_tasks',
            params ?? {},
            adcpError('INVALID_REQUEST', {
              message: err instanceof Error ? err.message : 'Invalid task list cursor',
              field: 'pagination.cursor',
            })
          );
        }

        let listed: { tasks: TaskRecord[] };
        try {
          listed =
            accountId !== undefined && ownerScope !== undefined && taskRegistry?.list !== undefined
              ? await taskRegistry.list({ accountId, ownerScope })
              : { tasks: [] };
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          logger.error('Task registry list failed during task poll', { tool: 'list_tasks', error: reason });
          return finalizeProtocolTaskToolResponse(
            'list_tasks',
            params ?? {},
            adcpError('SERVICE_UNAVAILABLE', {
              message: 'Task registry list failed',
              ...(exposeErrorDetails && { details: { reason: redactCredentialPatterns(reason) } }),
            })
          );
        }
        // A task has the status here that `get_task_status` gives it to this
        // caller. That can take a conversion of its result, so a list with many
        // such tasks converts only what the page needs, up to a limit.
        const { validationVersion } = requestRelease;
        const matches = (task: TaskRecord): boolean => taskMatchesFilters(task, params?.filters);
        const asFailed = (task: TaskRecord): TaskRecord => ({ ...task, status: 'failed' });
        const asRead = (task: TaskRecord): TaskRecord =>
          readsAsFailed(task, validationVersion) ? asFailed(task) : task;
        const openTypes = [...DRAFT_TOOLS].filter(type => mayReadAsFailed(type, 'completed', validationVersion));
        const isOpen = (task: TaskRecord): boolean => task.status === 'completed' && openTypes.includes(task.tool);
        const ownTasks = listed.tasks.filter(
          task => accountId !== undefined && taskBelongsToCaller(task, accountId, ownerScope)
        );
        // Tasks finish between two pages, so a list that began in one way goes
        // on in it. One that read all results may have grown to twice the limit.
        const readAll =
          cursor.mode !== 'p' &&
          ownTasks.filter(isOpen).length <= MAX_TASK_RESULTS_READ_PER_LIST * (cursor.mode === 'a' ? 2 : 1);
        // The cursor counts the same tasks either way: those that match in a status they may have.
        const candidates = ownTasks.filter(task => matches(task) || (isOpen(task) && matches(asFailed(task))));
        const sortedTasks = (readAll ? candidates.map(asRead) : candidates)
          .flatMap(task => {
            const item = toProtocolTaskListItem(task);
            return item ? [{ ...item, task }] : [];
          })
          .sort((left, right) => compareProtocolTaskItems(left, right, params?.sort));
        const pageSize = taskListPageSize(params?.pagination);
        const tasks: ListTasksResponse['tasks'] = [];
        let nextOffset = cursor.offset;
        // Until the first task of the next page, or as many as one list may
        // convert: the page is then short, or empty, and its cursor goes on.
        for (let read = 0; nextOffset < sortedTasks.length; nextOffset++) {
          const { task } = sortedTasks[nextOffset]!;
          if (!readAll && isOpen(task) && ++read > MAX_TASK_RESULTS_READ_PER_LIST) break;
          const shown = asRead(task);
          if (!matches(shown)) continue;
          if (tasks.length === pageSize) break;
          tasks.push(toProtocolTaskListItem(shown)!);
        }
        const hasMore = nextOffset < sortedTasks.length;
        const matching = readAll ? sortedTasks.filter(({ task }) => matches(task)) : sortedTasks;
        // Whether every task that is counted matches, whatever its status turns out to be.
        const counted =
          readAll || sortedTasks.every(({ task }) => !isOpen(task) || matches(task) === matches(asFailed(task)));
        const status_breakdown = matching.reduce<Record<string, number>>((counts, task) => {
          counts[task.status] = (counts[task.status] ?? 0) + 1;
          return counts;
        }, {});
        const domain_breakdown = matching.reduce<Record<string, number>>((counts, task) => {
          counts[task.domain] = (counts[task.domain] ?? 0) + 1;
          return counts;
        }, {});
        const response: ListTasksResponse = {
          status: 'completed',
          query_summary: {
            ...(counted && { total_matching: matching.length }),
            returned: tasks.length,
            ...(counted && { domain_breakdown }),
            ...(readAll && { status_breakdown }),
            filters_applied: isPlainObject(params?.filters) ? Object.keys(params.filters) : [],
            sort_applied: {
              field:
                isPlainObject(params?.sort) && typeof params.sort.field === 'string' ? params.sort.field : 'created_at',
              direction: isPlainObject(params?.sort) && params.sort.direction === 'asc' ? 'asc' : 'desc',
            },
          },
          tasks,
          pagination: {
            has_more: hasMore,
            ...(hasMore && {
              cursor: `${openTypes.length === 0 ? '' : readAll ? 'a' : 'p'}${nextOffset}`,
            }),
            ...(counted && { total_count: matching.length }),
          },
        };
        if (isPlainObject(params?.context)) response.context = params.context;
        return finalizeProtocolTaskToolResponse('list_tasks', params ?? {}, genericResponse('list_tasks', response));
      }) as Parameters<typeof server.registerTool>[2]
    );
    registeredToolNames.add('list_tasks');
  }

  // ─── Custom tools ──────────────────────────────────────────
  // Seller extensions outside AdcpToolMap. No idempotency / governance /
  // response-wrapping — handlers own those concerns directly. Registered
  // after spec tools so the collision check can authoritatively block
  // overlap with framework-owned names.
  if (config.customTools) {
    const customNames = Object.keys(config.customTools);
    for (const customName of customNames) {
      if (registeredToolNames.has(customName)) {
        throw new Error(
          `createAdcpServer: customTools["${customName}"] collides with a framework-registered tool. ` +
            `If this customTool worked in an earlier SDK version, the tool was promoted to first-class — ` +
            `remove the customTools entry and wire the corresponding platform handler instead ` +
            `(e.g. BrandRightsPlatform.updateRights for "update_rights" as of 6.7.0). ` +
            `If you intended a new tool, rename it to avoid the framework name.`
        );
      }
      if (customName === 'get_adcp_capabilities') {
        throw new Error(
          `createAdcpServer: customTools["get_adcp_capabilities"] is not allowed. ` +
            `The framework auto-generates this tool from registered handlers and capability config.`
        );
      }
      const custom = config.customTools[customName];
      if (!custom) continue;
      const { description, title, inputSchema, outputSchema, annotations, _meta, handler } = custom;
      // Wrap the adopter-supplied handler so `throw new AdcpError(...)` and
      // `throw adcpError(...)` from inside it project to the typed envelope —
      // matching the behavior framework-registered tools get from the catch
      // at line ~3494. Without the wrap, AdcpError throws escape to the MCP
      // SDK as generic JSON-RPC errors and the buyer loses the typed code.
      // The framework's own `tasks_get` is registered through this path.
      const rawHandler = handler as (...args: unknown[]) => Promise<McpToolResponse> | McpToolResponse;
      const finalizeCustomResponse = (response: McpToolResponse, taskRelease?: ServedAdcpRelease): McpToolResponse => {
        if (customName === 'tasks_get') {
          // The framework's own polling tool: its stored result and errors
          // are in the server's release, like `get_task_status`'s.
          if (taskRelease !== undefined) {
            const stored = storedTaskResultOf(response);
            response = downgradeResponseErrors(response, customName, taskRelease.validationVersion);
            response = downgradeTaskStatusResult(customName, response, taskRelease.validationVersion, stored);
          }
          injectVersionIntoResponse(response, taskRelease?.wireVersion ?? servedAdcpVersion);
        }
        return applyResponseEnhancer(
          response,
          customName,
          taskRelease?.validationVersion ?? selectedDefault.validationVersion
        );
      };
      const wrappedHandler = (async (...args: unknown[]) => {
        const extraIndex = Math.max(0, args.length - 1);
        // The caller's context, captured only to echo it on a rejection. The
        // declared schema may strip it, and it never feeds a decision.
        const callerContext = isPlainObject(args[0]) ? args[0].context : undefined;
        // 1. Parse exactly once. The SDK validated against a passthrough
        // schema, so the declared one runs here, and a rejection is an AdCP
        // error that echoes context. Like the SDK's own validation, it runs
        // before anything reads the arguments.
        let input = args[0];
        if (inputSchema != null) {
          const parsed = await parseDeclaredToolInput(server, customName, args[0]);
          if (!parsed.success) return finalizeCustomResponse(parsed.response);
          input = parsed.data;
        }
        // 2. Every decision below reads the parsed value, and the handler
        // receives that same value. Reading the raw arguments again would let
        // a default or coercion change what identity authorization or release
        // selection approved. Schema-less tools keep the MCP SDK's runtime
        // callback shape exactly: legacy dispatch may still pass a request
        // arguments object, which version selection must inspect even though
        // the public callback type exposes only `extra`.
        const params = isPlainObject(input) ? input : {};
        const reject = (response: McpToolResponse, release?: ServedAdcpRelease): McpToolResponse =>
          finalizeCustomResponse(
            finishFrameworkRejection(
              customName,
              response,
              { context: callerContext, releaseArgs: params },
              release ?? defaultErrorRelease
            ),
            release
          );
        const identityError = await authorizeAuxiliaryIdentityTool(customName, input, args[extraIndex]);
        if (identityError) return reject(identityError);
        const selectedRelease = selectServedAdcpRelease(params, capConfig, adcpVersion, defaultAdcpVersion);
        if (isMcpToolResponse(selectedRelease)) return reject(selectedRelease);
        if (!toolAvailableForRelease(customName, selectedRelease.validationVersion)) {
          return reject(
            adcpError('VERSION_UNSUPPORTED', {
              message: `${customName} is not available in the selected AdCP release ${selectedRelease.validationVersion}.`,
              details: {
                supported_versions: supportedVersionsForTool(customName, toolVersionRanges, capConfig, adcpVersion),
              },
            }),
            selectedRelease
          );
        }
        try {
          const rawExtra = args[extraIndex] as Record<string, unknown> | undefined;
          const versionedExtra = withImmutableServedAdcpVersion(
            { ...(rawExtra ?? {}) },
            selectedRelease.validationVersion
          );
          const versionedArgs = [...args];
          versionedArgs[extraIndex] = versionedExtra;
          if (inputSchema != null) versionedArgs[0] = input;
          const response = await rawHandler(...versionedArgs);
          // A failure the handler returns still echoes the caller's context,
          // which its declared schema may have stripped from its arguments.
          if (response?.isError === true) injectContextIntoResponse(response, callerContext);
          return finalizeCustomResponse(response, selectedRelease);
        } catch (err) {
          if (isThrownAdcpError(err)) return reject(err, selectedRelease);
          if (err instanceof AdcpError) return reject(projectThrownAdcpError(err), selectedRelease);
          throw err;
        }
      }) as Parameters<typeof server.registerTool>[2];
      const customToolConfig = {
        ...(description != null && { description }),
        ...(title != null && { title }),
        ...(inputSchema != null && { inputSchema }),
        ...(outputSchema != null && { outputSchema }),
        ...(annotations != null && { annotations }),
        ...(_meta != null && { _meta }),
      } as Parameters<typeof server.registerTool>[1];
      const registered = isMcpAppToolMeta(_meta as Record<string, unknown> | undefined)
        ? registerMcpAppTool(
            server as unknown as Parameters<typeof registerMcpAppTool>[0],
            customName,
            customToolConfig as Parameters<typeof registerMcpAppTool>[2],
            wrappedHandler as Parameters<typeof registerMcpAppTool>[3]
          )
        : server.registerTool(customName, customToolConfig, wrappedHandler);
      validateToolInputAtAdcpLayer(server, customName, registered);
      registeredToolNames.add(customName);
    }
  }

  // Tool coherence warnings
  checkCoherence(registeredToolNames, logger);
  if (
    !resolveAccount &&
    process.env.NODE_ENV !== 'production' &&
    [
      'get_products',
      'list_products',
      'list_collections',
      'list_proposals',
      'get_signals',
      'request_proposals',
      'create_media_buy',
    ].some(tool => registeredToolNames.has(tool))
  ) {
    logger.warn(
      strictAccountReferences
        ? 'Account-carrying tools are registered without resolveAccount. Supplied references will fail with ACCOUNT_NOT_FOUND.'
        : 'Account-carrying tools are registered without resolveAccount. Supplied references reach handlers unverified; ' +
            'AdCP 3.3 routes refuse them with ACCOUNT_NOT_FOUND. ' +
            'Configure a reference-aware resolveAccount and set strictAccountReferences: true.'
    );
  }

  // --- Idempotency configuration guardrails ---
  //
  // A seller that registers mutating handlers but doesn't supply an
  // `idempotency` store cannot honor the v3 retry contract: buyer
  // retries will double-book because there's no replay cache. The
  // framework permits this implicit omission only in development/test,
  // where idempotency may not be the unit under test. All other
  // environments fail startup. Operators who deliberately cannot provide
  // replay safety must use the explicit `idempotency: 'disabled'` mode and
  // its acknowledgement gate. The advertised capability remains
  // `supported: false`; only a wired store can declare replay safety.
  const registeredMutatingTools = [...registeredToolNames].filter(t => MUTATING_TASKS.has(t));
  if (registeredToolNames.has('get_creative_features') && idempotency && idempotency.ttlSeconds < 86400) {
    throw new TypeError(
      'createAdcpServer: get_creative_features requires idempotency.ttlSeconds >= 86400 so keyed evaluation replays remain available for at least 24 hours.'
    );
  }
  if (registeredMutatingTools.length > 0 && !idempotency && !idempotencyDisabled) {
    const message =
      `createAdcpServer: ${registeredMutatingTools.length} mutating tools registered ` +
      `(${registeredMutatingTools.slice(0, 3).join(', ')}${
        registeredMutatingTools.length > 3 ? ', ...' : ''
      }) without an idempotency store. AdCP v3 requires sellers to support idempotent replay ` +
      `on mutating requests — buyer retries will double-book without it. ` +
      `Pass \`idempotency: createIdempotencyStore({ backend, ttlSeconds })\` or explicitly set ` +
      `\`idempotency: 'disabled'\` when the seller intentionally cannot provide replay safety.`;
    const env = process.env.NODE_ENV;
    if (env !== 'test' && env !== 'development') {
      throw new Error(message);
    }
    logger.error(message);
  }

  // MUTATING_TASKS is derived at module load by introspecting Zod
  // schemas. If Zod's internals change or the tool-request-schemas map
  // shifts, the derivation can silently return an empty set — which
  // would make every mutating request bypass idempotency enforcement.
  // Fail loud at server startup if the introspection produced
  // surprisingly few results.
  if (MUTATING_TASKS.size < 20) {
    throw new Error(
      `createAdcpServer: MUTATING_TASKS set has only ${MUTATING_TASKS.size} entries — expected at least 20. ` +
        `Schema introspection likely broke (Zod upgrade? tool-request-schemas change?). ` +
        `Check \`src/lib/utils/idempotency.ts:deriveMutatingTasks\`.`
    );
  }

  // --- Auto-register get_adcp_capabilities ---
  const protocols = detectProtocolsFromHandlers(config);

  // Idempotency capability declaration. Spec defines a discriminated
  // union (`get-adcp-capabilities-response.json` `adcp.idempotency.oneOf`):
  //   - `IdempotencySupported`  → `{ supported: true,  replay_ttl_seconds: N }`
  //   - `IdempotencyUnsupported` → `{ supported: false }` (replay_ttl_seconds MUST be absent)
  // Disabled mode flips to `IdempotencyUnsupported` so the wire contract
  // matches actual behavior — buyers reading capabilities can fall back to
  // natural-key dedup before retrying spend-committing operations. Lying
  // here (declaring `supported: true` while skipping replay) is a
  // money-flow footgun: a 504-retry under the same key double-books.
  const idempotencyCapability: GetAdCPCapabilitiesResponse['adcp']['idempotency'] =
    idempotencyDisabled || !idempotency
      ? { supported: false }
      : {
          supported: true,
          replay_ttl_seconds: idempotency.ttlSeconds,
        };

  // Preview buyers require explicit exact-release evidence; the default
  // preview server advertises the same bundled window it actually serves.
  // Wire-version aliases join only a list the seller configured: deriving a
  // list here would bind the serve-each-listed-release rule to releases the
  // seller never claimed, and change how older buyers negotiate.
  const advertisedSupportedVersions = capConfig?.supported_versions?.length
    ? withAdvertisedWireVersionAliases(capConfig.supported_versions, wireVersionAliases)
    : protocolTaskRelease?.prerelease && !servesDefaultRelease
      ? bundledReleasesForMajors(capConfig?.major_versions ?? [protocolTaskRelease.major], protocolTaskRelease).map(
          release => release.value
        )
      : undefined;
  // `major_versions` is an AdCP 3 field: required there, removed in 4.0. It is
  // built for every release and dropped below when a 4.x release is served.
  const adcpBlock: GetAdCPCapabilitiesResponse['adcp'] & Adcp3MajorVersions = {
    major_versions: capConfig?.major_versions ?? [3],
    ...((advertisedSupportedVersions?.length ? { supported_versions: [...advertisedSupportedVersions] } : {}) as Pick<
      GetAdCPCapabilitiesResponse['adcp'],
      'supported_versions'
    >),
    idempotency: idempotencyCapability,
    ...(capConfig?.capability_changes && { capability_changes: structuredClone(capConfig.capability_changes) }),
    ...(capConfig?.principal && { principal: structuredClone(capConfig.principal) }),
  };
  const capabilitiesData: GetAdCPCapabilitiesResponse = {
    status: 'completed',
    adcp: adcpBlock,
    supported_protocols: protocols as GetAdCPCapabilitiesResponse['supported_protocols'],
  };

  const hasExplicitMediaBuyFeatures = Object.keys(capConfig?.features ?? {}).length > 0;
  if (protocols.includes('media_buy') || hasExplicitMediaBuyFeatures) {
    capabilitiesData.media_buy = {
      features: {
        ...(capConfig?.features?.canonicalCreatives !== undefined && {
          canonical_creatives: capConfig.features.canonicalCreatives,
        }),
        inline_creative_management: capConfig?.features?.inlineCreativeManagement ?? false,
        property_list_filtering: capConfig?.features?.propertyListFiltering ?? false,
        content_standards: capConfig?.features?.contentStandards ?? false,
        conversion_tracking: capConfig?.features?.conversionTracking ?? false,
        audience_targeting: capConfig?.features?.audienceTargeting ?? false,
        ...(capConfig?.features?.creativeStartPolicy !== undefined && {
          creative_start_policy: capConfig.features.creativeStartPolicy,
        }),
      },
      ...(capConfig?.portfolio && { portfolio: capConfig.portfolio }),
    };
  }

  if (capConfig?.account) {
    capabilitiesData.account = {
      require_operator_auth: capConfig.account.requireOperatorAuth ?? false,
      ...(capConfig.account.authorizationEndpoint && {
        authorization_endpoint: capConfig.account.authorizationEndpoint,
      }),
      supported_billing: capConfig.account.supportedBilling ?? [],
      ...(capConfig.account.defaultBilling && { default_billing: capConfig.account.defaultBilling }),
      required_for_products: capConfig.account.requiredForProducts ?? false,
      sandbox: capConfig.account.sandbox ?? false,
      ...(identityOnboarding && { agent_onboarding: identityOnboarding }),
      ...(capConfig.account.changeFeed !== undefined && { change_feed: capConfig.account.changeFeed }),
    };
  }

  if (capConfig?.creative) {
    capabilitiesData.creative = {
      supports_compliance: capConfig.creative.supportsCompliance ?? false,
      has_creative_library: capConfig.creative.hasCreativeLibrary ?? false,
      supports_generation: capConfig.creative.supportsGeneration ?? false,
      supports_transformation: capConfig.creative.supportsTransformation ?? false,
      ...(capConfig.creative.assignmentOperations !== undefined && {
        assignment_operations: [...capConfig.creative.assignmentOperations],
      }),
    };
  }

  if (capConfig?.extensions_supported !== undefined) {
    capabilitiesData.extensions_supported = [...capConfig.extensions_supported];
  }

  if (capConfig?.ext !== undefined) {
    capabilitiesData.ext = structuredClone(capConfig.ext);
  }

  if (capConfig?.request_signing) {
    capabilitiesData.request_signing = capConfig.request_signing;
  }

  if (capConfig?.specialisms?.length) {
    capabilitiesData.specialisms = capConfig.specialisms;
  }

  if (capConfig?.overrides) {
    applyCapabilityOverrides(capabilitiesData, capConfig.overrides);
  }

  // AdCP 3.3 `account.requests`: a seller serving request_account advertises the block, and
  // `filterCapabilitiesForToolAvailability` adds the feature id for releases that define the tool
  // (and removes both for earlier ones). Seller-supplied lists come from `accountRequests`; an
  // adopter override of the block keeps its optional fields, but the task names are fixed.
  if (registeredToolNames.has('request_account')) {
    // account.requests lives in the account block, whose schema requires supported_billing. Who
    // bills is the seller's claim to make, so the SDK never fills it in.
    if (
      !Array.isArray(capabilitiesData.account?.supported_billing) ||
      capabilitiesData.account.supported_billing.length === 0
    ) {
      throw new Error(
        'createAdcpServer: request_account is advertised in the account capability block, which requires supported_billing. ' +
          "Declare who bills: capabilities.account.supportedBilling (on createAdcpServerFromPlatform, capabilities.supportedBillings), for example ['agent']."
      );
    }
    const adopterRequests = capabilitiesData.account.requests as Partial<AccountRequestsSupported> | undefined;
    const options = capConfig?.accountRequests;
    capabilitiesData.account.requests = {
      ...(adopterRequests?.supported === true ? adopterRequests : {}),
      supported: true,
      request_task: 'request_account',
      read_task: 'list_accounts',
      ...(options?.changeableAttributes?.length && { changeable_attributes: [...options.changeableAttributes] }),
      ...(options?.pendingActionKinds?.length && { pending_action_kinds: [...options.pendingActionKinds] }),
      ...(options?.eventType && { event_type: options.eventType }),
    };
  } else if (capConfig?.accountRequests) {
    throw new Error(
      'createAdcpServer: capabilities.accountRequests describes request_account; register accounts.requestAccount too.'
    );
  }

  if (webhooks) {
    const profile = webhooks.tag ?? 'adcp/webhook-signing/v1';
    if (profile !== 'adcp/webhook-signing/v1') {
      throw new Error(
        `createAdcpServer: webhooks.tag must be "adcp/webhook-signing/v1" so the emitted tag matches the advertised AdCP profile; got ${JSON.stringify(profile)}`
      );
    }
    const algorithm = webhooks.signerKey?.alg ?? webhooks.signerProvider?.algorithm;
    if (algorithm === undefined) {
      throw new Error('createAdcpServer: webhooks must provide a signing key or provider with an advertised algorithm');
    }
    capabilitiesData.webhook_signing = {
      ...capabilitiesData.webhook_signing,
      supported: true,
      profile,
      algorithms: [
        ...new Set([
          algorithm,
          // `algorithms` lists AdCP webhook-profile values; a Web Bot Auth key
          // is Ed25519 (adcp#7894), which has the value `ed25519` here.
          ...(webhooks.webBotAuth &&
          ('privateKey' in webhooks.webBotAuth.key
            ? webhooks.webBotAuth.key.privateKey.crv
            : webhooks.webBotAuth.key.publicKey.crv) === 'Ed25519'
            ? ['ed25519']
            : []),
        ]),
      ] as ('ed25519' | 'ecdsa-p256-sha256')[],
      ...(webhooks.webBotAuth && { profiles: ['adcp/webhook-signing/v1', 'web-bot-auth'] }),
      legacy_hmac_fallback: capabilitiesData.webhook_signing?.legacy_hmac_fallback ?? false,
      delivery_retry_horizon_seconds: webhooks.deliveryRetryHorizonSeconds ?? 86_400,
    };
  }

  // Resolve signing once, after capability overrides, then use this exact
  // policy for both discovery and transport enforcement. Explicit verifier
  // config remains authoritative over a conflicting capability override;
  // otherwise the post-override advertised list controls enforcement.
  const enforcedRequestSigningPolicy = signedRequests
    ? resolveEffectiveSignedRequestPolicy(
        signedRequests,
        capabilitiesData.request_signing ?? capConfig?.request_signing,
        adcpVersion
      )
    : undefined;
  if (enforcedRequestSigningPolicy) capabilitiesData.request_signing = enforcedRequestSigningPolicy;

  if (proposalRefinementCapabilities) {
    const mediaBuy = (capabilitiesData.media_buy ??= {
      features: {
        inline_creative_management: false,
        property_list_filtering: false,
        content_standards: false,
        conversion_tracking: false,
        audience_targeting: false,
      },
    });
    mediaBuy.proposal_refinement = {
      ...proposalRefinementCapabilities,
      supported_dimensions: [...proposalRefinementCapabilities.supported_dimensions],
    };
    // The 3.3 capabilities schema requires the feature id alongside the
    // declaration. Release projection drops both for older callers.
    if (proposalRefinementCapabilities.hold_extension === true) {
      const features = new Set<string>(capabilitiesData.experimental_features ?? []);
      features.add('media_buy.hold_extension');
      capabilitiesData.experimental_features = [...features] as typeof capabilitiesData.experimental_features;
    }
  }

  const compactLifecycleTools = COMPACT_MEDIA_BUY_LIFECYCLE_TOOLS.filter(tool => registeredToolNames.has(tool));
  if (compactLifecycleTools.length > 0) {
    const mediaBuy = (capabilitiesData.media_buy ??= {
      features: {
        inline_creative_management: false,
        property_list_filtering: false,
        content_standards: false,
        conversion_tracking: false,
        audience_targeting: false,
      },
    });
    mediaBuy.lifecycle_tools = compactLifecycleTools;
  }

  if (
    capabilitiesData.measurement !== undefined &&
    Array.isArray(capabilitiesData.experimental_features) &&
    capabilitiesData.experimental_features.includes('measurement.core') &&
    !capabilitiesData.supported_protocols.includes('measurement' as never)
  ) {
    capabilitiesData.supported_protocols = [
      ...capabilitiesData.supported_protocols,
      'measurement',
    ] as GetAdCPCapabilitiesResponse['supported_protocols'];
  }

  // Stamp the SDK version so conformance tooling can surface version-staleness
  // hints when the agent's reported version predates recommended helpers.
  // Cast needed because GetAdCPCapabilitiesResponse is generated and lacks
  // this field; it remains a forward-compatible extension until the spec
  // formally defines library_version in a future AdCP minor.
  (capabilitiesData as unknown as Record<string, unknown>).library_version = `@adcp/client@${LIBRARY_VERSION}`;

  async function authorizeAuxiliaryIdentityTool(
    toolName: string,
    params: unknown,
    extra: any
  ): Promise<McpToolResponse | undefined> {
    const failure = getWebBotAuthAuthorizationFailure(extra?.authInfo?.extra);
    if (failure) return webBotAuthToolFailure(failure, servedAdcpVersion);
    if (!config.identity33) return undefined;
    try {
      await config.identity33.authorize(
        withImmutableServedAdcpVersion(
          { toolName, stateStore, authInfo: extra?.authInfo, logger } as unknown as HandlerContext<TAccount>,
          adcpVersion
        ),
        toolName,
        params
      );
    } catch (error) {
      if (error instanceof TrustRecordUnavailableError)
        return adcpError('SERVICE_UNAVAILABLE', { message: error.message, recovery: 'transient' });
      if (error instanceof IdentityAuthorizationError)
        return adcpError('PERMISSION_DENIED', {
          message: error.message,
          ...(error.details && { details: { ...error.details } }),
        });
      if (error instanceof AdcpError) return projectThrownAdcpError(error);
      return adcpError('PERMISSION_DENIED', { message: 'Agent authorization failed' });
    }
    return undefined;
  }

  for (const field of ['request_signing', 'webhook_signing'] as const) {
    const signing = (
      capabilitiesData as unknown as Record<string, { profiles?: string[]; wba_draft_revision?: string }>
    )[field];
    if (signing?.profiles?.includes('web-bot-auth')) signing.wba_draft_revision = WEB_BOT_AUTH_DRAFT_REVISION;
  }

  // Passthrough inputSchema — framework validation is authoritative on
  // both transports (#909). Same rationale as the domain-tool loop above.
  server.registerTool(
    'get_adcp_capabilities',
    {
      inputSchema: frameworkInputSchemaFor('get_adcp_capabilities'),
      annotations: { readOnlyHint: true },
      _meta: frameworkToolMeta,
    },
    (async (params: any, extra: { authInfo?: ResolvedAuthInfo } = {}) => {
      const authorizationFailure = getWebBotAuthAuthorizationFailure(extra.authInfo?.extra);
      if (authorizationFailure) return webBotAuthToolFailure(authorizationFailure, servedAdcpVersion);
      const identityError = await authorizeAuxiliaryIdentityTool('get_adcp_capabilities', params, extra);
      if (identityError) return identityError;
      const callRequestValidationMode = effectiveRequestValidationMode(extra);
      const requestParams = isPlainObject(params) ? params : {};
      const releaseSelection = selectServedAdcpRelease(requestParams, capConfig, adcpVersion, defaultAdcpVersion);
      const release = isMcpToolResponse(releaseSelection)
        ? {
            validationVersion: selectedDefault.validationVersion,
            ...(servedAdcpVersion !== undefined && { wireVersion: servedAdcpVersion }),
          }
        : releaseSelection;
      const finalizeCapabilityResponse = (response: McpToolResponse): McpToolResponse => {
        sanitizeAdcpErrorEnvelope(response);
        injectContextIntoResponse(response, requestParams.context);
        injectVersionIntoResponse(response, release.wireVersion);
        return applyResponseEnhancer(response, 'get_adcp_capabilities', release.validationVersion);
      };

      if (isMcpToolResponse(releaseSelection)) {
        return finalizeCapabilityResponse(releaseSelection);
      }
      const capabilitiesDefined = releaseDefinesTool('get_adcp_capabilities', release);
      if (!capabilitiesDefined || !toolAvailableForRelease('get_adcp_capabilities', release.validationVersion)) {
        return finalizeCapabilityResponse(
          adcpError('VERSION_UNSUPPORTED', {
            message: `get_adcp_capabilities is ${capabilitiesDefined ? 'not available' : 'not defined'} in the selected AdCP release ${release.validationVersion}.`,
            details: {
              supported_versions: supportedVersionsForTool(
                'get_adcp_capabilities',
                toolVersionRanges,
                capConfig,
                adcpVersion
              ),
            },
          })
        );
      }

      if (callRequestValidationMode !== 'off') {
        const requestOutcome = validateRequest('get_adcp_capabilities', requestParams, release.validationVersion);
        if (!requestOutcome.valid) {
          logger.warn(
            `Schema validation warning (request) for get_adcp_capabilities: ${formatIssues(requestOutcome.issues, 3, { rootSchemaId: requestOutcome.schemaId })}`,
            {
              tool: 'get_adcp_capabilities',
              issues: requestOutcome.issues,
            }
          );
          if (callRequestValidationMode === 'strict') {
            return finalizeCapabilityResponse(
              adcpError(
                'INVALID_REQUEST',
                buildAdcpValidationErrorPayload('get_adcp_capabilities', 'request', requestOutcome.issues, {
                  exposeSchemaPath: exposeErrorDetails,
                  rootSchemaId: requestOutcome.schemaId,
                })
              )
            );
          }
        }
      }

      if (agentRegistry !== undefined && extra.authInfo !== undefined) {
        const authInfo = extra.authInfo;
        const inboundCredential = authInfo.extra?.credential;
        const credential = authInfo.credential ?? (inboundCredential as ResolvedAuthInfo['credential'] | undefined);
        try {
          const resolved = await agentRegistry.resolve({
            ...(credential !== undefined && { credential }),
            ...(authInfo.extra !== undefined && { extra: authInfo.extra }),
            input: params,
          });
          if (resolved?.status === 'suspended' || resolved?.status === 'blocked') {
            return finalizeCapabilityResponse(
              adcpError(resolved.status === 'suspended' ? 'AGENT_SUSPENDED' : 'AGENT_BLOCKED', {
                message:
                  resolved.status === 'suspended'
                    ? 'Buyer agent is suspended. Contact the seller to restore access.'
                    : 'Buyer agent is blocked.',
                recovery: 'terminal',
              })
            );
          }
        } catch (err) {
          logger.warn('Buyer-agent registry resolution failed for get_adcp_capabilities', {
            error: err instanceof Error ? redactCredentialPatterns(err.message) : redactCredentialPatterns(String(err)),
          });
          return finalizeCapabilityResponse(
            adcpError('SERVICE_UNAVAILABLE', {
              message: 'Buyer-agent registry is unavailable',
              recovery: 'transient',
            })
          );
        }
      }
      let data = structuredClone(capabilitiesData) as GetAdCPCapabilitiesResponse;
      filterCapabilitiesForToolAvailability(
        data,
        registeredToolNames,
        release.validationVersion,
        (tool, version) =>
          releaseDefinesTool(tool, { validationVersion: version }) && toolAvailableForRelease(tool, version)
      );
      const selected = parseAdcpRelease(release.validationVersion);
      const principalBlock = (data.adcp as { principal?: { supported_sections?: string[] } }).principal;
      if (principalBlock && selected !== undefined) {
        if (selected.major === 3 && selected.minor < 2) {
          // adcp.principal and its protocol.principal feature id are 3.2 surfaces.
          delete (data.adcp as { principal?: unknown }).principal;
          if (data.experimental_features) {
            data.experimental_features = (data.experimental_features as string[]).filter(
              feature => feature !== 'protocol.principal'
            ) as typeof data.experimental_features;
          }
        } else if (selected.major === 3 && selected.minor === 2 && principalBlock.supported_sections) {
          // reporting_subscriptions is a 3.3 section.
          principalBlock.supported_sections = principalBlock.supported_sections.filter(
            section => section !== 'reporting_subscriptions'
          );
          if (principalBlock.supported_sections.length === 0) delete (data.adcp as { principal?: unknown }).principal;
        }
      }
      const reportingOfferings = (data.media_buy?.reporting_delivery as { offerings?: unknown[] } | undefined)
        ?.offerings;
      if (
        Array.isArray(reportingOfferings) &&
        !reportingSubscriptionReleaseFieldsV1(release.validationVersion).offeringDimensions
      ) {
        // standard_dimensions and unmapped_dimensions (adcontextprotocol/adcp#8585) only when
        // the served bundle's offering schema defines them; earlier ones are closed.
        for (const offering of reportingOfferings as Array<Record<string, unknown>>) {
          delete offering.standard_dimensions;
          delete offering.unmapped_dimensions;
        }
      }
      if (selected !== undefined && selected.major === 3 && selected.minor < 3) {
        // AdCP 3.3 reporting registration fields. A seller listing only sync_principal
        // serves reporting registration to 3.3 callers only.
        const reporting = data.media_buy?.reporting_delivery as
          | (Record<string, unknown> & { configuration_task?: string; offerings?: Array<{ offering_id?: unknown }> })
          | undefined;
        const features = data.experimental_features as string[] | undefined;
        if (reporting) {
          delete reporting.configuration_tasks;
          delete reporting.subscriptions;
          // A 1.2 report definition serves 3.3 callers only (core/reporting-report-definition.json
          // package_dimension); with no offering left there is nothing to advertise.
          const adcp33Only = new Set(capConfig?.reportingAdcp33OnlyOfferingIds ?? []);
          if (adcp33Only.size > 0 && Array.isArray(reporting.offerings)) {
            reporting.offerings = reporting.offerings.filter(
              offering => typeof offering.offering_id !== 'string' || !adcp33Only.has(offering.offering_id)
            );
          }
          if (reporting.configuration_task === undefined || reporting.offerings?.length === 0) {
            delete (data.media_buy as { reporting_delivery?: unknown }).reporting_delivery;
            if (features) {
              data.experimental_features = features.filter(
                feature => feature !== 'media_buy.reporting_delivery'
              ) as typeof data.experimental_features;
            }
          }
        }
        if (data.experimental_features) {
          data.experimental_features = (data.experimental_features as string[]).filter(
            feature => feature !== 'media_buy.reporting_subscriptions'
          ) as typeof data.experimental_features;
        }
      }
      if (
        selected !== undefined &&
        (selected.major > 3 || (selected.major === 3 && selected.minor >= 2)) &&
        data.request_signing?.supported === true
      ) {
        // 3.2's advertised contract is strict even when the internal verifier
        // temporarily accepts the legacy serialization during a rolling deploy.
        data.request_signing = { ...data.request_signing, covers_content_digest: 'required' };
      }
      const servesAdcp30 = selected?.major === 3 && selected.minor === 0;
      if (servesAdcp30) {
        data = projectCapabilitiesToVersion(data, release.validationVersion);
      }
      if (translationSteps(adcpVersion, release.validationVersion).length > 0) {
        // Remove what the served release does not define (DR-0024): the schema
        // diff every other task response gets, plus newer experimental ids. The
        // 3.0 allow-list above already projected properties but cannot filter ids.
        // identity33 does not exempt older callers: they cannot use 3.3 identity.
        const options = { fromVersion: adcpVersion, toVersion: release.validationVersion };
        const projected = servesAdcp30
          ? projectExperimentalFeaturesForRelease(data, options)
          : projectCapabilitiesForRelease(data, options);
        data = projected.data;
        if (projected.drifts.length > 0) {
          logger.info(`Converted get_adcp_capabilities response down to AdCP ${release.validationVersion}`, {
            tool: 'get_adcp_capabilities',
            drifts: projected.drifts,
          });
          reportVersionTranslation({
            tool: 'get_adcp_capabilities',
            direction: 'response',
            fromVersion: adcpVersion,
            toVersion: release.validationVersion,
            drifts: projected.drifts,
          });
        }
      }
      if (selected !== undefined && (selected.major < 3 || (selected.major === 3 && selected.minor === 1))) {
        if (data.webhook_signing) {
          delete (
            data.webhook_signing as NonNullable<GetAdCPCapabilitiesResponse['webhook_signing']> & {
              delivery_retry_horizon_seconds?: number;
            }
          ).delivery_retry_horizon_seconds;
        }
        delete (data.adcp as GetAdCPCapabilitiesResponse['adcp'] & { capability_changes?: unknown }).capability_changes;
        const forwardMediaBuy = data.media_buy as
          | (NonNullable<typeof data.media_buy> & {
              lifecycle_tools?: string[];
              proposal_refinement?: ProposalRefinementCapabilities;
            })
          | undefined;
        if (forwardMediaBuy) {
          delete forwardMediaBuy.proposal_refinement;
          if (forwardMediaBuy.lifecycle_tools) {
            forwardMediaBuy.lifecycle_tools = forwardMediaBuy.lifecycle_tools.filter(
              tool =>
                !COMPACT_MEDIA_BUY_LIFECYCLE_TOOLS.includes(tool as (typeof COMPACT_MEDIA_BUY_LIFECYCLE_TOOLS)[number])
            );
            if (forwardMediaBuy.lifecycle_tools.length === 0) delete forwardMediaBuy.lifecycle_tools;
          }
        }
      }
      if (selected !== undefined && selected.major > 3) {
        delete (data.adcp as Adcp3MajorVersions).major_versions;
      }
      if (selected !== undefined && selected.major < 3) {
        delete (data.adcp as { supported_versions?: string[] }).supported_versions;
        if (data.media_buy?.features !== undefined) {
          delete (data.media_buy.features as { canonical_creatives?: boolean }).canonical_creatives;
        }
        delete (data as unknown as Record<string, unknown>).library_version;
      }
      const ctx = requestParams.context;
      if (ctx !== null && typeof ctx === 'object' && !Array.isArray(ctx)) {
        (data as any).context = ctx;
      }
      // Capabilities are assembled in the 3.x listing names; answer in the
      // served release's.
      const servedVocabulary = listingVocabularyForRelease(release.validationVersion);
      const capabilityRenames = createListingRenameReport();
      const renamedData = renameListingVocabulary(data, servedVocabulary, capabilityRenames);
      if (renamedData !== data) {
        data = renamedData;
        reportListingRename(
          'get_adcp_capabilities',
          'response',
          release.validationVersion,
          capabilityRenames,
          servedVocabulary
        );
      }
      const response = capabilitiesResponse(data);
      injectVersionIntoResponse(response, release.wireVersion);
      // A capabilities-only server (no domain tools registered yet) has no
      // protocol name it can truthfully place in supported_protocols. Keep
      // discovery callable without inventing one; once a protocol is
      // registered, the selected release schema is authoritative.
      if (responseValidationMode !== 'off' && data.supported_protocols.length > 0) {
        const validationPayload = structuredClone(response.structuredContent);
        if (proposalRefinementCapabilities && isPlainObject(validationPayload?.media_buy)) {
          delete validationPayload.media_buy.proposal_refinement;
          delete validationPayload.media_buy.lifecycle_tools;
        }
        const responseOutcome =
          config.identity33 && isAdcpVersionAtLeast(release.wireVersion, '3.3')
            ? validateIdentity33Payload(
                'get_adcp_capabilities',
                'response',
                validationPayload,
                release.validationVersion
              )
            : validateResponse('get_adcp_capabilities', validationPayload, release.validationVersion);
        if (!responseOutcome.valid) {
          logger.warn(
            `Schema validation warning (response) for get_adcp_capabilities: ${formatIssues(responseOutcome.issues, 3, { rootSchemaId: responseOutcome.schemaId })}`,
            {
              tool: 'get_adcp_capabilities',
              issues: responseOutcome.issues,
              variant: responseOutcome.variant,
            }
          );
          if (responseValidationMode === 'strict') {
            return finalizeCapabilityResponse(
              adcpError(
                'VALIDATION_ERROR',
                buildAdcpValidationErrorPayload('get_adcp_capabilities', 'response', responseOutcome.issues, {
                  exposeSchemaPath: exposeErrorDetails,
                  rootSchemaId: responseOutcome.schemaId,
                })
              )
            );
          }
        }
      }
      return applyResponseEnhancer(response, 'get_adcp_capabilities', release.validationVersion);
    }) as Parameters<typeof server.registerTool>[2]
  );
  registeredToolNames.add('get_adcp_capabilities');

  for (const toolName of toolVersionRanges.keys()) {
    if (!registeredToolNames.has(toolName)) {
      throw new Error(`createAdcpServer: toolVersions.${toolName} does not name a registered tool`);
    }
    if (supportedVersionsForTool(toolName, toolVersionRanges, capConfig, adcpVersion).length === 0) {
      const configuredRange = config.toolVersions?.[toolName];
      throw new Error(
        `createAdcpServer: toolVersions.${toolName} range ${JSON.stringify(configuredRange)} does not overlap ` +
          `the server's advertised releases ${JSON.stringify(buildSupportedVersionsList(capConfig, adcpVersion))}`
      );
    }
  }

  const configuredRelease = parseAdcpRelease(protocolBundleKey);
  const serves32OrNewer =
    configuredRelease !== undefined &&
    (configuredRelease.major > 3 || (configuredRelease.major === 3 && configuredRelease.minor >= 2));
  if (mcpToolProfile === 'media-buy' && !serves32OrNewer) {
    throw new Error('createAdcpServer: mcpToolProfile="media-buy" requires adcpVersion 3.2 or newer');
  }
  const activeMcpToolProfile: Exclude<AdcpMcpToolProfile, 'auto'> =
    mcpToolProfile === 'media-buy' || (mcpToolProfile === 'auto' && serves32OrNewer && compactLifecycleTools.length > 0)
      ? 'media-buy'
      : 'all';
  const mediaBuyProfileTools = new Set<string>(MEDIA_BUY_MCP_TOOL_PROFILE);
  // Discovery resolves an accepted wire-version alias to its target before
  // selecting a release, exactly as `installWireVersionAliases` does for a
  // tool call, so an alias-pinned caller lists the target release's tools and
  // schemas. A refused alias (`wireVersionAliases: false`, or a target this
  // server does not serve exactly) is left as sent, like any other prerelease.
  const resolveDiscoveryAlias = (requestedVersion: string | undefined): string | undefined =>
    requestedVersion === undefined ? undefined : (wireVersionAliases.get(requestedVersion) ?? requestedVersion);
  const discoveryFallback = (requestedVersion: unknown): ServedAdcpRelease | undefined => {
    if (!parseAdcpRelease(requestedVersion)?.prerelease) return undefined;
    if (!parseAdcpRelease(selectedDefault.validationVersion)?.prerelease) return selectedDefault;
    const ceiling = parseAdcpRelease(adcpVersion)!;
    const stable = selectServedAdcpRelease(
      { adcp_version: `${ceiling.major}.${ceiling.minor}` },
      capConfig,
      adcpVersion,
      defaultAdcpVersion
    );
    return isMcpToolResponse(stable) ? undefined : stable;
  };
  const wrappedToolsList = wrapSdkRequestHandler(server, 'tools/list', async (original, request, extra) => {
    const response = await original(request, extra);
    if (response == null || typeof response !== 'object') return response;
    const tools = (response as { tools?: unknown }).tools;
    if (!Array.isArray(tools)) return response;

    const listParams = isPlainObject((request as { params?: unknown }).params)
      ? ((request as { params: Record<string, unknown> }).params ?? {})
      : {};
    const listMeta = isPlainObject(listParams._meta) ? listParams._meta : {};
    const requestedListRelease = resolveDiscoveryAlias(
      typeof listParams.adcp_version === 'string'
        ? listParams.adcp_version
        : typeof listMeta.adcp_version === 'string'
          ? listMeta.adcp_version
          : undefined
    );
    const selectedListRelease = selectServedAdcpRelease(
      { adcp_version: requestedListRelease },
      capConfig,
      adcpVersion,
      defaultAdcpVersion
    );
    const listRelease = isMcpToolResponse(selectedListRelease)
      ? discoveryFallback(requestedListRelease)
      : selectedListRelease;
    if (!listRelease) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'VERSION_UNSUPPORTED',
        (selectedListRelease as McpToolResponse).structuredContent
      );
    }
    const parsedListRelease = parseAdcpRelease(listRelease.validationVersion);
    const listServes32OrNewer =
      parsedListRelease !== undefined &&
      (parsedListRelease.major > 3 || (parsedListRelease.major === 3 && parsedListRelease.minor >= 2));
    const listMcpToolProfile: Exclude<AdcpMcpToolProfile, 'auto'> =
      activeMcpToolProfile === 'media-buy' && listServes32OrNewer ? 'media-buy' : 'all';

    const visibleTools = tools.filter(tool => {
      const toolName = (tool as { name?: unknown } | null)?.name;
      if (typeof toolName !== 'string') return true;
      // Compact lifecycle names do not exist before 3.2. Keep a mistakenly
      // supplied forward handler callable only after the configured server
      // pin advances; never advertise it from a 3.0/3.1 endpoint.
      const frameworkAdcpTool =
        (tool as { _meta?: Record<string, unknown> })._meta?.adcp_version === newestServedRelease;
      if (frameworkAdcpTool && !releaseDefinesTool(toolName, listRelease)) return false;
      if (!toolAvailableForRelease(toolName, listRelease.validationVersion)) return false;
      return listMcpToolProfile === 'all' || mediaBuyProfileTools.has(toolName);
    });
    const projectedTools = visibleTools.map(tool => {
      const toolName = (tool as { name?: unknown } | null)?.name;
      if (typeof toolName !== 'string') return tool;
      const toolRecord = tool as Record<string, unknown>;
      const meta = isPlainObject(toolRecord._meta) ? toolRecord._meta : undefined;
      const frameworkAdcpTool = meta?.adcp_version === newestServedRelease;
      const inputSchema =
        listMcpToolProfile === 'media-buy'
          ? getMcpProfileInputSchema(toolName, 'media-buy', listRelease.validationVersion)
          : frameworkAdcpTool
            ? releaseProjectedInputHints(toolName, toolRecord.inputSchema, listRelease.validationVersion)
            : undefined;
      return {
        ...toolRecord,
        ...(frameworkAdcpTool && {
          _meta: { ...meta, adcp_version: listRelease.advertisedVersion ?? listRelease.validationVersion },
        }),
        ...(inputSchema && { inputSchema }),
      };
    });

    return {
      ...(response as Record<string, unknown>),
      tools: projectedTools,
      _meta: {
        ...((response as { _meta?: Record<string, unknown> })._meta ?? {}),
        adcp_version: listRelease.advertisedVersion ?? listRelease.validationVersion,
        adcp_profile: listMcpToolProfile,
      },
    };
  });
  if (!wrappedToolsList) {
    throw new Error(
      'createAdcpServer: failed to install MCP tools/list profile filtering; the MCP SDK request-handler internals may have changed'
    );
  }

  // Keep the canonical handler result (and idempotency cache entry) free of
  // client-specific compatibility decoration. The low-level tools/call seam is
  // after the registered handler has finalized/cached its response and is the
  // first point where the legacy MCP SDK exposes negotiated clientInfo.
  const wrappedToolsCallForStructuredFallback = wrapSdkRequestHandler(
    server,
    'tools/call',
    async (original, request, extra) => {
      const response = await original(request, extra);
      const clientInfo = server.server.getClientVersion();
      const clientCapabilities = server.server.getClientCapabilities();
      return applyStructuredContentTextFallback(response, structuredContentTextFallback, {
        transport: 'mcp',
        ...(clientInfo !== undefined && { clientInfo }),
        ...(clientCapabilities !== undefined && {
          clientCapabilities: clientCapabilities as Readonly<Record<string, unknown>>,
        }),
      });
    }
  );
  if (!wrappedToolsCallForStructuredFallback) {
    throw new Error(
      'createAdcpServer: failed to install MCP structured-content fallback decoration; ' +
        'the MCP SDK request-handler internals may have changed'
    );
  }

  // Validate `credentialPolicy.tools` keys against the FULL registered
  // tool set, including `get_adcp_capabilities` (registered just above).
  // Earlier placement (before this tool was added) made
  // `tools: { get_adcp_capabilities: 'lax' }` spuriously throw — low
  // real-world impact (the tool never carries credentials) but the
  // typo-check claim "the registered tool set is authoritative" was
  // false for that one tool. Catches typos at construction so an
  // adopter's `tools: { activte_signal: 'lax' }` (missing 'a') doesn't
  // silently no-op the per-tool override and start fail-closing
  // legitimate buyer-creds traffic in production. Also re-validates
  // the `patterns.matcher`/`patterns.extend` mutual-exclusion at
  // construction so the diagnostic doesn't wait for first traffic.
  validateCredentialPolicy(credentialPolicy, registeredToolNames);

  const compliance = {
    async reset({
      force = false,
      allowProduction = false,
    }: { force?: boolean; allowProduction?: boolean } = {}): Promise<void> {
      // Check NODE_ENV BEFORE store-shape probes: the environment guard
      // is the strongest signal that "this is not a test harness." An
      // operator who reached this call in production by mistake hits the
      // env gate regardless of which backend they wired.
      if (!allowProduction && process.env.NODE_ENV === 'production') {
        throw new Error(
          'AdcpServer.compliance.reset: refused to run with NODE_ENV=production. ' +
            'Pass `{ allowProduction: true }` if you deliberately set NODE_ENV=production in a test environment, ' +
            'or unset NODE_ENV before running storyboards.'
        );
      }
      // Positive allowlist for stores, not method-presence. A
      // PostgresStateStore might expose `.clear()` for its own test
      // utility needs — we don't want method-existence alone to permit
      // a flush that would take out a shared test cluster. `force: true`
      // is the documented opt-in for non-memory backends.
      const stateStoreIsMemory = stateStore instanceof InMemoryStateStore;
      const idempotencyIsFlushable = !idempotency || hasIdempotencyClearAll(idempotency);
      if (!force) {
        if (!stateStoreIsMemory) {
          throw new Error(
            'AdcpServer.compliance.reset: configured stateStore is not InMemoryStateStore. ' +
              'Pass `{ force: true }` to acknowledge that flushing the configured backend is safe for this environment ' +
              '(e.g., a disposable test Postgres).'
          );
        }
        if (!idempotencyIsFlushable) {
          throw new Error(
            'AdcpServer.compliance.reset: configured idempotency backend does not expose `clearAll()`. ' +
              'Use `memoryBackend()` for test harnesses, or pass `{ force: true }` to skip idempotency flush.'
          );
        }
      }
      // `force` bypasses the allowlist checks but never the flush
      // itself — if we reached here, the caller wants the flush to
      // happen. `clear()` is only called when the store exposes it;
      // a store without `clear()` reaching here under `force: true`
      // is a no-op for the state side, which matches the shape the
      // caller opted into.
      const storeWithClear = stateStore as unknown as { clear?: () => void };
      if (typeof storeWithClear.clear === 'function') storeWithClear.clear();
      if (idempotency && idempotency.clearAll) await idempotency.clearAll();
      if (taskRegistry?.clear) await taskRegistry.clear();
    },
  };
  const wrapped: AdcpServerInternal = wrapMcpServer(server, compliance, newestServedRelease, {
    structuredContentTextFallback,
    defaultAdcpVersion,
  });
  setToolVersionAvailabilityResolver(wrapped, (toolName, release) => {
    if (!toolAvailableForRelease(toolName, release)) return false;
    if (config.customTools?.[toolName] !== undefined) return true;
    // Helpers such as createAdcpServerFromPlatform register gated or
    // adopter-owned tools after createAdcpServer returns. They are not part of
    // the canonical manifest snapshot above, so do not make modern discovery
    // hide them merely because releaseDefinesTool cannot find a schema entry.
    if (!registeredToolNames.has(toolName)) return true;
    return releaseDefinesTool(toolName, { validationVersion: release });
  });
  setDiscoveryVersionResolver(wrapped, rawRequestedVersion => {
    const requestedVersion = resolveDiscoveryAlias(rawRequestedVersion);
    const selected = selectServedAdcpRelease(
      { adcp_version: requestedVersion },
      capConfig,
      adcpVersion,
      defaultAdcpVersion
    );
    if (isMcpToolResponse(selected)) {
      const fallback = discoveryFallback(requestedVersion);
      if (fallback) return fallback.advertisedVersion ?? fallback.validationVersion;
      throw new McpError(ErrorCode.InvalidParams, 'VERSION_UNSUPPORTED', selected.structuredContent);
    }
    return selected.advertisedVersion ?? selected.validationVersion;
  });
  setMcpToolProfile(wrapped, activeMcpToolProfile);
  setMcpAppResources(wrapped, mcpAppResources);

  // Attach the auto-wired preTransport so `serve()` mounts the verifier
  // on the HTTP transport. Stashed under a non-enumerable symbol property
  // on the wrapper — it's a private contract between this function and
  // `serve()` for wiring, not part of the AdcpServer public API.
  if (signedRequests) {
    const preTransport = buildSignedRequestsPreTransport(
      signedRequests,
      enforcedRequestSigningPolicy!,
      newestServedRelease
    );
    const transportPermitted = registerSignedRequestTransportGuard(wrapped, preTransport);
    let preTransportConsumed = false;
    Object.defineProperty(wrapped, ADCP_PRE_TRANSPORT, {
      get() {
        preTransportConsumed = true;
        return preTransport;
      },
      enumerable: false,
      configurable: true,
    });
    const connect = wrapped.connect.bind(wrapped);
    wrapped.connect = async transport => {
      if (!preTransportConsumed && !transportPermitted(transport)) {
        throw new Error(
          'signedRequests verifier is not mounted: direct server.connect(transport) does not run HTTP middleware. ' +
            'Use serve(), createA2AAdapter(), or mount server[ADCP_PRE_TRANSPORT] before handling requests. ' +
            'For custom authentication, compose verifySignatureAsAuthenticator({ webBotAuth }) and capture rawBody.'
        );
      }
      return connect(transport);
    };
  }

  const signedRequestsState: AdcpSignedRequestsState = {
    autoWired: Boolean(signedRequests),
    specialismClaimed: claimsSignedRequests,
    capabilitySupported: capConfig?.request_signing?.supported === true,
    mismatch: claimsSignedRequests && !signedRequests ? 'claim_without_config' : 'ok',
  };
  Object.defineProperty(wrapped, ADCP_SIGNED_REQUESTS_STATE, {
    value: signedRequestsState,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  Object.defineProperty(wrapped, ADCP_STATE_STORE, {
    value: stateStore,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  Object.defineProperty(wrapped, ADCP_TASK_MESSAGE_QUEUE, {
    value: Boolean(taskMessageQueue),
    enumerable: false,
    configurable: true,
    writable: false,
  });
  // Mark when `instructions` was supplied as a function, so `serve()` can
  // refuse `reuseAgent: true` — the function is captured once at construction
  // and would not re-evaluate per session under server reuse.
  if (instructionsIsFn) {
    Object.defineProperty(wrapped, ADCP_INSTRUCTIONS_FN, {
      value: true,
      enumerable: false,
      configurable: true,
      writable: false,
    });
    if (resolveInstructionsForTransport) {
      Object.defineProperty(wrapped, ADCP_INSTRUCTIONS_RESOLVER, {
        value: resolveInstructionsForTransport,
        enumerable: false,
        configurable: true,
        writable: false,
      });
    }
  }
  // Expose the capabilitiesData object so post-registration helpers
  // (registerTestController) can add spec-defined capability blocks
  // — comply_test_controller is registered AFTER createAdcpServer,
  // so the compliance_testing block can't be emitted eagerly.
  Object.defineProperty(wrapped, ADCP_CAPABILITIES, {
    value: capabilitiesData,
    enumerable: false,
    configurable: true,
    writable: false,
  });

  logger.info('AdCP server created', {
    tools: [...registeredToolNames],
    protocols,
    signedRequests: signedRequestsState,
  });

  if (config.identity33) {
    for (const method of [
      'initialize',
      'tools/list',
      'tools/call',
      'resources/list',
      'resources/read',
      'prompts/list',
      'prompts/get',
      'tasks/get',
      'tasks/list',
      'tasks/cancel',
      'tasks/result',
    ])
      wrapSdkRequestHandler(server, method, (original, request, extra) =>
        withIdentity33SchemaScope(() => original(request, extra))
      );
  }

  wrapSdkRequestHandler(server, 'tools/call', (original, request, extra) => {
    const failure = getWebBotAuthAuthorizationFailure((extra as { authInfo?: ResolvedAuthInfo })?.authInfo?.extra);
    return failure ? webBotAuthToolFailure(failure, servedAdcpVersion) : original(request, extra);
  });

  return wrapped;
}
