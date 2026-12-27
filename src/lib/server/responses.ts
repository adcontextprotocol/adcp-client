/**
 * Typed response builders for AdCP MCP servers.
 *
 * @deprecated For new code, use `createAdcpServerFromPlatform` from
 * `@adcp/sdk/server` instead — it constructs wire responses internally
 * from your typed `DecisioningPlatform` return values, so adopters don't
 * touch these builders. The functions below remain exported for v5
 * adopters wiring raw MCP tool handlers (mid-migration), and for adopters
 * shaping bespoke tools the platform interface doesn't yet model. For new
 * v6 adopters, ignore this whole module — the framework handles wire
 * shaping.
 *
 * Each function takes typed data (compile-time checked against AdCP schemas)
 * and returns an MCP-compatible tool response with `content` (text summary)
 * + `structuredContent` (typed payload).
 *
 * The input parameter enforces the AdCP schema shape at compile time.
 * The return type is compatible with MCP SDK's CallToolResult.
 *
 * @example
 * ```typescript
 * import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
 * import { legacyCapabilitiesResponse, legacyProductsResponse, adcpError } from '@adcp/sdk/server';
 * import { GetProductsRequestSchema } from '@adcp/sdk/schemas';
 *
 * const server = new McpServer({ name: 'My Agent', version: '1.0.0' });
 *
 * server.registerTool(
 *   'get_adcp_capabilities',
 *   { inputSchema: {} },
 *   async () => capabilitiesResponse({ supported_protocols: ['media_buy'] })
 * );
 *
 * server.registerTool(
 *   'get_products',
 *   { inputSchema: GetProductsRequestSchema.shape },
 *   async (params) => legacyProductsResponse({ products: myProducts, cache_scope: 'account' })
 * );
 * ```
 */

import type { GetAdCPCapabilitiesResponse } from '../types/tools.generated';
import type { Adcp3ValidActions } from '../types/adcp-3x-fields';
import type { GetMediaBuyDeliveryResponse } from '../types/tools.generated';
import type { RequireCacheScopeWhenProducts, ServerPayload } from '../types/server-payload';
import { validActionsForStatus } from './media-buy-helpers';
import type { CancelMediaBuyInput } from './media-buy-helpers';
import { projectReportingDeliveryConfigStates } from './reporting-delivery-config';
import {
  ACCOUNT_REQUEST_RESULT_KEYS,
  projectAccountRequestResultFields,
  projectAccountResponseIdentityFields,
} from './account-response-identity';
import type {
  ListCreativeFormatsResponse,
  GetProductsResponse,
  CreateMediaBuySuccess,
  UpdateMediaBuySuccess,
  GetMediaBuysResponse,
  ProvidePerformanceFeedbackSuccess,
  BuildCreativeSuccess,
  BuildCreativeMultiSuccess,
  PreviewCreativeSingleResponse,
  PreviewCreativeBatchResponse,
  PreviewCreativeVariantResponse,
  GetCreativeDeliveryResponse,
  ListCreativesResponse,
  SyncCreativesError,
  SyncCreativesSuccess,
  GetSignalsResponse,
  ActivateSignalSuccess,
  ListAccountsResponse,
  RequestAccountResponse,
  ListPropertyListsResponse,
  ListCollectionListsResponse,
  ListContentStandardsResponse,
  GetPlanAuditLogsResponse,
  ReportUsageRequest,
  ReportUsageResponse,
  SyncAccountsResponse,
  SyncGovernanceResponse,
} from '../types/tools.generated';
import type {
  AcquireRightsResponse,
  AcquireRightsAcquired,
  AcquireRightsPendingApproval,
  AcquireRightsRejected,
  UpdateRightsResponse,
  UpdateRightsSuccess,
  CreativeApprovalResponse,
  CreativeApproved,
  CreativeRejected,
  CreativePendingReview,
  CreativeApprovalError,
} from '../types/core.generated';

/**
 * MCP-compatible tool response shape.
 *
 * `structuredContent` is optional because error responses legitimately carry
 * only `content` (the human-readable error text) — forcing every wrapper to
 * fabricate an empty structuredContent obscures the success/error split.
 * All success builders in this file still populate it.
 *
 * Uses Record<string, unknown> for structuredContent to satisfy
 * MCP SDK's CallToolResult index signature requirement.
 */
export interface McpToolResponse {
  [key: string]: unknown;
  content: Array<{
    type: 'text';
    text: string;
    /** Optional MCP content-block metadata. */
    _meta?: Record<string, unknown>;
  }>;
  structuredContent?: Record<string, unknown>;
}

// Explicit summaries are framework metadata, not wire data. Keep the marker
// out-of-band so later framework-owned response rewrites can preserve an
// adopter disclosure without serializing bookkeeping into structuredContent.
const explicitResponseSummaries = new WeakMap<object, string>();

/** @internal */
export function _getExplicitResponseSummary(response: McpToolResponse): string | undefined {
  return explicitResponseSummaries.get(response);
}

// MCP SDK requires structuredContent to have an index signature ({ [x: string]: unknown }).
// Generated AdCP types are TypeScript interfaces without index signatures. At runtime,
// JSON objects are always Records — this bridge is safe.
export function toStructuredContent(data: object): Record<string, unknown> {
  return data as unknown as Record<string, unknown>;
}

const MEDIA_BUY_STATUS_VALUES = new Set([
  'pending_creatives',
  'pending_start',
  'active',
  'paused',
  'completed',
  'rejected',
  'canceled',
]);

function completedStructuredContent(data: object, opts?: { splitMediaBuyStatus?: boolean }): Record<string, unknown> {
  const structured = { ...toStructuredContent(data) };
  if (
    opts?.splitMediaBuyStatus === true &&
    typeof structured.status === 'string' &&
    MEDIA_BUY_STATUS_VALUES.has(structured.status)
  ) {
    if (structured.media_buy_status === undefined) structured.media_buy_status = structured.status;
    delete structured.status;
  }
  if (structured.status === undefined) structured.status = 'completed';
  return structured;
}

function failedStructuredContent(data: object): Record<string, unknown> {
  const structured = { ...toStructuredContent(data) };
  if (structured.status === undefined) structured.status = 'failed';
  return structured;
}

function stripNotificationConfigSecrets<T extends object>(row: T): T {
  const notificationConfigs = (row as { notification_configs?: unknown }).notification_configs;
  if (!Array.isArray(notificationConfigs)) return row;
  return {
    ...row,
    notification_configs: notificationConfigs.map(config => {
      if (config == null || typeof config !== 'object') return config;
      const authentication = (config as { authentication?: unknown }).authentication;
      if (authentication == null || typeof authentication !== 'object') return config;
      const { credentials: _credentials, ...authenticationWithoutCredentials } = authentication as Record<
        string,
        unknown
      >;
      const stripped = { ...(config as Record<string, unknown>) };
      if (Object.keys(authenticationWithoutCredentials).length > 0) {
        stripped.authentication = authenticationWithoutCredentials;
      } else {
        delete stripped.authentication;
      }
      return stripped;
    }),
  };
}

function stripBusinessEntityBank<T extends object>(row: T, key: 'billing_entity' | 'invoice_recipient'): T {
  const entity = (row as Record<string, unknown>)[key];
  if (entity == null || typeof entity !== 'object') return row;
  if (!('bank' in entity)) return row;
  const { bank: _bank, ...entityWithoutBank } = entity as Record<string, unknown>;
  const stripped = { ...row } as Record<string, unknown>;
  if (Object.keys(entityWithoutBank).length > 0) {
    stripped[key] = entityWithoutBank;
  } else {
    delete stripped[key];
  }
  return stripped as T;
}

function stripGovernanceAgentAuthentication<T extends object>(row: T): T {
  const governanceAgents = (row as { governance_agents?: unknown }).governance_agents;
  if (!Array.isArray(governanceAgents)) return row;
  return {
    ...row,
    governance_agents: governanceAgents.map(agent => {
      if (agent == null || typeof agent !== 'object' || !('authentication' in agent)) return agent;
      const { authentication: _authentication, ...agentWithoutAuthentication } = agent as Record<string, unknown>;
      return agentWithoutAuthentication;
    }),
  };
}

/**
 * Drop every write-only and credential-bearing account field: the operator-handoff
 * `destination_billing_entity` (request-only, including its non-bank fields),
 * `billing_entity.bank`, `notification_configs[].authentication.credentials`,
 * `governance_agents[].authentication`, and the framework-internal `authInfo` /
 * `ctx_metadata`. Copies; never mutates the input, so a store record passed
 * straight through stays intact.
 */
function stripAccountCredentialFields<T extends object>(account: T): T {
  const {
    destination_billing_entity: _destination,
    authInfo: _authInfo,
    ctx_metadata: _metadata,
    ...responseFields
  } = account as T & {
    destination_billing_entity?: unknown;
    authInfo?: unknown;
    ctx_metadata?: unknown;
  };
  return stripGovernanceAgentAuthentication(
    stripBusinessEntityBank(stripNotificationConfigSecrets(responseFields), 'billing_entity')
  ) as T;
}

function stripAccountWriteOnlyFields<T extends object>(account: T, syncResult = false): T {
  // Keep write-only fields out of response payloads and the idempotency replay cache.
  const response = stripAccountCredentialFields(account);
  const stripped = { ...response, ...projectAccountResponseIdentityFields(response) } as T;
  if (syncResult) {
    for (const key of ACCOUNT_REQUEST_RESULT_KEYS) delete (stripped as Record<string, unknown>)[key];
    Object.assign(stripped, projectAccountRequestResultFields(response));
  }
  const reportingDeliveryConfigs = (stripped as { reporting_delivery_configs?: unknown }).reporting_delivery_configs;
  if (reportingDeliveryConfigs === undefined) return stripped;
  return {
    ...stripped,
    reporting_delivery_configs: projectReportingDeliveryConfigStates(
      reportingDeliveryConfigs as Parameters<typeof projectReportingDeliveryConfigStates>[0]
    ),
  } as T;
}

function stripAccountsWriteOnlyFields<T extends { accounts?: unknown }>(data: T, syncResult = false): T {
  if (!Array.isArray(data.accounts)) return data;
  return {
    ...data,
    accounts: data.accounts.map(account =>
      account != null && typeof account === 'object' ? stripAccountWriteOnlyFields(account, syncResult) : account
    ),
  };
}

/**
 * An AdCP 3.3 `AccountRequest`: a resolved request embeds the full `Account`,
 * which gets the same scrub as a `list_accounts` row. `requested` echoes the
 * buyer's terms and must never echo write-only fields either, so a handler that
 * spreads the inbound request into it is scrubbed of credentials too.
 */
function stripAccountRequestWriteOnlyFields<T extends object>(request: T): T {
  const { account, requested } = request as { account?: unknown; requested?: unknown };
  const accountIsObject = account != null && typeof account === 'object';
  const requestedIsObject = requested != null && typeof requested === 'object';
  if (!accountIsObject && !requestedIsObject) return request;
  return {
    ...request,
    ...(accountIsObject && { account: stripAccountWriteOnlyFields(account) }),
    ...(requestedIsObject && { requested: stripAccountCredentialFields(requested) }),
  };
}

function stripAccountRequestsWriteOnlyFields<T extends { account_requests?: unknown }>(data: T): T {
  if (!Array.isArray(data.account_requests)) return data;
  return {
    ...data,
    account_requests: data.account_requests.map(request =>
      request != null && typeof request === 'object' ? stripAccountRequestWriteOnlyFields(request) : request
    ),
  };
}

function stripMediaBuyWriteOnlyFields<T extends object>(buy: T): T {
  let stripped = stripBusinessEntityBank(buy, 'invoice_recipient');
  const account = (stripped as { account?: unknown }).account;
  if (account == null || typeof account !== 'object') return stripped;
  return {
    ...stripped,
    account: stripAccountWriteOnlyFields(account),
  };
}

function stripMediaBuysWriteOnlyFields<T extends { media_buys?: unknown }>(data: T): T {
  if (!Array.isArray(data.media_buys)) return data;
  return {
    ...data,
    media_buys: data.media_buys.map(buy =>
      buy != null && typeof buy === 'object' ? stripMediaBuyWriteOnlyFields(buy) : buy
    ),
  };
}

// `setup` is only ever nested inside an `Account` (the IO-signing / pending_approval
// path). A top-level `setup` on a media buy response means the builder read the
// storyboard's "setup.url" shorthand as a top-level field. The strict handler types
// would catch this, but `DomainHandler` accepts `Record<string, unknown>` for DX,
// so the error has to move to runtime.
function assertNoTopLevelSetup(data: unknown, builder: string): void {
  if (data != null && typeof data === 'object' && 'setup' in data) {
    throw new Error(
      `${builder}: \`setup\` is not a field on the media buy — it belongs inside \`account.setup\`. ` +
        `Move \`{ setup: { url, message } }\` to \`{ account: { ..., setup: { url, message } } }\`. ` +
        `The setup URL is a property of the Account (returned alongside \`status: 'pending_approval'\`), not the MediaBuy.`
    );
  }
}

/**
 * Build a get_adcp_capabilities response.
 *
 * `supported_protocols` lists AdCP domain protocols (media_buy, signals, governance, etc.),
 * NOT transport protocols (mcp, a2a).
 *
 * Stamps the v3 protocol envelope's required `status: "completed"` field at
 * the top level of `structuredContent`. Synchronous task responses MUST carry
 * `status` per `protocol-envelope.json` (AdCP #4876); without it the
 * `v3_envelope_integrity/no_legacy_status_fields` conformance step fails.
 * The status is injected here rather than added to `GetAdCPCapabilitiesResponse`
 * because it's an envelope concern, not a payload field — the wire shape and
 * the typed payload model live at different layers.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function capabilitiesResponse(
  data: ServerPayload<GetAdCPCapabilitiesResponse>,
  summary?: string
): McpToolResponse {
  return {
    content: [{ type: 'text', text: summary ?? 'Agent capabilities retrieved' }],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a get_products response.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function productsResponse(
  data: RequireCacheScopeWhenProducts<ServerPayload<GetProductsResponse>>,
  summary?: string
): McpToolResponse {
  const structured = completedStructuredContent(data);
  const defaultSummary =
    data.unchanged === true ? 'Product feed unchanged' : `Found ${(data.products ?? []).length} products`;
  const response: McpToolResponse = {
    content: [{ type: 'text', text: summary ?? defaultSummary }],
    structuredContent: structured,
  };
  if (summary !== undefined) explicitResponseSummaries.set(response, summary);
  return response;
}

/**
 * Build a successful create_media_buy response.
 *
 * Applies protocol defaults when not explicitly provided:
 * - `revision` defaults to `1` (initial revision for optimistic concurrency)
 * - `confirmed_at` defaults to the current ISO 8601 timestamp
 * - `valid_actions` populated from status via `validActionsForStatus()` when
 *   `status` is provided but `valid_actions` is not
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function mediaBuyResponse(
  data: ServerPayload<CreateMediaBuySuccess> & Adcp3ValidActions,
  summary?: string
): McpToolResponse {
  assertNoTopLevelSetup(data, 'mediaBuyResponse');
  const withDefaults = { ...stripMediaBuyWriteOnlyFields(data) };
  const legacyStatus = (withDefaults as typeof withDefaults & { status?: unknown }).status;
  if (withDefaults.media_buy_status == null && typeof legacyStatus === 'string') {
    withDefaults.media_buy_status = legacyStatus as NonNullable<typeof withDefaults.media_buy_status>;
  }
  if (withDefaults.revision === undefined) {
    withDefaults.revision = 1;
  }
  if (withDefaults.confirmed_at === undefined) {
    withDefaults.confirmed_at = new Date().toISOString();
  }
  if (withDefaults.valid_actions === undefined && withDefaults.media_buy_status != null) {
    withDefaults.valid_actions = validActionsForStatus(withDefaults.media_buy_status);
  }
  return {
    content: [{ type: 'text', text: summary ?? `Media buy ${withDefaults.media_buy_id} created` }],
    structuredContent: completedStructuredContent(withDefaults, { splitMediaBuyStatus: true }),
  };
}

/**
 * Build a get_media_buy_delivery response.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function deliveryResponse(data: ServerPayload<GetMediaBuyDeliveryResponse>, summary?: string): McpToolResponse {
  return {
    content: [
      {
        type: 'text',
        text:
          summary ??
          `Delivery data for ${data.media_buy_deliveries.length} media buy${data.media_buy_deliveries.length === 1 ? '' : 's'}`,
      },
    ],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a list_accounts response.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function listAccountsResponse(data: ServerPayload<ListAccountsResponse>, summary?: string): McpToolResponse {
  // A resolved account_requests[] item embeds a full Account: scrub it like the rows.
  const stripped = stripAccountRequestsWriteOnlyFields(stripAccountsWriteOnlyFields(data));
  return {
    content: [{ type: 'text', text: summary ?? `Found ${stripped.accounts.length} accounts` }],
    structuredContent: completedStructuredContent(stripped),
  };
}

/**
 * Build a list_creative_formats response.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function listCreativeFormatsResponse(
  data: ServerPayload<ListCreativeFormatsResponse>,
  summary?: string
): McpToolResponse {
  return {
    content: [{ type: 'text', text: summary ?? `Found ${data.formats.length} creative formats` }],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a successful update_media_buy response.
 *
 * When `media_buy_status` is provided but `valid_actions` is not, auto-populates
 * `valid_actions` from `validActionsForStatus()`.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function updateMediaBuyResponse(
  data: ServerPayload<UpdateMediaBuySuccess> & Adcp3ValidActions,
  summary?: string
): McpToolResponse {
  assertNoTopLevelSetup(data, 'updateMediaBuyResponse');
  const withDefaults = { ...stripBusinessEntityBank(data, 'invoice_recipient') };
  const legacyStatus = (withDefaults as typeof withDefaults & { status?: unknown }).status;
  if (withDefaults.media_buy_status == null && typeof legacyStatus === 'string') {
    withDefaults.media_buy_status = legacyStatus as NonNullable<typeof withDefaults.media_buy_status>;
  }
  if (withDefaults.valid_actions === undefined && withDefaults.media_buy_status != null) {
    withDefaults.valid_actions = validActionsForStatus(withDefaults.media_buy_status);
  }
  return {
    content: [{ type: 'text', text: summary ?? `Media buy ${withDefaults.media_buy_id} updated` }],
    structuredContent: completedStructuredContent(withDefaults, { splitMediaBuyStatus: true }),
  };
}

/**
 * Build a get_media_buys response.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function getMediaBuysResponse(data: ServerPayload<GetMediaBuysResponse>, summary?: string): McpToolResponse {
  if (Array.isArray(data.media_buys)) {
    for (const buy of data.media_buys) {
      assertNoTopLevelSetup(buy, 'getMediaBuysResponse');
    }
  }
  const stripped = stripMediaBuysWriteOnlyFields(data);
  return {
    content: [
      {
        type: 'text',
        text: summary ?? `Found ${stripped.media_buys.length} media buy${stripped.media_buys.length === 1 ? '' : 's'}`,
      },
    ],
    structuredContent: completedStructuredContent(stripped),
  };
}

/**
 * Build a successful provide_performance_feedback response.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function performanceFeedbackResponse(
  data: ServerPayload<ProvidePerformanceFeedbackSuccess>,
  summary?: string
): McpToolResponse {
  return {
    content: [{ type: 'text', text: summary ?? 'Performance feedback accepted' }],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a successful build_creative response (single format).
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function buildCreativeResponse(data: ServerPayload<BuildCreativeSuccess>, summary?: string): McpToolResponse {
  // Optional-chain the default summary — handler responses that drop
  // `format_id` still reach the wire-level schema validator (which names
  // the missing field), instead of crashing the dispatcher here with an
  // opaque `Cannot read properties of undefined (reading 'id')`.
  const formatId = data.creative_manifest?.format_id?.id;
  return {
    content: [{ type: 'text', text: summary ?? (formatId ? `Creative built: ${formatId}` : 'Creative built') }],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a successful build_creative response (multi-format).
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function buildCreativeMultiResponse(
  data: ServerPayload<BuildCreativeMultiSuccess>,
  summary?: string
): McpToolResponse {
  const count = data.creative_manifests?.length ?? 0;
  return {
    content: [{ type: 'text', text: summary ?? `Built ${count} creative formats` }],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a preview_creative response.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function previewCreativeResponse(
  data: PreviewCreativeSingleResponse | PreviewCreativeBatchResponse | PreviewCreativeVariantResponse,
  summary?: string
): McpToolResponse {
  const defaultSummary =
    data.response_type === 'single'
      ? (() => {
          const n = (data as PreviewCreativeSingleResponse).previews.length;
          return `Preview generated: ${n} variant${n === 1 ? '' : 's'}`;
        })()
      : data.response_type === 'batch'
        ? (() => {
            const n = (data as PreviewCreativeBatchResponse).results.length;
            return `Batch preview: ${n} result${n === 1 ? '' : 's'}`;
          })()
        : `Variant preview generated`;
  return {
    content: [{ type: 'text', text: summary ?? defaultSummary }],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a get_creative_delivery response.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function creativeDeliveryResponse(
  data: ServerPayload<GetCreativeDeliveryResponse>,
  summary?: string
): McpToolResponse {
  return {
    content: [{ type: 'text', text: summary ?? `Creative delivery data for ${data.currency} report` }],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a list_creatives response.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function listCreativesResponse(data: ServerPayload<ListCreativesResponse>, summary?: string): McpToolResponse {
  return {
    content: [
      {
        type: 'text',
        text:
          summary ?? `Found ${data.query_summary.total_matching} creatives (${data.query_summary.returned} returned)`,
      },
    ],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a list_property_lists response. The governance property-list catalog
 * is returned under the required `lists` wrapper — use this helper so
 * handlers can't accidentally emit a bare array at the top level (which the
 * storyboard runner flags as shape drift).
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function listPropertyListsResponse(
  data: ServerPayload<ListPropertyListsResponse>,
  summary?: string
): McpToolResponse {
  return {
    content: [
      {
        type: 'text',
        text: summary ?? `Found ${data.lists.length} property list${data.lists.length === 1 ? '' : 's'}`,
      },
    ],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a list_collection_lists response. Companion to
 * `listPropertyListsResponse` — same `lists` wrapper shape; parallel
 * governance surface for program-level collections.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function listCollectionListsResponse(
  data: ServerPayload<ListCollectionListsResponse>,
  summary?: string
): McpToolResponse {
  return {
    content: [
      {
        type: 'text',
        text: summary ?? `Found ${data.lists.length} collection list${data.lists.length === 1 ? '' : 's'}`,
      },
    ],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a list_content_standards response. The response type is a union
 * (success branch with `standards` array, error branch with `errors`) —
 * the helper wraps either shape verbatim; schema-level invariants are
 * enforced at wire validation, not here.
 *
 * Discriminates on `'standards' in data` rather than `'errors' in data` so
 * a legitimate success response that happens to carry advisory `errors`
 * still gets a counted summary. The error-only text fires only when
 * `standards` is absent. Mirrors `acquireRightsResponse`'s success-first
 * discrimination pattern a few screens down.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function listContentStandardsResponse(
  data: ServerPayload<ListContentStandardsResponse>,
  summary?: string
): McpToolResponse {
  const defaultSummary =
    'standards' in data
      ? `Found ${data.standards.length} content standard${data.standards.length === 1 ? '' : 's'}`
      : 'Content standards lookup error';
  return {
    content: [{ type: 'text', text: summary ?? defaultSummary }],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a get_plan_audit_logs response. Wraps the audit data array under
 * the required `plans` key — handlers that return a bare array trip the
 * storyboard runner's shape-drift hint.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function getPlanAuditLogsResponse(
  data: ServerPayload<GetPlanAuditLogsResponse>,
  summary?: string
): McpToolResponse {
  return {
    content: [
      {
        type: 'text',
        text: summary ?? `Audit data for ${data.plans.length} plan${data.plans.length === 1 ? '' : 's'}`,
      },
    ],
    structuredContent: completedStructuredContent(data),
  };
}

type SyncCreativesResponsePayload = ServerPayload<SyncCreativesSuccess> | ServerPayload<SyncCreativesError>;

function isSyncCreativesErrorPayload(data: SyncCreativesResponsePayload): data is ServerPayload<SyncCreativesError> {
  return (
    Array.isArray((data as { errors?: unknown }).errors) && !Array.isArray((data as { creatives?: unknown }).creatives)
  );
}

/**
 * Build a sync_creatives response. Accepts both row-level success payloads
 * and operation-level error payloads. If a payload includes `creatives`, the
 * builder treats it as success-shaped even when advisory row errors are also
 * present; operation-level errors are the errors-only arm.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function syncCreativesResponse(data: SyncCreativesResponsePayload, summary?: string): McpToolResponse {
  if (isSyncCreativesErrorPayload(data)) {
    const firstError = data.errors[0];
    const defaultSummary = firstError ? `${firstError.code}: ${firstError.message}` : 'Sync creatives failed';
    return {
      content: [{ type: 'text', text: summary ?? defaultSummary }],
      isError: true,
      structuredContent: failedStructuredContent(data),
    };
  }

  return {
    content: [
      {
        type: 'text',
        text: summary ?? `Synced ${data.creatives.length} creative${data.creatives.length === 1 ? '' : 's'}`,
      },
    ],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a get_signals response.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function getSignalsResponse(data: ServerPayload<GetSignalsResponse>, summary?: string): McpToolResponse {
  return {
    content: [
      {
        type: 'text',
        text: summary ?? `Found ${(data.signals ?? []).length} signal${(data.signals ?? []).length === 1 ? '' : 's'}`,
      },
    ],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a successful activate_signal response.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function activateSignalResponse(data: ServerPayload<ActivateSignalSuccess>, summary?: string): McpToolResponse {
  return {
    content: [
      {
        type: 'text',
        text:
          summary ??
          `Signal activated across ${data.deployments.length} deployment${data.deployments.length === 1 ? '' : 's'}`,
      },
    ],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Build a cancel response for update_media_buy with action: 'cancel'.
 *
 * Eliminates the cancellation metadata trap by requiring `canceled_by`
 * and auto-setting `canceled_at`, `status: 'canceled'`, and `valid_actions: []`.
 *
 * Note: `cancellation` is not yet on the `UpdateMediaBuySuccess` generated type
 * (it exists on the full `MediaBuy` entity). This builder constructs the response
 * as a plain object to include it. When the upstream schema adds `cancellation`
 * to the update response, this can be tightened.
 *
 * @example
 * ```typescript
 * server.registerTool(
 *   'update_media_buy',
 *   { inputSchema: UpdateMediaBuyRequestSchema.shape },
 *   async (params) => {
 *     if (params.action === 'cancel') {
 *       return cancelMediaBuyResponse({
 *         media_buy_id: params.media_buy_id,
 *         canceled_by: 'buyer',
 *         revision: currentRevision + 1,
 *       });
 *     }
 *     // ... handle other actions
 *   }
 * );
 * ```
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function cancelMediaBuyResponse(input: CancelMediaBuyInput, summary?: string): McpToolResponse {
  const cancellation: Record<string, unknown> = {
    canceled_at: input.canceled_at ?? new Date().toISOString(),
    canceled_by: input.canceled_by,
  };
  if (input.reason !== undefined) {
    cancellation.reason = input.reason;
  }

  const data: Record<string, unknown> = {
    media_buy_id: input.media_buy_id,
    status: 'canceled',
    valid_actions: [],
    revision: input.revision,
    cancellation,
  };
  if (input.affected_packages !== undefined) {
    data.affected_packages = input.affected_packages;
  }
  if (input.sandbox !== undefined) {
    data.sandbox = input.sandbox;
  }

  return {
    content: [{ type: 'text', text: summary ?? `Media buy ${input.media_buy_id} canceled` }],
    structuredContent: completedStructuredContent(data, { splitMediaBuyStatus: true }),
  };
}

/**
 * Build an `acquire_rights` response. Thin envelope wrapper — enforces the
 * discriminated union on `status` at the type level, wraps the domain object
 * in `content` + `structuredContent`, nothing else. Schema-level constraints
 * (credential length, schemes cardinality, required-field presence) belong
 * in wire-level Zod validation, not here.
 *
 * Enable dev-time enforcement via
 * `createAdcpServer({ validation: { responses: 'strict' } })` until it
 * becomes the default.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function acquireRightsResponse(data: ServerPayload<AcquireRightsResponse>, summary?: string): McpToolResponse {
  const dataAsAny = data as AcquireRightsResponse & { rights_status?: string; rights_id?: string };
  const defaultSummary =
    'errors' in data
      ? 'Rights acquisition error'
      : dataAsAny.rights_status === 'acquired'
        ? `Rights ${dataAsAny.rights_id} acquired`
        : dataAsAny.rights_status === 'rejected'
          ? `Rights ${dataAsAny.rights_id} rejected`
          : `Rights ${dataAsAny.rights_id} pending approval`;
  return {
    content: [{ type: 'text', text: summary ?? defaultSummary }],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Per-variant constructor — builds an `AcquireRightsAcquired` success response
 * and wraps it. Cleaner autocomplete than `acquireRightsResponse({ rights_status: 'acquired', ... })`
 * because a coding agent typing `acquireRightsAcqu…` gets the required-fields
 * shape directly without reading a 4-variant union.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function acquireRightsAcquired(
  data: Omit<AcquireRightsAcquired, 'rights_status'>,
  summary?: string
): McpToolResponse {
  return acquireRightsResponse({ ...data, rights_status: 'acquired' } as unknown as AcquireRightsResponse, summary);
}

/** Per-variant constructor for the `pending_approval` branch. */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function acquireRightsPendingApproval(
  data: Omit<AcquireRightsPendingApproval, 'rights_status'>,
  summary?: string
): McpToolResponse {
  return acquireRightsResponse(
    { ...data, rights_status: 'pending_approval' } as unknown as AcquireRightsResponse,
    summary
  );
}

/** Per-variant constructor for the `rejected` branch. */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function acquireRightsRejected(
  data: Omit<AcquireRightsRejected, 'rights_status'>,
  summary?: string
): McpToolResponse {
  return acquireRightsResponse({ ...data, rights_status: 'rejected' } as unknown as AcquireRightsResponse, summary);
}

/**
 * Build an `update_rights` response. Wraps a `UpdateRightsResponse` (success
 * or error arm — discriminated structurally on `errors` presence) in the
 * standard `content` + `structuredContent` envelope. The framework auto-
 * applies this wrapper for v6 typed-platform handlers; direct callers are
 * v5 raw-handler adopters only.
 *
 * Mirrors `acquireRightsResponse`'s shape conventions (success-first
 * default summary, error pass-through).
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function updateRightsResponse(data: ServerPayload<UpdateRightsResponse>, summary?: string): McpToolResponse {
  // AdCP 3 calls `effective_at` `implementation_date`.
  const effectiveAt =
    'errors' in data
      ? undefined
      : (data.effective_at ?? (data as { implementation_date?: string | null }).implementation_date);
  const defaultSummary =
    'errors' in data
      ? 'Rights update error'
      : effectiveAt == null
        ? `Rights ${data.rights_id} update pending approval`
        : `Rights ${data.rights_id} updated`;
  return {
    content: [{ type: 'text', text: summary ?? defaultSummary }],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Per-variant constructor for the success arm. The wire spec doesn't
 * carry a `status` discriminator on `update_rights` (unlike
 * `acquire_rights`); success is identified structurally by absence of
 * `errors`. The narrow constructor is still useful — it gives autocomplete
 * the success-shape fields (`terms`, `generation_credentials`,
 * `rights_constraint`) without crossing the union.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function updateRightsSuccess(data: ServerPayload<UpdateRightsSuccess>, summary?: string): McpToolResponse {
  return updateRightsResponse(data as unknown as UpdateRightsResponse, summary);
}

/**
 * Build a `creative_approval` webhook response.
 *
 * Unlike the other builders in this module, `creative_approval` is NOT an
 * MCP/A2A tool — the spec models it as an HTTP webhook. The buyer POSTs
 * a `CreativeApprovalRequest` to the `approval_webhook` URL returned in
 * `acquire_rights`; the brand-rights agent reviews and returns one of four
 * arms (Approved / Rejected / PendingReview / Error). Adopters wire this
 * builder into their HTTP server's response path — see the
 * `BrandRightsPlatform.reviewCreativeApproval` Platform method and the
 * skill at `skills/build-brand-rights-agent/SKILL.md` for the receiver
 * pattern.
 *
 * Returns the raw JSON-serializable payload, NOT an `McpToolResponse` —
 * webhooks have no `content` envelope. Adopters serialize this to JSON and
 * write to the HTTP response body.
 *
 * The decision builders emit the AdCP 3.1+ shape: the decision is
 * `approval_status` and top-level `status` is the task status. An AdCP 3.0
 * buyer reads the decision from `status`, so project the body for the buyer's
 * release with `projectResponseForRelease('creative_approval', body, release)`
 * from `@adcp/sdk/adapters/version`. A 3.1+ buyer may pin that release with
 * the request's `adcp_version`; a 3.0 buyer sends none, so fall back to
 * `ctx.servedAdcpVersion` stored with the rights grant at `acquire_rights`,
 * the call that returned the `approval_webhook` URL.
 */
export function creativeApprovalResponse(data: CreativeApprovalResponse): CreativeApprovalResponse {
  return data;
}

/** Per-variant builder input: the decision is set by the builder, so it may be omitted. */
type CreativeApprovalVariantInput<T extends { approval_status: string }> = Omit<T, 'approval_status'> & {
  approval_status?: T['approval_status'];
};

/** Per-variant constructor for the `approved` branch — webhook payload. */
export function creativeApprovalApproved(data: CreativeApprovalVariantInput<CreativeApproved>): CreativeApproved {
  return { ...data, approval_status: 'approved', status: 'completed' } as CreativeApproved;
}

/** Per-variant constructor for the `rejected` branch — webhook payload. */
export function creativeApprovalRejected(data: CreativeApprovalVariantInput<CreativeRejected>): CreativeRejected {
  return { ...data, approval_status: 'rejected', status: 'completed' } as CreativeRejected;
}

/** Per-variant constructor for the `pending_review` branch — webhook payload. */
export function creativeApprovalPendingReview(
  data: CreativeApprovalVariantInput<CreativePendingReview>
): CreativePendingReview {
  return { ...data, approval_status: 'pending_review', status: 'completed' } as CreativePendingReview;
}

/** Per-variant constructor for the multi-error arm — webhook payload. */
export function creativeApprovalError(data: CreativeApprovalError): CreativeApprovalError {
  return data;
}

/**
 * Build a `sync_accounts` response. Thin envelope wrapper accepting the full
 * `SyncAccountsResponse` union; error payloads pass through.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function syncAccountsResponse(data: ServerPayload<SyncAccountsResponse>, summary?: string): McpToolResponse {
  const stripped = 'accounts' in data ? stripAccountsWriteOnlyFields(data, true) : data;
  const defaultSummary =
    'errors' in stripped
      ? 'Account sync error'
      : `Synced ${stripped.accounts?.length ?? 0} account${stripped.accounts?.length === 1 ? '' : 's'}`;
  return {
    content: [{ type: 'text', text: summary ?? defaultSummary }],
    structuredContent: completedStructuredContent(stripped),
  };
}

/**
 * Build a `request_account` response (AdCP 3.3, experimental). The `request`
 * a seller returns (on the completed and the failed arm) is scrubbed like a
 * `list_accounts` `account_requests[]` item: a resolved request embeds the full
 * `Account`, and without this its bank details, governance-agent and webhook
 * credentials, and `destination_billing_entity` reached the wire and the
 * idempotency replay cache.
 *
 * @internal Framework wrap for `request_account`; not part of the public barrel.
 */
export function requestAccountResponse(data: ServerPayload<RequestAccountResponse>, summary?: string): McpToolResponse {
  const request = (data as { request?: unknown }).request;
  const stripped =
    request != null && typeof request === 'object'
      ? { ...data, request: stripAccountRequestWriteOnlyFields(request) }
      : data;
  return {
    content: [{ type: 'text', text: summary ?? 'request_account completed' }],
    structuredContent: { ...toStructuredContent(stripped) },
  };
}

/**
 * Build a sync_governance response. The spec permits two top-level shapes
 * (success / error); the type union enforces discrimination on `status`.
 *
 * Strips `governance_agents[i].authentication` from every row before emit:
 * the spec marks `authentication.credentials` write-only (the buyer sends
 * the bearer; the seller persists it for outbound `check_governance` calls
 * but MUST NOT echo it back). The natural `{ ...entry.governance_agents[i] }`
 * echo idiom would compile silently against the typed return shape and ship
 * credentials over the wire AND into the idempotency replay cache, arming
 * the buyer (and any subsequent caller hitting the same key) to impersonate
 * the seller against the governance agent. Strip is enforced at the wire-
 * emit boundary so both v5 (`opts.accounts.syncGovernance`) and v6
 * (`AccountStore.syncGovernance`) paths are protected.
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function syncGovernanceResponse(data: ServerPayload<SyncGovernanceResponse>, summary?: string): McpToolResponse {
  const stripped = stripGovernanceAgentSecrets(data);
  return {
    content: [{ type: 'text', text: summary ?? 'Governance registration synced' }],
    structuredContent: completedStructuredContent(stripped),
  };
}

function stripGovernanceAgentSecrets(
  data: ServerPayload<SyncGovernanceResponse>
): ServerPayload<SyncGovernanceResponse> {
  if (!('accounts' in data) || !Array.isArray(data.accounts)) return data;
  return {
    ...data,
    accounts: data.accounts.map(row => {
      if (!row.governance_agents) return row;
      return {
        ...row,
        // AdCP 3.1.0-beta.2 narrowed the wire shape to `{ url }` only;
        // `categories` was removed (per-agent category signaling moved
        // out of band) and `authentication` remains write-only. Project
        // explicitly to defeat JS / `as any` smuggling of either field.
        governance_agents: row.governance_agents.map(a => ({ url: a.url })),
      };
    }),
  };
}

/**
 * Build a `report_usage` response. Thin envelope wrapper. Schema-level
 * `accepted` requiredness is enforced at the type level (via
 * `ReportUsageResponse.accepted: number`) and at wire-level validation;
 * this builder does not re-assert it.
 *
 * @example
 * ```typescript
 * // Explicit:
 * reportUsage: async (params) =>
 *   reportUsageResponse({ accepted: 8, errors: [{ usage_index: 2, message: 'invalid' }] })
 *
 * // Ack every usage[] row with optional errors (shortcut):
 * reportUsage: async (params) => reportUsageResponse.acceptAll(params)
 * ```
 */
/** @deprecated v6: `createAdcpServerFromPlatform` constructs wire responses from typed platform returns. Direct use is for v5 raw-handler adopters mid-migration only. */
export function reportUsageResponse(data: ServerPayload<ReportUsageResponse>, summary?: string): McpToolResponse {
  return {
    content: [
      { type: 'text', text: summary ?? `Accepted ${data.accepted} usage record${data.accepted === 1 ? '' : 's'}` },
    ],
    structuredContent: completedStructuredContent(data),
  };
}

/**
 * Shortcut for the common case: accept all rows in the request, optionally
 * minus any `errors[]` the caller computed. Sets
 * `accepted = (request.usage?.length ?? 0) - errors.length`.
 *
 * Use with honest errors — passing no `errors` when rows failed validation
 * is lying to buyers and the audit trail.
 */
reportUsageResponse.acceptAll = function acceptAll(
  request: ReportUsageRequest,
  opts?: { errors?: ReportUsageResponse['errors']; summary?: string }
): McpToolResponse {
  const total = request.usage?.length ?? 0;
  const errors = opts?.errors ?? [];
  const accepted = Math.max(0, total - errors.length);
  return reportUsageResponse(
    {
      status: errors.length > 0 ? 'failed' : 'completed',
      accepted,
      ...(errors.length > 0 ? { errors } : {}),
    } as ReportUsageResponse,
    opts?.summary
  );
};
