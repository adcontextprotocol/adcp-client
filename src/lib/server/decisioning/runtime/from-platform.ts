import {
  isIdentity33SchemaScope,
  withIdentity33SchemaScope,
  bindIdentity33SchemaScope,
} from '../../../validation/schema-loader';
import { existingSyncAccounts, checkSyncAccountRows, projectAccountList } from '../../account-sync-contract';
/**
 * Build an `AdcpServer` from a `DecisioningPlatform` impl.
 *
 * v6.0 alpha entry point. Translates the per-specialism platform interface
 * into the framework's existing handler-style config and delegates to
 * `createAdcpServer()`. This means every framework primitive — idempotency,
 * RFC 9421 signing, governance, schema validation, state store, MCP/A2A
 * wire mapping, sandbox boundary — applies unchanged. The new code is the
 * adapter shim, not a forked runtime.
 *
 * **Adopter shape (unified hybrid):** each HITL-eligible tool is a single
 * method. The method returns the wire success arm (sync fast path) OR
 * `ctx.handoffToTask(fn)` to promote the call to a background task (HITL
 * slow path). Adopters branch per-call; framework detects the `TaskHandoff`
 * marker and dispatches accordingly:
 *
 *   - Sync path: framework awaits the return value in foreground; projects
 *     it to the wire success arm. `throw new AdcpError(...)` projects to
 *     the wire `adcp_error` envelope.
 *   - HITL path: framework detects the `TaskHandoff` marker, allocates
 *     `taskId`, returns the submitted envelope to the buyer immediately,
 *     then runs the handoff function in background. The function's return
 *     value becomes the task's terminal `result`; `taskCtx.reject(...)`
 *     becomes a business `rejected` result, and thrown `AdcpError` becomes
 *     the terminal `error`.
 *
 * Generic thrown errors (`Error`, `TypeError`) fall through to the
 * framework's `SERVICE_UNAVAILABLE` mapping.
 *
 * **Wired surface (6.0):** `SalesPlatform` (14 tools — 3 required core +
 * 11 optional; unified hybrid on `create_media_buy` / `sync_creatives`),
 * `CreativeBuilderPlatform` (build_creative / sync_creatives unified
 * hybrid, optional preview_creative sync-only, optional refineCreative),
 * `AudiencePlatform.syncAudiences`, `SignalsPlatform` (get_signals /
 * activate_signal), `AccountStore` (reportUsage, getAccountFinancials),
 * `ContentStandardsPlatform`, `CampaignGovernancePlatform`,
 * `TenantRegistry` (multi-tenant health), `createPostgresTaskRegistry`,
 * `tasks/get` wire handler, per-server + module-level `publishStatusChange`.
 *
 * **Still deferred (rc.1+):** MCP Resources subscription projection for
 * `publishStatusChange`. The no-account tool surface (`preview_creative`,
 * `list_creative_formats`, `provide_performance_feedback`) is now typed
 * via `NoAccountCtx<TCtxMeta>` — handlers receive `ctx.account: Account |
 * undefined` and must narrow before reading `ctx_metadata`.
 *
 * Status: Preview / 6.0. Exported from the canonical `@adcp/sdk/server`
 * entry point; the decisioning implementation remains preview until GA.
 *
 * @public
 */

import { isAccountProvisioningTask } from '../../account-provisioning';
import { warnAccountReferenceDeprecation } from '../../account-reference-warnings';
import { randomUUID } from 'node:crypto';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { AdcpServer } from '../../adcp-server';
import {
  createAdcpServer,
  COMPACT_MEDIA_BUY_MUTATION_TOOLS,
  type AdcpServerConfig,
  type MediaBuyHandlers,
  type ProposalNegotiationHandlers,
  type CreativeHandlers,
  type EventTrackingHandlers,
  type AccountHandlers,
  type SignalsHandlers,
  type SponsoredIntelligenceHandlers,
  type GovernanceHandlers,
  type BrandRightsHandlers,
  type HandlerContext,
  type AdcpServerToolName,
} from '../../create-adcp-server';
import { GetProductsRequest_BuyingModeValues } from '../../../types/inline-enums.generated';
import type { DecisioningPlatform, RequiredPlatformsFor, RequiredCapabilitiesFor } from '../platform';
import type { ComplianceTestingCapabilities } from '../capabilities';
import { normalizeTargetingCapabilities } from '../capabilities';
import { isAdcpVersionAtLeast, isPre31AdcpVersion, isValidAdcpVersion } from '../../../utils/adcp-version-config';
import { omitsEnvelopeStatusForRelease } from '../../../utils/envelope-status-compat';
import type { Account, AccountResolutionMode, ResolvedAuthInfo, ResolveContext } from '../account';
import {
  AccountNotFoundError,
  normalizeAccountResolution,
  refAccountId,
  refHasNaturalKey,
  toWireAccount,
  toWireSyncAccountRow,
  type WireSyncAccountRow,
  type WireSyncGovernanceRow,
  toWireSyncGovernanceRow,
  type SyncAccountsResultRow,
} from '../account';
import type { BuyerAgent, BuyerAgentBillingMode, BuyerAgentRegistry } from '../buyer-agent';
import { suggestBilling } from '../buyer-agent';
import { AdcpError, type AdcpStructuredError } from '../async-outcome';
import {
  findPlatformIdMismatch,
  projectPlatformIdsForRelease,
  toolHasPlatformIdRows,
} from '../../../utils/platform-id';
import type { CreativeBuilderPlatform } from '../specialisms/creative';
import type { CreativeAdServerPlatform } from '../specialisms/creative-ad-server';
import type { CanonicalPreviewCreativeRequest } from '../../../v2/projection/creative-delivery';
import type { Audience } from '../specialisms/audiences';
import type { RequestContext } from '../context';
import {
  maybeInterceptFinalize,
  maybePersistDraftAfterGetProducts,
  maybeReserveProposalForCreateMediaBuy,
  finalizeProposalConsumption,
  releaseProposalReservation,
  maybeHydrateRecipesForMediaBuyId,
  type ReservedProposal,
  type Recipe as ProposalRecipe,
} from '../proposal';
import type {
  AccountReference,
  BillingParty,
  BrandReference,
  BuildCreativeMultiSuccess,
  BuildCreativeSuccess,
  BuildCreativeVariantSuccess,
  CreativeManifest,
  GetAdCPCapabilitiesResponse,
  ListAccountChangesRequest,
  PaymentTerms,
  SyncGovernanceRequest,
} from '../../../types/tools.generated';
import type { RequireCacheScopeWhenProducts, ServerPayload } from '../../../types/server-payload';
import { rollupOptimizationMetricsFromProducts } from '../../../utils/capability-rollups';
import { adcpError, sanitizeStructuredAdcpError, type AdcpErrorResponse } from '../../errors';
import { resolveCredentialPolicyForTool, scanArgsForCredentials, type CredentialPolicy } from '../../credential-policy';
import { validatePlatform, PlatformConfigError } from './validate-platform';
import { validateSpecialismRequiredTools, formatSpecialismIssue } from '../validate-specialisms';
import type { AdcpLogger } from '../../create-adcp-server';
import { noteStoredTaskResult, projectTaskResultForRelease } from './task-result-release';
import {
  _armTaskHandoffPreflight,
  buildExternalHandoffContext,
  buildRequestContext,
  buildHandoffContext,
} from './to-context';
import {
  type CtxMetadataStore,
  type ResourceKind,
  createCtxMetadataStore,
  pgCtxMetadataStore,
  getCtxMetadataMigration,
  stripCtxMetadata,
  stripImplementationConfig,
} from '../../ctx-metadata';
import { createIdempotencyStore, type IdempotencyStore } from '../../idempotency';
import { pgBackend, getIdempotencyMigration } from '../../idempotency/backends/pg';
import type {
  MediaBuyStore,
  CreateMediaBuyInputForStore,
  CreateMediaBuyResultForStore,
  UpdateMediaBuyInputForStore,
  GetMediaBuysResultForStore,
} from '../../media-buy-store';
import { createPostgresTaskRegistry, getDecisioningTaskRegistryBootstrap } from './postgres-task-registry';
import {
  _taskPushBindingSupport,
  type PostgresTaskSettlementCoordinator,
  type TaskPushBindingSupport,
} from './postgres-task-settlement';
import type { PgQueryable } from '../../postgres-task-store';
import {
  isTaskHandoff,
  isTaskHandoffRejection,
  _extractHandoffEntry,
  type ExternalTaskHandoffContext,
  type TaskHandoff,
} from '../async-outcome';
import { _extractResponseSummaryEntry } from '../response-summary';
import { productsResponse, type McpToolResponse } from '../../responses';
import { TOOL_ENTITY_FIELDS } from './entity-hydration.generated';
import { z } from 'zod';
import {
  _sanitizeStoredTaskResultForWire,
  createInMemoryTaskRegistry,
  sanitizeTaskProgressForStorage,
  sanitizeTaskResultForWire,
  taskRecordMatchesScope,
  type ScopedTaskRef,
  type TaskRegistry,
  type TaskRecord,
  type TaskRegistryScope,
  type TaskStatus,
} from './task-registry';
import { protocolForTool, SPEC_WEBHOOK_TASK_TYPES } from './protocol-for-tool';

/**
 * Default logger when adopters don't supply `opts.logger`. `debug` /
 * `info` are no-op; `warn` / `error` route to console so framework
 * warnings (merge-seam collisions, SSRF rejections, observability hook
 * misuse) surface during development. Adopters wiring `pino`/`bunyan`
 * supply all four levels via `opts.logger`.
 */
const DEFAULT_FRAMEWORK_LOGGER: AdcpLogger = {
  debug: () => {},
  info: () => {},
  // eslint-disable-next-line no-console
  warn: console.warn.bind(console),
  // eslint-disable-next-line no-console
  error: console.error.bind(console),
};

function withImmutableServedAdcpVersion<T extends object>(context: T, servedAdcpVersion?: string): T {
  if (servedAdcpVersion !== undefined) {
    Object.defineProperty(context, 'servedAdcpVersion', {
      value: servedAdcpVersion,
      enumerable: true,
      configurable: false,
      writable: false,
    });
  }
  return context;
}
import { createInMemoryStatusChangeBus, type StatusChangeBus, type PublishStatusChangeOpts } from '../status-changes';
import {
  _handleComplyControllerWithResolvedAuthority,
  createComplyController,
  type ComplyControllerConfig,
} from '../../../testing/comply-controller';
import type { TestControllerBridge } from '../../test-controller-bridge';
import { TestControllerError } from '../../test-controller';
import { mergeSeedProduct } from '../../../testing/seed-merge';
import {
  getSdkServer,
  setToolVisibilityResolver,
  wrapRegisteredToolHandler,
  wrapSdkRequestHandler,
} from '../../adcp-server';
import {
  finishDeclaredInputRejection,
  serveDeclaredToolAtRelease,
  parseDeclaredToolInput,
  validateToolInputAtAdcpLayer,
} from '../../declared-input-schema';
import { isSandboxOrMockAccount } from '../../account-mode';
import { recordResolvedAccountMode, hasObservedLiveMode } from './observed-modes';
import type { Product } from '../../../types/tools.generated';
import { normalizeErrors } from '../../normalize-errors';
import { redactCredentialPatterns } from '../../redact';
import {
  CreativeFormatProjectionError,
  projectCreativeForDelivery,
  projectMediaBuyCreativesForDelivery,
  stripLegacyCreativeIdentity,
} from '../../../v2/projection/creative-delivery';
import {
  projectV1ProductToV2,
  type LegacyFormatConversionContext,
  type LegacyFormatConverter,
  type LegacyFormatResolutionContext,
  type LegacyFormatResolver,
} from '../../../v2/projection/v1-to-v2';
import {
  legacyFormatConverterFromCatalogSnapshots,
  type ProjectionCatalogSnapshot,
} from '../../../v2/projection/catalog-snapshot';
import type {
  CanonicalSyncCreativeAsset,
  CanonicalCreateMediaBuyRequest,
  CanonicalGetProductsRequest,
  CanonicalListCreativesRequest,
  CanonicalUpdateMediaBuyRequest,
} from '../../../v2/projection/creative-delivery';
import { projectionDiagnosticToError, toCanonicalOnlyResponse } from '../../../v2/projection/augment-response';
import {
  CanonicalFormatLegacyResolutionError,
  projectV2ProductToV1,
  resolveCanonicalFormatLegacyRefs,
} from '../../../v2/projection/v2-to-v1';
import type { CanonicalFormatLegacyResolver } from '../../../v2/projection/v2-to-v1';
import {
  isProjectionProductInput,
  type ProjectionDiagnostic,
  type V1FormatId,
  type V1Product,
  type V2Product,
} from '../../../v2/projection/types';
import { legacyFormatRefsForDeclaration } from '../../../v2/projection/legacy-metadata';
import { canonicalParamDefault } from '../../../v2/projection/canonical-properties';
import { canonicalizeAgentUrl } from '../../../discovery/resolve-agent-properties';
import { ADCP_VERSION, LIBRARY_VERSION } from '../../../version';
import { acceptsReportDefinition12, reportingOfferingRequiresAdcp33Error } from '../../reporting-definition-release';

function supportsCanonicalCreativeCapability(version: unknown): boolean {
  if (typeof version !== 'string') return false;
  const match = /^v?(\d+)\.(\d+)(?:\.|-|$)/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 3 || (major === 3 && minor >= 1);
}

function requiresCanonicalCreativeWire(version: unknown): boolean {
  if (typeof version !== 'string') return false;
  const match = /^v?(\d+)\.(\d+)(?:\.|-|$)/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 3 || (major === 3 && minor >= 2);
}

function supportsTransitionalDualCreativeWire(version: unknown): boolean {
  if (typeof version !== 'string') return false;
  const match = /^v?(\d+)\.(\d+)(?:\.|-|$)/.exec(version.trim());
  if (!match) return false;
  return Number(match[1]) === 3 && Number(match[2]) === 1;
}

function shouldEmitTransitionalDualCreativeWire(version: unknown, request: unknown): boolean {
  if (!supportsTransitionalDualCreativeWire(version)) return false;
  if (request === null || typeof request !== 'object') return true;
  const fields = Object.getOwnPropertyDescriptor(request, 'fields');
  if (!fields || !('value' in fields) || !Array.isArray(fields.value)) return true;
  return Object.values(Object.getOwnPropertyDescriptors(fields.value)).some(
    descriptor => descriptor.enumerable && 'value' in descriptor && descriptor.value === 'format_ids'
  );
}

type CreativeWireEvidence = 'canonical' | 'legacy' | 'mixed' | 'unknown';

/**
 * AdCP 3.1 is a dual-format transition release. Infer the caller's format
 * dialect from data-only request fields without invoking getters or custom
 * serialization hooks. Ambiguous 3.1 reads use the modern framework's
 * canonical default; legacy buyers can select the compatibility projection
 * with an actual legacy field such as `fields: ['format_ids']`.
 */
function creativeWireEvidenceForRequest(request: unknown): CreativeWireEvidence {
  let canonical = false;
  let legacy = false;
  const seen = new WeakSet<object>();

  // Raw-wire migration tooling uses a namespaced extension because read
  // requests such as get_products and list_creatives can otherwise be
  // structurally ambiguous. Read it through data descriptors only so the
  // negotiation path retains the same no-application-code guarantee as the
  // recursive scanner below.
  if (request !== null && typeof request === 'object') {
    const ext = Object.getOwnPropertyDescriptor(request, 'ext');
    if (ext && 'value' in ext && ext.value !== null && typeof ext.value === 'object') {
      const adcp = Object.getOwnPropertyDescriptor(ext.value, 'adcp');
      if (adcp && 'value' in adcp && adcp.value !== null && typeof adcp.value === 'object') {
        const wire = Object.getOwnPropertyDescriptor(adcp.value, 'creative_wire');
        if (wire && 'value' in wire) {
          if (wire.value === 'canonical') canonical = true;
          if (wire.value === 'legacy') legacy = true;
        }
      }
    }
  }

  const visit = (value: unknown): void => {
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    const arrayValue = Array.isArray(value);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (!descriptor.enumerable || !('value' in descriptor)) continue;
      const child = descriptor.value;
      // Conversation/context payloads can legitimately quote a previous
      // response in the opposite dialect. They are not negotiation signals
      // for the current tool call. The same applies to arbitrary extensions.
      if (key === 'context' || key === 'ext') continue;
      if (/(^|_)(?:format_ids?|v1_format_ref)($|_)/.test(key)) legacy = true;
      if (
        key === 'format_kind' ||
        key === 'format_options' ||
        key === 'format_option_ref' ||
        key === 'format_option_refs'
      ) {
        canonical = true;
      }
      // Inspect array entries through their own data descriptors. Never use
      // iteration here: an Array subclass or ordinary array can install a
      // user-controlled Symbol.iterator, and dialect detection must not run
      // application code.
      if (arrayValue && typeof child === 'string') {
        if (child === 'format_id' || child === 'format_ids') legacy = true;
        if (child === 'format_kind' || child === 'format_options' || child === 'format_option_ref') canonical = true;
      }
      visit(child);
    }
  };

  visit(request);
  if (canonical && legacy) return 'mixed';
  if (canonical) return 'canonical';
  if (legacy) return 'legacy';
  return 'unknown';
}

function creativeWireModeForRequest(
  ctx: HandlerContext<Account>,
  fallback: 'canonical' | 'legacy',
  request?: unknown
): 'canonical' | 'legacy' {
  if (ctx.servedAdcpVersion === undefined) return fallback;
  if (!supportsCanonicalCreativeCapability(ctx.servedAdcpVersion)) return 'legacy';
  if (requiresCanonicalCreativeWire(ctx.servedAdcpVersion)) return 'canonical';

  const evidence = creativeWireEvidenceForRequest(request);
  // Transitional 3.1 product/package envelopes may deliberately carry both
  // dialects. Prefer canonical output in that case; the semantic request
  // projector still rejects an individual creative that claims conflicting
  // format_id + format_kind identities.
  if (evidence === 'canonical' || evidence === 'mixed') return 'canonical';
  if (evidence === 'legacy') return 'legacy';
  return fallback;
}

function parseAdcpRelease(version: unknown): readonly [number, number, number] | undefined {
  if (typeof version !== 'string') return undefined;
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-|$)/.exec(version.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

function compareAdcpReleases(
  left: readonly [number, number, number],
  right: readonly [number, number, number]
): number {
  for (let index = 0; index < left.length; index++) {
    const delta = left[index]! - right[index]!;
    if (delta !== 0) return delta;
  }
  return 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false;
  if (Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

// `comply_test_controller` echoes `context` and `ext` on its rejections. Both
// are open objects on the request schema, so a hostile caller could stuff
// arbitrarily large payloads. Self-reflection only (no cross-tenant
// amplifier), but the echo is capped at 8 KiB serialized to bound the
// response body: anything larger is dropped, mirroring a missing field rather
// than echoing garbage.
const COMPLY_ECHO_BYTE_CAP = 8 * 1024;
function cappedComplyEcho(value: unknown): Record<string, unknown> | undefined {
  if (value == null || typeof value !== 'object') return undefined;
  try {
    if (JSON.stringify(value).length > COMPLY_ECHO_BYTE_CAP) return undefined;
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function deepMergePlainObjects(target: unknown, source: unknown): unknown {
  if (source === undefined) return target;
  if (source === null) return null;
  if (!isPlainObject(source)) return source;
  if (!isPlainObject(target)) return { ...source };
  const out: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (value === null) {
      delete out[key];
      continue;
    }
    out[key] = deepMergePlainObjects(out[key], value);
  }
  return out;
}

function mergeCapabilityOverride<T extends object>(adopter: T | null | undefined, framework: Partial<T>): T {
  return deepMergePlainObjects(adopter ?? {}, framework) as T;
}

type BuyingMode = NonNullable<NonNullable<GetAdCPCapabilitiesResponse['media_buy']>['buying_modes']>[number];

/** The product-discovery handlers a platform registers, as far as `media_buy.buying_modes` is concerned. */
interface BuyingModeHandlers {
  /** `getProducts`: one handler serves every `buying_mode`, so registering it does not say which. */
  getProducts: boolean;
  /** `listProducts`: the catalogue read. */
  listProducts: boolean;
  /** A proposal path: a proposal manager, `requestProposals` or `refineProposals`. */
  proposals: boolean;
}

/**
 * The `buying_modes` the platform's handlers imply when the seller declares none. `brief` and `refine`
 * keep their long-standing derivation (`brief` always, `refine` with proposal support). A registered
 * catalogue handler adds `wholesale`, and replaces `brief` when the platform has no brief path at all.
 */
function deriveBuyingModes(
  briefPath: boolean,
  catalogue: boolean,
  supportsProposals: boolean | undefined
): BuyingMode[] {
  return [
    ...(briefPath || supportsProposals === true || !catalogue ? (['brief'] as const) : []),
    ...(supportsProposals === true ? (['refine'] as const) : []),
    ...(catalogue ? (['wholesale'] as const) : []),
  ];
}

/**
 * Check a seller-declared `capabilities.buyingModes` against the handlers the platform registers, and
 * return it without duplicates. A mode the platform has no handler to serve would make the capabilities
 * response untrue, so it is refused at construction.
 */
function validateDeclaredBuyingModes(declared: unknown, handlers: BuyingModeHandlers): BuyingMode[] {
  const field = 'capabilities.buyingModes';
  const known: readonly string[] = GetProductsRequest_BuyingModeValues;
  if (!Array.isArray(declared) || declared.length === 0) {
    throw new PlatformConfigError(
      `${field} must list at least one of ${known.map(m => `'${m}'`).join(', ')}; omit it to derive the modes from the registered handlers`,
      { configField: field }
    );
  }
  const modes = [...new Set<unknown>(declared)];
  const unknown = modes.filter(mode => typeof mode !== 'string' || !known.includes(mode));
  if (unknown.length > 0) {
    throw new PlatformConfigError(
      `${field} contains ${unknown.map(mode => JSON.stringify(mode)).join(', ')}, which ${unknown.length === 1 ? 'is' : 'are'} not a buying mode; ` +
        `use ${known.map(m => `'${m}'`).join(', ')}`,
      { configField: field }
    );
  }
  const declaredModes = modes as BuyingMode[];
  const unserved = declaredModes.flatMap(mode => {
    if (mode === 'wholesale') {
      return handlers.getProducts || handlers.listProducts
        ? []
        : [`'wholesale' needs sales.getProducts (answering buying_mode 'wholesale') or mediaBuyLifecycle.listProducts`];
    }
    return handlers.getProducts || handlers.proposals
      ? []
      : [
          `'${mode}' needs sales.getProducts or a proposal path ` +
            '(proposalManager, mediaBuyLifecycle.requestProposals or mediaBuyLifecycle.refineProposals)',
        ];
  });
  if (unserved.length > 0) {
    throw new PlatformConfigError(
      `${field} declares ${declaredModes.map(m => `'${m}'`).join(', ')}, but the platform registers no handler for: ` +
        `${unserved.join('; ')}. Register the handler or remove the mode.`,
      { configField: field }
    );
  }
  return declaredModes;
}

/**
 * Apply `normalizeErrors` to a sync_creatives row's optional `errors`
 * field. Adopters often return errors as bare strings, native Error
 * instances, or vendor-specific shapes; the wire schema requires
 * `Error[]` with `{ code, message, ... }`. Normalizing at the
 * projection seam means every adopter's syncCreatives method gets
 * coerced to wire shape — the row passes strict response validation
 * even when the adopter doesn't hand-shape every error.
 */
function normalizeRowErrors<TRow extends { errors?: unknown }>(row: TRow): TRow {
  if (row?.errors == null) return row;
  return { ...row, errors: normalizeErrors(row.errors) } as TRow;
}

function asCanonicalServerResponse<T>(response: T): T {
  return stripLegacyCreativeIdentity(response) as T;
}

function ownEnumerableDataRecord(value: object, operation: string): Record<string, unknown> | undefined {
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const entries = Object.entries(descriptors).filter(([, descriptor]) => descriptor.enumerable);
  if (entries.length === 0) return undefined;
  const record: Record<string, unknown> = {};
  for (const [key, descriptor] of entries) {
    if (!('value' in descriptor)) {
      throw new CreativeFormatProjectionError(
        operation,
        `(response:${key})`,
        'enumerable accessors cannot cross the creative format boundary safely'
      );
    }
    record[key] = descriptor.value;
  }
  return record;
}

function assertSafeSemanticPayload(value: unknown, operation: string): void {
  const active = new WeakSet<object>();
  const visited = new WeakSet<object>();

  const visit = (current: unknown, path: string): void => {
    if (current === null || typeof current !== 'object') return;
    if (Array.isArray(current) && Object.getPrototypeOf(current) !== Array.prototype) {
      throw new CreativeFormatProjectionError(
        operation,
        `(payload:${path})`,
        'array subclasses cannot cross the creative format boundary safely'
      );
    }
    for (let owner: object | null = current; owner !== null; owner = Object.getPrototypeOf(owner)) {
      const toJSON = Object.getOwnPropertyDescriptor(owner, 'toJSON');
      if (!toJSON) continue;
      if (!('value' in toJSON) || typeof toJSON.value === 'function') {
        throw new CreativeFormatProjectionError(
          operation,
          `(payload:${path}.toJSON)`,
          'custom or accessor toJSON hooks cannot cross the creative format boundary safely'
        );
      }
    }
    if (active.has(current)) {
      throw new CreativeFormatProjectionError(
        operation,
        `(payload:${path})`,
        'cyclic values cannot cross the creative format boundary'
      );
    }
    if (visited.has(current)) return;
    active.add(current);
    try {
      const descriptors = Object.getOwnPropertyDescriptors(current);
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (!('value' in descriptor)) {
          throw new CreativeFormatProjectionError(
            operation,
            `(payload:${path}.${key})`,
            'accessors cannot cross the creative format boundary safely'
          );
        }
        if (!descriptor.enumerable) continue;
        visit(descriptor.value, `${path}.${key}`);
      }
    } finally {
      active.delete(current);
    }
    visited.add(current);
  };

  visit(value, '$');
}

function projectResponseCreativeIdentities(
  value: unknown,
  operation: string,
  legacyFormatConverter: LegacyFormatConverter | undefined,
  canonicalFormatLegacyResolver: CanonicalFormatLegacyResolver | undefined,
  wireMode: 'canonical' | 'legacy',
  selectorContainer: Record<string, unknown> = {}
): unknown {
  if (Array.isArray(value)) {
    return value.map(item =>
      projectResponseCreativeIdentities(
        item,
        operation,
        legacyFormatConverter,
        canonicalFormatLegacyResolver,
        wireMode,
        selectorContainer
      )
    );
  }
  if (value === null || typeof value !== 'object') return value;

  const inspectedRecord = ownEnumerableDataRecord(value, operation);
  if (inspectedRecord === undefined) return value;
  // Preserve plain-object identity so SDK-private WeakMap metadata on
  // canonical declarations survives the downgrade path. Non-plain records
  // are copied into a data-only shape so prototype behavior cannot reach the
  // wire.
  const dataRecord = isPlainObject(value) ? value : inspectedRecord;
  let projected: Record<string, unknown> = dataRecord;
  if (isProjectionProductInput(projected)) {
    if (wireMode === 'canonical') {
      const canonical = toCanonicalOnlyResponse(
        { products: [projected] },
        { legacyFormatConverter, _inferDualEmissionLegacyRefs: false }
      );
      if (canonical.diagnostics.length > 0 || canonical.response.products.length !== 1) {
        throw new CreativeFormatProjectionError(
          operation,
          `(product:${String(projected.product_id)})`,
          'legacy product formats in the platform response have no complete canonical representation'
        );
      }
      projected = canonical.response.products[0] as unknown as Record<string, unknown>;
    } else if (Array.isArray(projected.format_options)) {
      const legacy = projectV2ProductToV1(projected, { canonicalFormatLegacyResolver });
      if (legacy.diagnostics.length > 0 || (legacy.v1.format_ids.length === 0 && projected.format_options.length > 0)) {
        throw new CreativeFormatProjectionError(
          operation,
          `(product:${String(projected.product_id)})`,
          'canonical product formats in the platform response have no complete legacy representation'
        );
      }
      projected = legacy.v1 as unknown as Record<string, unknown>;
    }
  } else if (
    (typeof projected.package_id === 'string' || typeof projected.product_id === 'string') &&
    (Array.isArray(projected.format_ids) ||
      Array.isArray(projected.format_option_refs) ||
      typeof projected.format_kind === 'string')
  ) {
    projected = (
      projectMediaBuyCreativesForDelivery(
        { packages: [projected] },
        wireMode,
        'create_media_buy',
        legacyFormatConverter,
        canonicalFormatLegacyResolver
      ) as { packages: Record<string, unknown>[] }
    ).packages[0]!;
  }

  if (
    typeof projected.creative_id === 'string' &&
    (projected.format_id !== undefined || typeof projected.format_kind === 'string')
  ) {
    projected = projectCreativeForDelivery(
      projected as unknown as import('../../../types/tools.generated').CreativeAsset,
      selectorContainer,
      wireMode,
      operation,
      legacyFormatConverter,
      canonicalFormatLegacyResolver
    ) as unknown as Record<string, unknown>;
  }

  const nextSelector =
    Array.isArray(projected.format_ids) ||
    Array.isArray(projected.format_options) ||
    Array.isArray(projected.format_option_refs)
      ? projected
      : selectorContainer;
  let changed = projected !== value;
  const next: Record<string, unknown> = { ...projected };
  for (const [key, child] of Object.entries(projected)) {
    const childProjected = projectResponseCreativeIdentities(
      child,
      operation,
      legacyFormatConverter,
      canonicalFormatLegacyResolver,
      wireMode,
      nextSelector
    );
    if (childProjected !== child) {
      next[key] = childProjected;
      changed = true;
    }
  }
  return changed ? next : projected;
}

function asCanonicalSemanticServerResponse<T>(
  response: T,
  operation: string,
  legacyFormatConverter: LegacyFormatConverter | undefined,
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver
): T {
  try {
    assertSafeSemanticPayload(response, operation);
    return asCanonicalServerResponse(
      projectResponseCreativeIdentities(
        response,
        operation,
        legacyFormatConverter,
        canonicalFormatLegacyResolver,
        'canonical'
      )
    ) as T;
  } catch (error) {
    if (!(error instanceof CreativeFormatProjectionError)) throw error;
    throw new AdcpError('INVALID_REQUEST', {
      message: `${operation} platform response contains a legacy creative format that cannot be represented canonically.`,
      field: 'response',
      suggestion:
        'Return canonical format_kind values, or configure legacyCreativeFormatConverter for custom legacy formats.',
    });
  }
}

function asSemanticServerResponseForWire<T>(
  response: T,
  operation: string,
  legacyFormatConverter: LegacyFormatConverter | undefined,
  canonicalFormatLegacyResolver: CanonicalFormatLegacyResolver | undefined,
  wireMode: 'canonical' | 'legacy'
): T {
  if (wireMode === 'canonical') {
    return attachCanonicalFormatWireRefs(
      asCanonicalSemanticServerResponse(response, operation, legacyFormatConverter, canonicalFormatLegacyResolver),
      canonicalFormatLegacyResolver,
      operation
    );
  }
  try {
    assertSafeSemanticPayload(response, operation);
    return projectResponseCreativeIdentities(
      response,
      operation,
      legacyFormatConverter,
      canonicalFormatLegacyResolver,
      'legacy'
    ) as T;
  } catch (error) {
    if (!(error instanceof CreativeFormatProjectionError)) throw error;
    throw new AdcpError('INVALID_REQUEST', {
      message: `${operation} platform response contains a canonical creative format that cannot be represented on the configured legacy wire.`,
      field: 'response',
      suggestion:
        'Return an explicit legacy mapping for the canonical format, or configure this server for AdCP 3.1 or newer.',
    });
  }
}

type LegacyIdentityContext = 'agent' | 'signal' | 'list' | 'default';

function legacyIdentityContext(ownerKey?: string): LegacyIdentityContext {
  if (typeof ownerKey !== 'string') return 'default';
  if (ownerKey === 'signal_id' || ownerKey === 'signal_ids') return 'signal';
  if (/(^|_)(?:property_lists?|collection_lists?)($|_)/.test(ownerKey)) return 'list';
  if (
    !/(^|_)(?:creative|format|legacy|placement)($|_)/.test(ownerKey) &&
    /(^|_)(?:agents?|agent_details|agent_info)($|_)/.test(ownerKey)
  ) {
    return 'agent';
  }
  return 'default';
}

function allowsNonCreativeAgentUrl(owner: Record<string, unknown>, context: LegacyIdentityContext): boolean {
  return (
    context === 'agent' ||
    (context === 'list' && typeof owner.list_id === 'string') ||
    (context === 'signal' && owner.source === 'agent')
  );
}

interface LegacyIdentityScanSeen {
  agent: WeakSet<object>;
  signal: WeakSet<object>;
  list: WeakSet<object>;
  default: WeakSet<object>;
}

function findLegacyCreativeIdentity(
  value: unknown,
  seen: LegacyIdentityScanSeen = {
    agent: new WeakSet<object>(),
    signal: new WeakSet<object>(),
    list: new WeakSet<object>(),
    default: new WeakSet<object>(),
  },
  ownerKey?: string
): string | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const owner = value as Record<string, unknown>;
  const context = legacyIdentityContext(ownerKey);
  const policySeen = seen[context];
  if (policySeen.has(value)) return undefined;
  policySeen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = findLegacyCreativeIdentity(item, seen, ownerKey);
      if (nested) return nested;
    }
    return undefined;
  }
  for (const [key, child] of Object.entries(owner)) {
    if (/(^|_)(?:format_ids?|v1_format_ref)($|_)/.test(key)) return key;
    if (
      key === 'agent_url' &&
      (typeof owner.id === 'string' || typeof owner.list_id === 'string') &&
      !allowsNonCreativeAgentUrl(owner, context)
    ) {
      return key;
    }
    const nested = findLegacyCreativeIdentity(child, seen, key);
    if (nested) return nested;
  }
  return undefined;
}

function asCanonicalSemanticServerRequest<T>(
  request: T,
  operation: string,
  legacyFormatConverter: LegacyFormatConverter | undefined
): T {
  try {
    assertSafeSemanticPayload(request, operation);
    const projected = projectResponseCreativeIdentities(
      request,
      operation,
      legacyFormatConverter,
      undefined,
      'canonical'
    ) as T;
    const forbidden = findLegacyCreativeIdentity(projected);
    if (forbidden) {
      throw new CreativeFormatProjectionError(
        operation,
        '(request extension)',
        `legacy creative identity ${forbidden} has no recognized canonical container`
      );
    }
    return projected;
  } catch (error) {
    if (!(error instanceof CreativeFormatProjectionError)) throw error;
    throw new AdcpError('INVALID_REQUEST', {
      message: `${operation} request contains a legacy creative format that cannot be represented canonically.`,
      field: 'request',
      suggestion:
        'Send canonical format_kind values, or configure legacyCreativeFormatConverter for custom legacy formats.',
    });
  }
}

/**
 * Bridge the runtime-schema input type to the public domain request type.
 *
 * Requests reach this adapter only after validation against the signed AdCP
 * JSON Schema. JSON-Schema-to-Zod represents `minItems: 1` as a validated
 * array, while json-schema-to-typescript represents the same field as a
 * non-empty tuple. The values are equivalent after validation, but TypeScript
 * cannot prove that structural relationship. Keep the assertion at this
 * single validation boundary instead of weakening the public request types.
 */
function asValidatedDomainRequest<T>(request: unknown): T {
  return request as T;
}

function asCanonicalGetProductsRequest(request: Record<string, unknown>): CanonicalGetProductsRequest {
  if (!Array.isArray(request['fields'])) return request as CanonicalGetProductsRequest;
  const fields = [
    ...new Set(
      request['fields'].flatMap(field =>
        field === 'format_ids' ? ['format_options'] : typeof field === 'string' ? [field] : []
      )
    ),
  ] as CanonicalGetProductsRequest['fields'];
  return { ...request, fields } as CanonicalGetProductsRequest;
}

function asCanonicalListCreativesRequest(
  request: Record<string, unknown>,
  legacyFormatConverter: LegacyFormatConverter | undefined,
  responseWireMode: 'canonical' | 'legacy'
): CanonicalListCreativesRequest {
  const filters =
    request['filters'] !== null && typeof request['filters'] === 'object' && !Array.isArray(request['filters'])
      ? (request['filters'] as Record<string, unknown>)
      : undefined;
  const legacyFormatIds = filters?.['format_ids'];
  if (Array.isArray(legacyFormatIds) && legacyFormatIds.length > 0 && responseWireMode !== 'legacy') {
    throw new AdcpError('INVALID_REQUEST', {
      message: 'list_creatives legacy format_ids filters are unavailable on the canonical platform surface.',
      field: 'filters.format_ids',
      suggestion: 'Filter by canonical creative fields, or use an explicit legacy wire handler during migration.',
    });
  }
  const { format_ids: _dropLegacyFormatIds, ...canonicalFilters } = filters ?? {};
  void _dropLegacyFormatIds;
  const withoutLegacyFilter = filters === undefined ? request : { ...request, filters: canonicalFilters };
  const projected = asCanonicalSemanticServerRequest(
    withoutLegacyFilter,
    'list_creatives',
    legacyFormatConverter
  ) as Record<string, unknown>;
  const withLegacyFilter =
    responseWireMode === 'legacy' && Array.isArray(legacyFormatIds) && legacyFormatIds.length > 0
      ? {
          ...projected,
          filters: {
            ...((projected['filters'] as Record<string, unknown> | undefined) ?? {}),
            format_ids: legacyFormatIds,
          },
        }
      : projected;
  if (!Array.isArray(withLegacyFilter['fields'])) return withLegacyFilter as CanonicalListCreativesRequest;
  const fields = [
    ...new Set(
      withLegacyFilter['fields'].flatMap(field =>
        field === 'format_id' ? ['format_kind'] : typeof field === 'string' ? [field] : []
      )
    ),
  ] as CanonicalListCreativesRequest['fields'];
  return { ...withLegacyFilter, fields } as CanonicalListCreativesRequest;
}

function assertSafeGetProductsResponse(response: unknown): void {
  try {
    assertSafeSemanticPayload(response, 'get_products');
  } catch (error) {
    if (!(error instanceof CreativeFormatProjectionError)) throw error;
    throw new AdcpError('INVALID_REQUEST', {
      message: 'get_products platform response cannot be represented safely at the canonical boundary.',
      field: 'response',
      suggestion: 'Return an acyclic data-only product response without enumerable accessors.',
    });
  }
}

function asCanonicalProductResponse<T extends { products?: unknown[] }>(
  response: T,
  legacyFormatConverter: LegacyFormatConverter | undefined
): T {
  assertSafeGetProductsResponse(response);
  response = normalizeDualProductFormatDeclarations(response, legacyFormatConverter);
  const projected = toCanonicalOnlyResponse(response as T & { products?: V1Product[] }, {
    legacyFormatConverter,
    _inferDualEmissionLegacyRefs: false,
  });
  const blockingDiagnostics = projected.diagnostics.filter(
    diagnostic => diagnostic.code !== 'LEGACY_FORMAT_ID_DROPPED_UNMAPPED'
  );
  if (blockingDiagnostics.length > 0) {
    const first = blockingDiagnostics[0]!;
    throw new AdcpError('INVALID_REQUEST', {
      message: 'get_products returned a legacy format that cannot be represented canonically.',
      field: first.field,
      suggestion: 'Declare canonical format_options or configure legacyCreativeFormatConverter for the legacy format.',
    });
  }
  let canonicalResponse = asCanonicalServerResponse(projected.response) as T;
  const projectedErrors = (projected.response as { errors?: unknown }).errors;
  if (Array.isArray(projectedErrors)) {
    const divergenceErrors = projectedErrors.filter(error => error?.code === 'FORMAT_DECLARATION_DIVERGENT');
    if (divergenceErrors.length > 0) {
      // The advisory contract includes legacy refs as evidence, outside creative routing.
      const canonicalErrors = (canonicalResponse as { errors?: unknown }).errors;
      canonicalResponse = {
        ...canonicalResponse,
        errors: Array.isArray(canonicalErrors)
          ? canonicalErrors.map(error => {
              if (error?.code !== 'FORMAT_DECLARATION_DIVERGENT') return error;
              const original = divergenceErrors.find(entry => entry.field === error.field);
              return cloneWireData(original ?? error);
            })
          : divergenceErrors.map(cloneWireData),
      };
    }
  }
  const resolvedDropDiagnostics = projected.diagnostics.filter(
    (diagnostic): diagnostic is LegacyDropDiagnostic => diagnostic.code === 'LEGACY_FORMAT_ID_DROPPED_UNMAPPED'
  );
  if (resolvedDropDiagnostics.length > 0 && canonicalResponse !== null && typeof canonicalResponse === 'object') {
    resolvedLegacyDropDiagnosticsByResponse.set(canonicalResponse, resolvedDropDiagnostics);
  }
  preserveAuthoredFormatIds(response, canonicalResponse);
  return canonicalResponse;
}

function legacyFormatResolutionKey(context: LegacyFormatConversionContext): string {
  const formatId = context.formatId;
  return JSON.stringify([
    context.productId,
    context.field,
    formatId.agent_url,
    formatId.id,
    formatId.width ?? null,
    formatId.height ?? null,
    formatId.duration_ms ?? null,
  ]);
}

function preparePerProductProjectionCatalogs<T extends { products?: unknown[] }>(
  response: T,
  fallback: LegacyFormatConverter | undefined
): { response: T; converter: LegacyFormatConverter | undefined } {
  assertSafeGetProductsResponse(response);
  if (!Array.isArray(response.products)) return { response, converter: fallback };
  assertNoReservedLegacyRouteMetadata(response.products, 'products');

  const converters = new Map<string, LegacyFormatConverter>();
  const productIdCounts = new Map<string, number>();
  for (const product of response.products) {
    if (!product || typeof product !== 'object' || Array.isArray(product)) continue;
    const productId = (product as Record<string, unknown>).product_id;
    if (typeof productId === 'string') productIdCounts.set(productId, (productIdCounts.get(productId) ?? 0) + 1);
  }
  let strippedCatalogMetadata = false;
  const products = response.products.map(product => {
    if (!product || typeof product !== 'object' || Array.isArray(product)) return product;
    const record = product as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(record, 'projectionCatalogs')) return product;
    strippedCatalogMetadata = true;
    const { projectionCatalogs, ...wireProduct } = record;
    if (!Array.isArray(projectionCatalogs)) {
      throw new AdcpError('INVALID_REQUEST', {
        message: 'get_products projectionCatalogs must be an array of immutable catalog snapshots.',
        field: `products[${String(record.product_id ?? '?')}].projectionCatalogs`,
      });
    }
    if (typeof record.product_id === 'string' && (productIdCounts.get(record.product_id) ?? 0) > 1) {
      throw new AdcpError('INVALID_REQUEST', {
        message: 'get_products projection catalogs require unique product identifiers.',
        field: `products[${record.product_id}].projectionCatalogs`,
      });
    }
    if (projectionCatalogs.length > 0 && typeof record.product_id === 'string') {
      if (converters.has(record.product_id)) {
        throw new AdcpError('INVALID_REQUEST', {
          message: 'get_products cannot attach different projection catalogs to duplicate product identifiers.',
          field: `products[${record.product_id}].projectionCatalogs`,
        });
      }
      const converter = legacyFormatConverterFromCatalogSnapshots(
        projectionCatalogs as readonly ProjectionCatalogSnapshot[]
      );
      if (converter) {
        converters.set(record.product_id, converter);
        const placements = wireProduct.placements;
        if (Array.isArray(placements)) {
          for (let placementIndex = 0; placementIndex < placements.length; placementIndex++) {
            const placement = placements[placementIndex];
            if (!placement || typeof placement !== 'object' || Array.isArray(placement)) continue;
            const placementRecord = placement as Record<string, unknown>;
            const placementId =
              typeof placementRecord.placement_id === 'string' ? placementRecord.placement_id : String(placementIndex);
            const projectionProductId = `${record.product_id}:placement:${placementId}`;
            if (converters.has(projectionProductId)) {
              throw new AdcpError('INVALID_REQUEST', {
                message: 'get_products projection catalog scopes resolve to a duplicate product identifier.',
                field: `products[${record.product_id}].placements[${placementIndex}]`,
              });
            }
            converters.set(projectionProductId, converter);
          }
        }
      }
    }
    return wireProduct;
  });

  const converter: LegacyFormatConverter | undefined =
    converters.size === 0
      ? fallback
      : context => {
          const productConverter = converters.get(context.productId);
          const resolved = productConverter?.(context);
          return resolved === undefined ? fallback?.(context) : resolved;
        };
  return {
    response: (strippedCatalogMetadata ? { ...response, products } : response) as T,
    converter,
  };
}

const DEFAULT_LEGACY_FORMAT_RESOLVER_TIMEOUT_MS = 10_000;
const DEFAULT_LEGACY_FORMAT_RESOLVER_CONCURRENCY = 8;
const MAX_LEGACY_FORMAT_RESOLVER_TIMEOUT_MS = 2_147_483_647;
const MAX_LEGACY_FORMAT_RESOLVER_CONCURRENCY = 64;

function legacyFormatResolverLimit(
  value: number | undefined,
  fallback: number,
  field: string,
  maximum?: number
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0 || (maximum !== undefined && value > maximum)) {
    const range = maximum === undefined ? 'a positive safe integer' : `an integer between 1 and ${maximum}`;
    throw new PlatformConfigError(`${field} must be ${range}.`);
  }
  return value;
}

function legacyFormatResolverAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('legacyCreativeFormatResolver was aborted before projection completed.');
}

function createLegacyFormatResolverSignal(
  requestSignal: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const abortFromRequest = () => controller.abort(requestSignal?.reason);
  if (requestSignal?.aborted) abortFromRequest();
  else requestSignal?.addEventListener('abort', abortFromRequest, { once: true });
  const timeout = controller.signal.aborted
    ? undefined
    : setTimeout(
        () => controller.abort(new Error(`legacyCreativeFormatResolver exceeded its ${timeoutMs}ms deadline.`)),
        timeoutMs
      );
  return {
    signal: controller.signal,
    dispose() {
      if (timeout !== undefined) clearTimeout(timeout);
      requestSignal?.removeEventListener('abort', abortFromRequest);
    },
  };
}

async function invokeLegacyFormatResolver(
  resolver: LegacyFormatResolver,
  context: Omit<LegacyFormatResolutionContext, 'signal'>,
  signal: AbortSignal
): Promise<Awaited<ReturnType<LegacyFormatResolver>>> {
  if (signal.aborted) throw legacyFormatResolverAbortError(signal);
  let abortListener: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    abortListener = () => reject(legacyFormatResolverAbortError(signal));
    signal.addEventListener('abort', abortListener, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => resolver({ ...context, signal })), aborted]);
  } finally {
    if (abortListener) signal.removeEventListener('abort', abortListener);
  }
}

async function resolveLegacyProductFormats<T extends { products?: unknown[] }>(
  response: T,
  converter: LegacyFormatConverter | undefined,
  resolver: LegacyFormatResolver | undefined,
  requestContext: {
    servedAdcpVersion?: string;
    accountId?: string;
    signal?: AbortSignal;
    timeoutMs: number;
    concurrency: number;
  }
): Promise<LegacyFormatConverter | undefined> {
  if (!resolver) return converter;
  assertSafeGetProductsResponse(response);
  if (!Array.isArray(response.products)) return converter;

  const resolutions = new Map<
    string,
    Awaited<ReturnType<LegacyFormatResolver>> | { readonly resolutionError: unknown }
  >();
  const pending: Array<(signal: AbortSignal) => Promise<void>> = [];
  const scanScope = (projectionProduct: V1Product, resolverProductId: string, resolverFieldPrefix: string): void => {
    if (Array.isArray((projectionProduct as unknown as V2Product).format_options)) return;
    for (let index = 0; index < projectionProduct.format_ids.length; index++) {
      const formatId = projectionProduct.format_ids[index];
      if (!formatId || typeof formatId !== 'object' || Array.isArray(formatId)) continue;
      const projectionField = `products[${projectionProduct.product_id}].format_ids[${index}]`;
      const resolverField = `${resolverFieldPrefix}.format_ids[${index}]`;
      const projectionContext: LegacyFormatConversionContext = {
        formatId: formatId as V1FormatId,
        productId: projectionProduct.product_id,
        field: projectionField,
      };
      const contextAwareConverter: LegacyFormatConverter | undefined = converter
        ? context => converter({ ...context, field: projectionField })
        : undefined;
      const alreadyProjected = projectV1ProductToV2(
        { ...projectionProduct, format_ids: [formatId] },
        { legacyFormatConverter: contextAwareConverter }
      );
      if (alreadyProjected.diagnostics.length === 0) continue;

      let resolverEligible = false;
      projectV1ProductToV2(
        { ...projectionProduct, format_ids: [formatId] },
        {
          legacyFormatConverter: () => {
            resolverEligible = true;
            return {
              format_option_id: '__legacy_resolver_probe__',
              format_kind: 'custom',
              format_shape: '__legacy_resolver_probe__',
              format_schema: {
                uri: 'https://adcontextprotocol.org/schemas/legacy-resolver-probe.json',
                digest: `sha256:${'0'.repeat(64)}`,
              },
              params: {},
            };
          },
        }
      );
      if (!resolverEligible) continue;

      const key = legacyFormatResolutionKey(projectionContext);
      const frozenFormatId = Object.freeze({ ...(formatId as V1FormatId) });
      pending.push(async signal => {
        try {
          const value = await invokeLegacyFormatResolver(
            resolver,
            {
              formatId: frozenFormatId,
              productId: resolverProductId,
              field: resolverField,
              operation: 'get_products',
              ...(requestContext.servedAdcpVersion !== undefined && {
                servedAdcpVersion: requestContext.servedAdcpVersion,
              }),
              ...(requestContext.accountId !== undefined && { accountId: requestContext.accountId }),
            },
            signal
          );
          resolutions.set(key, value);
        } catch (error) {
          resolutions.set(key, { resolutionError: error });
        }
      });
    }
  };

  for (const product of response.products) {
    if (!isProjectionProductInput(product)) continue;
    if (Array.isArray(product.format_ids)) {
      scanScope(product as V1Product, product.product_id, `products[${product.product_id}]`);
    }
    const placements = (product as unknown as Record<string, unknown>).placements;
    if (!Array.isArray(placements)) continue;
    for (let placementIndex = 0; placementIndex < placements.length; placementIndex++) {
      const placement = placements[placementIndex];
      if (!placement || typeof placement !== 'object' || Array.isArray(placement)) continue;
      const placementRecord = placement as Record<string, unknown>;
      if (Array.isArray(placementRecord.format_options) || !Array.isArray(placementRecord.format_ids)) continue;
      const placementId =
        typeof placementRecord.placement_id === 'string' ? placementRecord.placement_id : String(placementIndex);
      scanScope(
        {
          product_id: `${product.product_id}:placement:${placementId}`,
          name: typeof placementRecord.name === 'string' ? placementRecord.name : placementId,
          description: `Nested placement ${placementId}`,
          format_ids: placementRecord.format_ids as V1FormatId[],
        },
        product.product_id,
        `products[${product.product_id}].placements[${placementIndex}]`
      );
    }
  }
  const resolverSignal = createLegacyFormatResolverSignal(requestContext.signal, requestContext.timeoutMs);
  try {
    let nextJob = 0;
    const workerCount = Math.min(requestContext.concurrency, pending.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextJob < pending.length) {
          const job = pending[nextJob++];
          if (job) await job(resolverSignal.signal);
        }
      })
    );
  } finally {
    resolverSignal.dispose();
  }
  if (resolutions.size === 0) return converter;

  return context => {
    const resolved = resolutions.get(legacyFormatResolutionKey(context));
    if (resolved !== undefined) {
      if (typeof resolved === 'object' && resolved !== null && 'resolutionError' in resolved) {
        throw resolved.resolutionError;
      }
      return resolved;
    }
    return converter?.(context);
  };
}

const authoredFormatIdsByOwner = new WeakMap<object, readonly V1FormatId[]>();
const STORED_LEGACY_FORMAT_ROUTES = '__adcp_private_legacy_format_routes';

function assertNoReservedLegacyRouteMetadata(value: unknown, path: string): void {
  const visited = new WeakSet<object>();
  const visit = (current: unknown, currentPath: string): void => {
    if (current === null || typeof current !== 'object' || visited.has(current)) return;
    visited.add(current);
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(current))) {
      if (!descriptor.enumerable || !('value' in descriptor)) continue;
      const childPath = Array.isArray(current) ? `${currentPath}[${key}]` : `${currentPath}.${key}`;
      if (key === STORED_LEGACY_FORMAT_ROUTES) {
        throw new AdcpError('INVALID_REQUEST', {
          message: 'get_products returned a field reserved for SDK-private route persistence.',
          field: childPath,
        });
      }
      visit(descriptor.value, childPath);
    }
  };
  visit(value, path);
}

interface StoredLegacyFormatRoutes {
  formatIds?: readonly V1FormatId[];
  placements?: readonly (StoredLegacyFormatRoutes | null)[];
}

function captureStoredLegacyFormatRoutes(value: unknown): StoredLegacyFormatRoutes | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const formatIds = authoredFormatIdsByOwner.get(record);
  const placements = Array.isArray(record.placements)
    ? record.placements.map(placement => captureStoredLegacyFormatRoutes(placement) ?? null)
    : undefined;
  if (!formatIds && !placements?.some(Boolean)) return undefined;
  return {
    ...(formatIds && { formatIds: formatIds.map(ref => cloneWireData(ref)) }),
    ...(placements?.some(Boolean) && { placements }),
  };
}

function restoreStoredLegacyFormatRoutes(value: unknown, routes: unknown): void {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    routes === null ||
    typeof routes !== 'object' ||
    Array.isArray(routes)
  ) {
    return;
  }
  const record = value as Record<string, unknown>;
  const routeRecord = routes as Record<string, unknown>;
  if (
    Array.isArray(routeRecord.formatIds) &&
    routeRecord.formatIds.length > 0 &&
    routeRecord.formatIds.every(ref => isValidStoredLegacyFormatRef(ref))
  ) {
    authoredFormatIdsByOwner.set(
      record,
      routeRecord.formatIds.map(ref => cloneWireData(ref as V1FormatId))
    );
  }
  if (Array.isArray(record.placements) && Array.isArray(routeRecord.placements)) {
    const count = Math.min(record.placements.length, routeRecord.placements.length);
    for (let index = 0; index < count; index++) {
      restoreStoredLegacyFormatRoutes(record.placements[index], routeRecord.placements[index]);
    }
  }
}

function isValidStoredLegacyFormatRef(value: unknown): value is V1FormatId {
  if (legacyFormatRefKey(value) === undefined) return false;
  const ref = value as Record<string, unknown>;
  if (ref.agent_url === '' || ref.id === '') return false;
  for (const field of ['width', 'height', 'duration_ms'] as const) {
    const fieldValue = ref[field];
    if (fieldValue !== undefined && (!Number.isInteger(fieldValue) || (fieldValue as number) <= 0)) return false;
  }
  return true;
}

/** Read exact SDK-private legacy routes restored on an auto-hydrated product or placement. */
export function getHydratedLegacyFormatIds(value: unknown): readonly V1FormatId[] | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const refs = authoredFormatIdsByOwner.get(value);
  return refs?.map(ref => cloneWireData(ref));
}

type LegacyDropDiagnostic = Extract<ProjectionDiagnostic, { code: 'LEGACY_FORMAT_ID_DROPPED_UNMAPPED' }>;
const resolvedLegacyDropDiagnosticsByResponse = new WeakMap<object, readonly LegacyDropDiagnostic[]>();

function ownArrayDataValues(value: readonly unknown[]): unknown[] {
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
  const length = lengthDescriptor && 'value' in lengthDescriptor ? lengthDescriptor.value : 0;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return [];
  const values: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (descriptor?.enumerable && 'value' in descriptor) values.push(descriptor.value);
  }
  return values;
}

function cloneWireData<T>(value: T): T {
  if (Array.isArray(value)) {
    const cloned: unknown[] = [];
    for (const entry of ownArrayDataValues(value)) cloned.push(cloneWireData(entry));
    return cloned as T;
  }
  if (value === null || typeof value !== 'object') return value;
  const cloned: Record<string, unknown> = {};
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (descriptor.enumerable && 'value' in descriptor) cloned[key] = cloneWireData(descriptor.value);
  }
  return cloned as T;
}

function preserveAuthoredFormatIds(source: unknown, target: unknown): void {
  if (source === null || target === null || typeof source !== 'object' || typeof target !== 'object') return;
  const sourceProducts = Object.getOwnPropertyDescriptor(source, 'products');
  const targetProducts = Object.getOwnPropertyDescriptor(target, 'products');
  if (
    !sourceProducts ||
    !sourceProducts.enumerable ||
    !('value' in sourceProducts) ||
    !Array.isArray(sourceProducts.value) ||
    !targetProducts ||
    !targetProducts.enumerable ||
    !('value' in targetProducts) ||
    !Array.isArray(targetProducts.value)
  ) {
    return;
  }
  const sourceValues = ownArrayDataValues(sourceProducts.value);
  const targetValues = ownArrayDataValues(targetProducts.value);
  const count = Math.min(sourceValues.length, targetValues.length);
  for (let index = 0; index < count; index++)
    preserveAuthoredFormatIdsForOwner(sourceValues[index], targetValues[index]);
}

function preserveAuthoredFormatIdsForOwner(source: unknown, target: unknown): void {
  if (source === null || target === null || typeof source !== 'object' || typeof target !== 'object') return;
  const sourceProductId = Object.getOwnPropertyDescriptor(source, 'product_id');
  const sourcePlacementId = Object.getOwnPropertyDescriptor(source, 'placement_id');
  const recognizedOwner =
    (sourceProductId?.enumerable && 'value' in sourceProductId && typeof sourceProductId.value === 'string') ||
    (sourcePlacementId?.enumerable && 'value' in sourcePlacementId && typeof sourcePlacementId.value === 'string');
  if (!recognizedOwner) return;
  const sourceFormatIds = Object.getOwnPropertyDescriptor(source, 'format_ids');
  const targetFormatOptions = Object.getOwnPropertyDescriptor(target, 'format_options');
  if (
    sourceFormatIds &&
    sourceFormatIds.enumerable &&
    'value' in sourceFormatIds &&
    Array.isArray(sourceFormatIds.value) &&
    targetFormatOptions &&
    targetFormatOptions.enumerable &&
    'value' in targetFormatOptions &&
    Array.isArray(targetFormatOptions.value)
  ) {
    authoredFormatIdsByOwner.set(
      target,
      ownArrayDataValues(sourceFormatIds.value).map(ref => cloneWireData(ref as V1FormatId))
    );
  }
  const sourcePlacements = Object.getOwnPropertyDescriptor(source, 'placements');
  const targetPlacements = Object.getOwnPropertyDescriptor(target, 'placements');
  if (
    sourcePlacements &&
    sourcePlacements.enumerable &&
    'value' in sourcePlacements &&
    Array.isArray(sourcePlacements.value) &&
    targetPlacements &&
    targetPlacements.enumerable &&
    'value' in targetPlacements &&
    Array.isArray(targetPlacements.value)
  ) {
    const sourceValues = ownArrayDataValues(sourcePlacements.value);
    const targetValues = ownArrayDataValues(targetPlacements.value);
    const count = Math.min(sourceValues.length, targetValues.length);
    for (let index = 0; index < count; index++) {
      preserveAuthoredFormatIdsForOwner(sourceValues[index], targetValues[index]);
    }
  }
}

function removeResolvedLegacyDropErrors<T>(response: T, diagnostics: readonly LegacyDropDiagnostic[]): T {
  if (response === null || typeof response !== 'object') return response;
  const resolved = diagnostics.filter(diagnostic => diagnostic.code === 'LEGACY_FORMAT_ID_DROPPED_UNMAPPED');
  if (resolved.length === 0) return response;
  const record = response as Record<string, unknown>;
  if (!Array.isArray(record.errors)) return response;
  const retained: unknown[] = [];
  for (const value of ownArrayDataValues(record.errors)) {
    let matchesResolvedDiagnostic = false;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const error = value as Record<string, unknown>;
      for (const diagnostic of resolved) {
        if (
          error.code === diagnostic.code &&
          error.field === diagnostic.field &&
          error.source === diagnostic.source &&
          error.sdk_id === diagnostic.sdk_id &&
          jsonValuesEqual(error.details, diagnostic.error.details)
        ) {
          matchesResolvedDiagnostic = true;
          break;
        }
      }
    }
    if (!matchesResolvedDiagnostic) retained.push(value);
  }
  if (retained.length > 0) return { ...record, errors: retained } as T;
  const { errors: _resolvedErrors, ...withoutErrors } = record;
  void _resolvedErrors;
  return withoutErrors as T;
}

function legacyFormatRefKey(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const ref = value as Record<string, unknown>;
  if (typeof ref.agent_url !== 'string' || typeof ref.id !== 'string') return undefined;
  const agentUrl = canonicalizeAgentUrl(ref.agent_url) ?? ref.agent_url;
  return `${agentUrl}::${ref.id}::${String(ref.width ?? '')}x${String(ref.height ?? '')}::${String(ref.duration_ms ?? '')}`;
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    const leftValues = ownArrayDataValues(left);
    const rightValues = ownArrayDataValues(right);
    if (leftValues.length !== rightValues.length) return false;
    for (let index = 0; index < leftValues.length; index++) {
      if (!jsonValuesEqual(leftValues[index], rightValues[index])) return false;
    }
    return true;
  }
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(key => Object.hasOwn(rightRecord, key) && jsonValuesEqual(leftRecord[key], rightRecord[key]))
  );
}

type LegacyRefMatch = 'match' | 'kind_mismatch' | 'params_mismatch' | 'unresolved';

function matchLegacyRefToDeclaration(
  declaration: Record<string, unknown>,
  ref: import('../../../v2/projection/types').V1FormatId,
  ownerId: string,
  legacyFormatConverter: LegacyFormatConverter | undefined
): LegacyRefMatch {
  const compare = (authoritativeOnly: boolean): LegacyRefMatch => {
    const projected = projectV1ProductToV2(
      {
        product_id: ownerId,
        name: ownerId,
        description: ownerId,
        format_ids: [ref],
      },
      { legacyFormatConverter, authoritativeOnly }
    );
    if (projected.diagnostics.length > 0 || projected.v2.format_options.length !== 1) return 'unresolved';
    const expected = projected.v2.format_options[0]!;
    if (declaration.format_kind !== expected.format_kind) return 'kind_mismatch';
    const params =
      declaration.params !== null && typeof declaration.params === 'object' && !Array.isArray(declaration.params)
        ? (declaration.params as Record<string, unknown>)
        : {};
    for (const [key, expectedValue] of Object.entries(expected.params)) {
      if (Object.hasOwn(params, key)) {
        if (!jsonValuesEqual(params[key], expectedValue)) return 'params_mismatch';
        continue;
      }
      // An omitted parameter takes the canonical's default. A display_tag
      // option has no asset_source parameter, so it cannot restate the
      // buyer_uploaded the display_html projection carries (adcp#9368).
      const fallback = canonicalParamDefault(expected.format_kind, key);
      if (!fallback || !jsonValuesEqual(fallback.value, expectedValue)) return 'params_mismatch';
    }
    return 'match';
  };
  // A catalog entry or the explicit converter decides in either direction. An
  // AAO naming guess applied to a seller's own agent URL may only confirm the
  // declaration: the seller's agent owns what its ids mean, so a guess that
  // disagrees leaves the ref unresolved rather than rejecting the response.
  const authoritative = compare(true);
  if (authoritative !== 'unresolved') return authoritative;
  return compare(false) === 'match' ? 'match' : 'unresolved';
}

function normalizeDualProductFormatDeclarations<T>(
  value: T,
  legacyFormatConverter: LegacyFormatConverter | undefined
): T {
  const diagnostics: Record<string, unknown>[] = [];
  const visit = (current: unknown, path: string, productId?: string): unknown => {
    if (Array.isArray(current)) {
      const entries = ownArrayDataValues(current);
      const mapped = entries.map((entry, index) => visit(entry, `${path}[${index}]`, productId));
      return mapped.some((entry, index) => entry !== entries[index]) ? mapped : current;
    }
    if (current === null || typeof current !== 'object') return current;
    const record = current as Record<string, unknown>;
    let normalized = record;
    const enclosingProductId = typeof record.product_id === 'string' ? record.product_id : productId;
    const formatOptions = Array.isArray(record.format_options) ? record.format_options : undefined;
    const ownerId =
      typeof record.product_id === 'string'
        ? record.product_id
        : typeof record.placement_id === 'string'
          ? record.placement_id
          : undefined;
    if (formatOptions && ownerId !== undefined) {
      const reasons = new Set<string>();
      const declarationRefs: V1FormatId[] = [];
      const declarations = ownArrayDataValues(formatOptions);
      const normalizedDeclarations = declarations.map((value, index) => {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
        const declaration = value as Record<string, unknown>;
        const refs = ownArrayDataValues(legacyFormatRefsForDeclaration(declaration)) as V1FormatId[];
        if (declaration.canonical_formats_only === true && refs.length > 0) {
          throw new AdcpError('INVALID_REQUEST', {
            message: 'get_products returned canonical_formats_only together with v1_format_ref.',
            field: `${path}.format_options[${index}]`,
            suggestion: 'Remove v1_format_ref or set canonical_formats_only to false.',
          });
        }
        const retained = refs.filter(ref => {
          const match = matchLegacyRefToDeclaration(declaration, ref, ownerId, legacyFormatConverter);
          if (match !== 'kind_mismatch' && match !== 'params_mismatch') return true;
          reasons.add(match);
          return false;
        });
        declarationRefs.push(...retained);
        if (retained.length === refs.length) return declaration;
        // Do not transfer private legacy-route metadata from a contradictory declaration.
        const { v1_format_ref: _discarded, ...canonical } = declaration;
        void _discarded;
        return {
          ...canonical,
          ...(retained.length > 0
            ? { v1_format_ref: retained }
            : declaration.format_kind === 'custom'
              ? { canonical_formats_only: true }
              : {}),
        };
      });
      if (Array.isArray(record.format_ids)) {
        const formatIds = ownArrayDataValues(record.format_ids) as V1FormatId[];
        const formatIdKeys = new Set(formatIds.map(legacyFormatRefKey).filter(key => key !== undefined));
        const declarationRefKeys = new Set(declarationRefs.map(legacyFormatRefKey).filter(key => key !== undefined));
        if ([...declarationRefKeys].some(key => !formatIdKeys.has(key))) reasons.add('reference_set_mismatch');
        for (const ref of formatIds) {
          const key = legacyFormatRefKey(ref);
          if (key !== undefined && declarationRefKeys.has(key)) continue;
          const matched = normalizedDeclarations.some(
            value =>
              value !== null &&
              typeof value === 'object' &&
              !Array.isArray(value) &&
              (value as Record<string, unknown>).canonical_formats_only !== true &&
              matchLegacyRefToDeclaration(value as Record<string, unknown>, ref, ownerId, legacyFormatConverter) ===
                'match'
          );
          if (!matched) reasons.add('reference_set_mismatch');
        }
      }
      if (reasons.size > 0) {
        const { format_ids: _discarded, ...canonicalOwner } = record;
        void _discarded;
        normalized = { ...canonicalOwner, format_options: normalizedDeclarations };
        diagnostics.push({
          code: 'FORMAT_DECLARATION_DIVERGENT',
          message: 'Legacy and canonical format declarations disagree; format_options is authoritative.',
          source: 'sdk',
          sdk_id: `@adcp/sdk@${LIBRARY_VERSION}`,
          field: path.replace(/^\$\./, ''),
          details: {
            product_id: enclosingProductId ?? ownerId,
            ...(typeof record.placement_id === 'string' ? { placement_id: record.placement_id } : {}),
            format_ids: cloneWireData(record.format_ids ?? []),
            format_options_summary: declarations.map(value => {
              if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
              const declaration = value as Record<string, unknown>;
              return cloneWireData({ format_kind: declaration.format_kind, params: declaration.params });
            }),
            divergence_reason: [...reasons].join(', '),
          },
        });
      }
    }
    let result = normalized;
    for (const [key, child] of Object.entries(normalized)) {
      if (key !== 'products' && key !== 'placements') continue;
      const visited = visit(child, `${path}.${key}`, enclosingProductId);
      if (visited !== child) {
        if (result === normalized) result = { ...normalized };
        result[key] = visited;
      }
    }
    return result;
  };
  const normalized = visit(value, '$');
  if (diagnostics.length === 0) return normalized as T;
  const response = normalized as Record<string, unknown>;
  const errors = Array.isArray(response.errors) ? [...response.errors] : [];
  for (const diagnostic of diagnostics) {
    if (
      !errors.some(
        error =>
          error !== null &&
          typeof error === 'object' &&
          (error as Record<string, unknown>).code === diagnostic.code &&
          (error as Record<string, unknown>).field === diagnostic.field
      )
    ) {
      errors.push(diagnostic);
    }
  }
  return { ...response, errors } as T;
}

/**
 * Rehydrate legacy routing references only at the response wire boundary.
 * Custom declarations retain their explicit mapping on every canonical
 * release. AdCP 3.1 additionally dual-emits standard declaration refs and
 * their product-level `format_ids`; the canonical platform object itself
 * remains free of legacy identity through SDK-private WeakMap metadata.
 */
function attachCanonicalFormatWireRefs<T>(
  value: T,
  canonicalFormatLegacyResolver: CanonicalFormatLegacyResolver | undefined,
  operation: string,
  emitTransitionalLegacyRefs = false
): T {
  const visit = (current: unknown): unknown => {
    if (Array.isArray(current)) {
      const mapped: unknown[] = [];
      for (const entry of ownArrayDataValues(current)) mapped.push(visit(entry));
      return mapped;
    }
    if (current === null || typeof current !== 'object') return current;
    const record = current as Record<string, unknown>;
    const hasFormatDeclarations = Array.isArray(record.format_options);
    const declarationOwner =
      typeof record.product_id === 'string'
        ? record.product_id
        : typeof record.placement_id === 'string'
          ? record.placement_id
          : '(response)';
    let projected = record;
    if (hasFormatDeclarations) {
      const wireLegacyRefs: V1FormatId[] = [];
      const wireLegacyRefKeys = new Set<string>();
      const appendWireLegacyRefs = (refs: readonly V1FormatId[]): void => {
        for (const ref of refs) {
          const key = legacyFormatRefKey(ref);
          if (key === undefined || wireLegacyRefKeys.has(key)) continue;
          wireLegacyRefKeys.add(key);
          wireLegacyRefs.push(cloneWireData(ref));
        }
      };
      if (emitTransitionalLegacyRefs) {
        const authoredRefs = authoredFormatIdsByOwner.get(record);
        if (authoredRefs) appendWireLegacyRefs(authoredRefs);
      }
      const formatOptions: unknown[] = [];
      const declarations = ownArrayDataValues(record.format_options as unknown[]);
      for (let index = 0; index < declarations.length; index++) {
        const value = declarations[index];
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
          formatOptions.push(value);
          continue;
        }
        const declaration = value as Record<string, unknown>;
        if (declaration.canonical_formats_only === true) {
          formatOptions.push(declaration);
          continue;
        }
        let refs = ownArrayDataValues(
          legacyFormatRefsForDeclaration(declaration)
        ) as import('../../../v2/projection/types').V1FormatId[];
        if (emitTransitionalLegacyRefs && refs.length > 0) {
          const clonedRefs = refs.map(ref => cloneWireData(ref));
          appendWireLegacyRefs(clonedRefs);
          formatOptions.push({ ...declaration, v1_format_ref: clonedRefs });
          continue;
        }
        if (declaration.format_kind !== 'custom') {
          formatOptions.push(declaration);
          continue;
        }
        if (refs.length === 0) {
          try {
            const resolved = resolveCanonicalFormatLegacyRefs(canonicalFormatLegacyResolver, {
              source: 'product',
              declaration: declaration as unknown as import('../../../v2/projection/types').V2ProductFormatDeclaration,
              productId: declarationOwner,
              field: `${declarationOwner}.format_options[${index}]`,
            });
            refs = resolved
              ? (ownArrayDataValues(resolved) as import('../../../v2/projection/types').V1FormatId[])
              : [];
          } catch (error) {
            if (!(error instanceof CanonicalFormatLegacyResolutionError)) throw error;
            throw new CreativeFormatProjectionError(
              operation,
              `(format owner:${declarationOwner})`,
              'canonical format legacy resolver returned an invalid custom declaration mapping'
            );
          }
        }
        if (refs.length === 0) {
          throw new CreativeFormatProjectionError(
            operation,
            `(format owner:${declarationOwner})`,
            'custom canonical declaration must set canonical_formats_only or provide an explicit legacy mapping'
          );
        }
        const clonedRefs = refs.map(ref => cloneWireData(ref));
        if (emitTransitionalLegacyRefs) appendWireLegacyRefs(clonedRefs);
        formatOptions.push({ ...declaration, v1_format_ref: clonedRefs });
      }
      projected = {
        ...record,
        format_options: formatOptions,
        ...(emitTransitionalLegacyRefs && wireLegacyRefs.length > 0 && { format_ids: wireLegacyRefs }),
      };
    }
    let changed = projected !== record;
    const next: Record<string, unknown> = { ...projected };
    for (const [key, child] of Object.entries(projected)) {
      if (hasFormatDeclarations && key === 'format_options') continue;
      const visited = visit(child);
      if (visited !== child) {
        next[key] = visited;
        changed = true;
      }
    }
    return changed ? next : projected;
  };
  return visit(value) as T;
}

function asProductResponseForWire<T extends { products?: unknown[] }>(
  canonicalResponse: T,
  wireMode: 'canonical' | 'legacy',
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver,
  emitTransitionalLegacyRefs = false
): T {
  if (wireMode === 'canonical') {
    const responseForWire =
      emitTransitionalLegacyRefs && canonicalResponse !== null && typeof canonicalResponse === 'object'
        ? removeResolvedLegacyDropErrors(
            canonicalResponse,
            resolvedLegacyDropDiagnosticsByResponse.get(canonicalResponse) ?? []
          )
        : canonicalResponse;
    return attachCanonicalFormatWireRefs(
      responseForWire,
      canonicalFormatLegacyResolver,
      'get_products',
      emitTransitionalLegacyRefs
    );
  }
  if (!Array.isArray(canonicalResponse.products)) return canonicalResponse;
  const products: V1Product[] = [];
  const diagnostics: ProjectionDiagnostic[] = [];
  const originalToOutputIndex = new Map<number, number>();
  for (const [index, product] of canonicalResponse.products.entries()) {
    const projected = projectV2ProductToV1(product as V2Product, { canonicalFormatLegacyResolver });
    diagnostics.push(...projected.diagnostics);
    if (projected.v1.format_ids.length > 0) {
      originalToOutputIndex.set(index, products.length);
      products.push(projected.v1);
    }
  }
  const responseErrors = (canonicalResponse as T & { errors?: unknown }).errors;
  const remapDivergenceAdvisory = (error: unknown): unknown => {
    if (error === null || typeof error !== 'object' || Array.isArray(error)) return error;
    const advisory = error as Record<string, unknown>;
    if (advisory.code !== 'FORMAT_DECLARATION_DIVERGENT' || typeof advisory.field !== 'string') return error;
    const match = /^products\[(\d+)\](.*)$/.exec(advisory.field);
    if (!match) return error;
    const outputIndex = originalToOutputIndex.get(Number(match[1]));
    return {
      ...advisory,
      field: outputIndex === undefined ? 'products' : `products[${outputIndex}]${match[2]}`,
    };
  };
  const errors = Array.isArray(responseErrors)
    ? [...responseErrors.map(remapDivergenceAdvisory), ...diagnostics.map(projectionDiagnosticToError)]
    : responseErrors === undefined
      ? diagnostics.map(projectionDiagnosticToError)
      : responseErrors;
  return {
    ...canonicalResponse,
    products,
    ...(Array.isArray(errors) && errors.length > 0 ? { errors } : {}),
  } as T;
}

/**
 * Enforce the account-reference shape each resolution mode declares durable
 * on the wire, before the adopter's `accounts.resolve` runs. Keeps one
 * consistent envelope across modes instead of every adopter reimplementing
 * `if (ref?.account_id) return null`.
 *
 * - `'implicit'` (#1364) — buyer-declared accounts. The `{ brand, operator }`
 *   natural key is the durable reference; inline `account_id` is refused
 *   (`field: 'account.account_id'`) with `sync_accounts`-first guidance.
 * - `'derived'` (#1647, upstream adcp#5062) — an upstream-managed account-id
 *   namespace. `account_id` is the durable reference and is **accepted**;
 *   the natural-key arm is refused (`field: 'account.brand'`) because
 *   `(brand, operator)` is not a key into a roster this agent doesn't own.
 *   Buyers recover with `list_accounts`.
 * - `'explicit'` — seller-owned namespace; no shape constraint, both arms
 *   reach the resolver.
 *
 * Before SDK 14 this function refused `account_id` for `'derived'` too. That
 * was the inverted contract corrected by adcp-client#1647: it made the mode
 * unusable for the adapters it exists for (the upstream hands out ids; the
 * buyer had no way to send one back) and left `list_accounts` results
 * un-referenceable.
 *
 * Throws `AdcpError('INVALID_REQUEST')`. Documented at
 * `AccountStore.resolution` in `account.ts`.
 */
function enforceAccountRefShapeForResolution(
  resolution: AccountResolutionMode | undefined,
  ref: AccountReference | undefined
): void {
  const mode = normalizeAccountResolution(resolution);
  if (mode === 'implicit') {
    if (refAccountId(ref) === undefined) return;
    throw new AdcpError('INVALID_REQUEST', {
      message:
        'This platform resolves accounts from the authenticated principal — call sync_accounts first; do not pass account.account_id inline.',
      field: 'account.account_id',
      suggestion:
        'Call sync_accounts to associate accounts with your principal, then omit account_id on subsequent calls.',
    });
  }
  // 'derived' — upstream-managed account-id namespace. Branch explicitly
  // rather than as an `else`: an unrecognized mode must not inherit this
  // enforcement (it normalizes to `'explicit'`, which constrains nothing).
  if (mode !== 'derived') return;
  if (refAccountId(ref) !== undefined) return;
  if (!refHasNaturalKey(ref)) return;
  throw new AdcpError('INVALID_REQUEST', {
    message:
      'This agent fronts an upstream-managed account namespace: accounts are addressed by account.account_id, ' +
      'not by the brand + operator natural key. The upstream owns the roster, so (brand, operator) is not a ' +
      'durable reference here.',
    field: 'account.brand',
    suggestion:
      'Call list_accounts to discover the account_id visible to your credential, then send account: { account_id }.',
  });
}

/**
 * Recovery hint for an unresolved account, by resolution mode. The envelope
 * itself stays the spec's fixed `ACCOUNT_NOT_FOUND` (no signal about whether
 * the named account exists); only the remedy differs, and on an
 * upstream-managed namespace the remedy is always the same one sentence.
 */
function accountNotFoundSuggestion(resolution: AccountResolutionMode | undefined): string | undefined {
  switch (normalizeAccountResolution(resolution)) {
    case 'derived':
      return 'Call list_accounts to discover the accounts your credential can reach, then send account: { account_id }.';
    case 'implicit':
      return 'Call sync_accounts to associate this brand + operator with your principal first.';
    default:
      return undefined;
  }
}

const ACCOUNT_VIA_RESOURCE_TOOLS = new Set(['refine_proposals', 'decline_proposals']);

function accountRequiredSuggestion(toolName: string, resolution: AccountResolutionMode | undefined): string {
  const viaResource = ACCOUNT_VIA_RESOURCE_TOOLS.has(toolName);
  switch (normalizeAccountResolution(resolution)) {
    case 'implicit':
      return 'Call sync_accounts to associate an account with this authenticated principal, then retry without an inline account_id.';
    case 'derived':
      return viaResource
        ? 'Provide a context_id or proposal reference whose owning account the seller can resolve; use list_accounts to discover reachable accounts.'
        : 'Call list_accounts to discover the accounts your credential can reach, then retry with account: { account_id }.';
    default:
      return viaResource
        ? 'Provide a context_id or proposal reference whose owning account the seller can resolve.'
        : 'Pass the account reference required by this seller; use list_accounts to discover available accounts when supported.';
  }
}

function missingAccountError(toolName: string, resolution: AccountResolutionMode | undefined): AdcpError {
  const asyncDiscovery = toolName === 'get_products' || toolName === 'get_signals';
  return new AdcpError('ACCOUNT_REQUIRED', {
    message: asyncDiscovery
      ? `Async ${toolName} and push_notification_config require an account selection, but the request and authentication did not identify one`
      : `${toolName} requires an account selection, but the request and referenced resources did not identify one`,
    recovery: 'correctable',
    field: ACCOUNT_VIA_RESOURCE_TOOLS.has(toolName) ? 'context_id' : 'account',
    suggestion: accountRequiredSuggestion(toolName, resolution),
  });
}

/**
 * Per-server policy for the implicit-mode identity-metadata check below.
 * `strict` mirrors `strictAccountReferences`; the compatibility default warns
 * and keeps the SDK 14.0 behavior of trusting the store's returned account.
 */
interface ImplicitIdentityPolicy {
  readonly strict: boolean;
}

/** Fail-closed default for call sites that never see an implicit natural key. */
const STRICT_IMPLICIT_IDENTITY_POLICY: ImplicitIdentityPolicy = Object.freeze({ strict: true });

/** Names the first natural-key field whose returned identity metadata disagrees with the request. */
function implicitIdentityMismatch(
  identity: Partial<Extract<AccountReference, { brand: unknown }>>,
  ref: Extract<AccountReference, { brand: unknown }>
): string | undefined {
  // Missing identity metadata remains compatible with existing custom stores;
  // every identity field they do return must agree with the requested key.
  if (identity.brand && identity.brand.domain !== ref.brand.domain) return 'brand.domain';
  if (
    identity.brand?.brand_id !== undefined &&
    ref.brand.brand_id !== undefined &&
    identity.brand.brand_id !== ref.brand.brand_id
  )
    return 'brand.brand_id';
  if (
    identity.brand?.countries !== undefined &&
    ref.brand.countries !== undefined &&
    [...identity.brand.countries].sort().join('\0') !== [...ref.brand.countries].sort().join('\0')
  )
    return 'brand.countries';
  if (identity.operator !== undefined && identity.operator !== ref.operator) return 'operator';
  if (
    identity.operator_unit !== undefined &&
    ref.operator_unit !== undefined &&
    identity.operator_unit.id !== ref.operator_unit.id
  )
    return 'operator_unit';
  if (identity.currency !== undefined && ref.currency !== undefined && identity.currency !== ref.currency)
    return 'currency';
  if (identity.timezone !== undefined && ref.timezone !== undefined && identity.timezone !== ref.timezone)
    return 'timezone';
  if (identity.sandbox !== undefined && identity.sandbox !== (ref.sandbox === true)) return 'sandbox';
  return undefined;
}

/**
 * Defense in depth for `resolution: 'derived'`: the account a resolver hands
 * back for a buyer-named `{ account_id }` MUST be that account.
 *
 * On an upstream-managed namespace the id is a buyer-supplied claim, so
 * verification is the resolver's job — but "verify the ref" is a contract an
 * adopter can forget, and the pre-SDK-14 shape of this mode actively taught
 * the opposite (the framework refused `account_id`, so ignoring `ref` and
 * returning the one account was safe). An un-updated resolver would
 * otherwise serve caller A's request against whatever account it returns,
 * silently, the first time a deployment holds more than one.
 *
 * A mismatch resolves to `null`, which the callers map to the spec's fixed
 * `ACCOUNT_NOT_FOUND` envelope — no signal about whether the named account
 * exists. `createDerivedAccountStore` already fails closed here; this makes
 * hand-rolled stores fail closed too.
 *
 * For `resolution: 'implicit'` natural keys (#3091), returned identity
 * metadata that disagrees with the supplied key is refused only under
 * `strictAccountReferences`. Custom stores that canonicalize identity (brand
 * aliases, case, sandbox-only fleets) were accepted in SDK 14.0, so the
 * compatibility default warns instead.
 */
function assertResolvedAccountMatchesRef<T extends { id: string }>(
  resolution: AccountResolutionMode | undefined,
  ref: AccountReference | undefined,
  account: T | null,
  logger: AdcpLogger,
  implicitIdentity: ImplicitIdentityPolicy = STRICT_IMPLICIT_IDENTITY_POLICY,
  servedAdcpVersion?: string
): T | null {
  if (account == null) return null;
  if (normalizeAccountResolution(resolution) === 'implicit' && ref && 'brand' in ref) {
    const field = implicitIdentityMismatch(account as T & Partial<Extract<AccountReference, { brand: unknown }>>, ref);
    if (field === undefined) return account;
    if (implicitIdentity.strict || isAdcpVersionAtLeast(servedAdcpVersion, '3.3.0-beta.0')) return null;
    // Server-side only: the mismatched account id goes to the adopter's logger
    // metadata, never into a buyer-facing response.
    warnAccountReferenceDeprecation(
      logger,
      'ADCP_IMPLICIT_ACCOUNT_IDENTITY_MISMATCH',
      `[adcp/sdk] DEPRECATED: accounts.resolve returned an account whose ${field} does not match the supplied ` +
        `natural key on a resolution: 'implicit' platform. The account was accepted for compatibility; the next ` +
        `major release (or strictAccountReferences: true) refuses it with ACCOUNT_NOT_FOUND. Resolve by the ` +
        `complete natural key and return identity metadata that matches it.`,
      { field, accountId: account.id }
    );
    return account;
  }
  if (normalizeAccountResolution(resolution) !== 'derived') return account;
  const requestedId = refAccountId(ref);
  if (requestedId === undefined || account.id === requestedId) return account;
  if (process.env.NODE_ENV !== 'production') {
    logger.warn(
      `[adcp/sdk] accounts.resolve returned account '${account.id}' for a request naming ` +
        `'${requestedId}' on a resolution: 'derived' platform. The framework is refusing it with ` +
        `ACCOUNT_NOT_FOUND. A 'derived' resolver must look the buyer-supplied account_id up against ` +
        `what the caller's credential can reach and return null on a miss — see AccountStore.resolve, ` +
        `or use createDerivedAccountStore which does it for you.`
    );
  }
  return null;
}

/**
 * Dev-mode warning when a multi-id read tool returns fewer rows than
 * the buyer requested — the canonical signal that the platform is
 * silently truncating to `<id_field>[0]` (closes #1342, follow-up
 * #1399, extended in #1410 to additional read-by-id surfaces). Catches
 * the bug class where adopters write the recommended pattern wrong on
 * first pass; quiet in production where legitimate misses (deleted,
 * archived, cross-account) are routine and warning on every miss would
 * be noise.
 *
 * Suppressible via `ADCP_SUPPRESS_MULTI_ID_WARN=1` for adopters whose
 * legitimate-miss rate is high (deleted-account-rich datasets, etc.).
 *
 * Sync / upsert surfaces (`syncCreatives`, `syncCatalogs`, `syncPlans`)
 * are intentionally out of scope — those have a different shape where
 * pass-through is the obvious pattern and "did all rows roundtrip?"
 * isn't a clean question.
 */
function warnIfTruncatedMultiIdResponse(
  toolName: 'getMediaBuyDelivery' | 'getMediaBuys' | 'listCreatives' | 'getCreativeDelivery' | 'getSignals',
  idFieldName: 'media_buy_ids' | 'creative_ids' | 'signal_ids',
  requestedIds: readonly unknown[] | undefined,
  responseArray: readonly unknown[] | undefined,
  logger: AdcpLogger
): void {
  if (process.env.NODE_ENV === 'production') return;
  if (process.env.ADCP_SUPPRESS_MULTI_ID_WARN === '1') return;
  if (!requestedIds || requestedIds.length === 0) return;
  const returned = Array.isArray(responseArray) ? responseArray.length : 0;
  if (returned >= requestedIds.length) return;
  // Empty `<id_field>` is filtered above as paginated-mode (no truncation
  // possible without a request to compare against).
  logger.warn(
    `[adcp/sdk] ${toolName}: platform returned ${returned} row${returned === 1 ? '' : 's'} for ${requestedIds.length} requested ${idFieldName} — ` +
      `the platform may be silently truncating to ${idFieldName}[0]. ` +
      `See https://github.com/adcontextprotocol/adcp-client/issues/1342 for the multi-id pass-through contract. ` +
      `Suppress with ADCP_SUPPRESS_MULTI_ID_WARN=1 if legitimate misses (deleted / cross-account) are routine.`
  );
}

/**
 * Lifecycle observability hooks the v6 runtime fires at well-known points.
 * Each callback is optional; throws are caught and logged via the framework
 * logger so adopter telemetry mistakes never break dispatch.
 *
 * Reach for these to wire DataDog / Prometheus / OpenTelemetry / structured
 * logging without baking any specific backend into the framework. For
 * OpenTelemetry, the `@adcp/sdk/telemetry/otel` peer-dep adapter returns
 * a pre-wired implementation with AdCP-aligned span / metric names.
 *
 * **What's instrumented today (v6.0):**
 * - Task lifecycle (`onTaskCreate`, `onTaskTransition`) — fires from `dispatchHitl`
 * - Webhook delivery (`onWebhookEmit`) — fires after each push-notification post
 * - Status-change events (`onStatusChangePublish`) — wraps the per-server bus
 * - Account resolution (`onAccountResolve`) — fires after every `resolve()` call
 *
 * **Coming in v6.1:**
 * - Per-tool dispatch latency (`onDispatchStart` / `onDispatchEnd`) —
 *   requires wrapping every handler entry point; lands when the per-handler
 *   instrumentation pass goes through.
 * - Idempotency replay rate (covered at the framework layer when v5 hooks land)
 * - State-store reads (per-handler instrumentation)
 *
 * @public
 */
export interface DecisioningObservabilityHooks {
  /**
   * Fired after `accounts.resolve` (or `resolveAccountFromAuth`) returns.
   * `resolved: false` means the resolver returned `null` — caller maps to
   * `ACCOUNT_NOT_FOUND`. `fromAuth: true` indicates the auth-derived path
   * (tools without an `account` field on the wire). `accountId` is the
   * resolved tenant id when `resolved: true`, undefined otherwise — useful
   * for dimensioning DD / Prometheus tag sets by tenant.
   *
   * **Cardinality warning:** if you forward `accountId` to a multi-tenant
   * metric backend, pre-bucket or sample — high tenant counts will
   * explode tag cardinality.
   */
  onAccountResolve?(info: {
    tool: string;
    durationMs: number;
    resolved: boolean;
    fromAuth: boolean;
    accountId?: string;
  }): void;

  /**
   * Fired when `dispatchHitl` allocates a new task in the registry.
   * `durationMs` is the registry-create call latency (typically
   * sub-millisecond for in-memory, single-digit ms for Postgres).
   */
  onTaskCreate?(info: { tool: string; taskId: string; accountId: string; durationMs: number }): void;

  /**
   * Fired when a task transitions to a terminal state (`completed`,
   * `failed`, `rejected`, or `failed-write` when the registry write itself
   * fails).
   * `durationMs` is from create → terminal. `errorCode` is the structured
   * error code for the failure cases — pre-bucketed for metric tags
   * (matches `ErrorCode` enum + the framework-synthetic
   * `'REGISTRY_WRITE_FAILED'` value).
   */
  onTaskTransition?(info: {
    taskId: string;
    tool: string;
    accountId: string;
    status: 'completed' | 'failed' | 'rejected';
    durationMs: number;
    errorCode?: string;
  }): void;

  /**
   * Fired after a push-notification webhook delivery attempt completes
   * (success or all retries exhausted). Adopters wire to per-buyer
   * deliverability dashboards.
   *
   * `errorCode` is a single bucketed value adopters tag metrics with
   * (`'TIMEOUT'`, `'CONNECTION_REFUSED'`, `'HTTP_4XX'`, `'HTTP_5XX'`,
   * `'SIGNATURE_FAILURE'`, `'UNKNOWN'` — derived from the underlying
   * emitter error). `errorMessages` is the raw free-text error list for
   * structured-log adopters; do NOT forward this to metrics tag values.
   */
  onWebhookEmit?(info: {
    taskId: string;
    tool: string;
    status: string;
    url: string;
    success: boolean;
    durationMs: number;
    errorCode?: string;
    errorMessages?: string[];
  }): void;

  /**
   * Fired after each `publishStatusChange(...)` event (per-server bus +
   * module-level singleton routes both go through the wrapped bus). Lets
   * adopters meter event rates per resource type without subscribing.
   */
  onStatusChangePublish?(info: { accountId: string; resourceType: string; resourceId: string }): void;
}

/** Resolved account type carried by a DecisioningPlatform. @public */
export type AccountOf<P extends DecisioningPlatform<any, any>> = NonNullable<
  Awaited<ReturnType<P['accounts']['resolve']>>
>;

export type LegacyDecisioningHandlerGroups<TAccount = unknown> = Pick<
  AdcpServerConfig<TAccount>,
  'mediaBuy' | 'creative' | 'governance' | 'brandRights' | 'signals'
>;

export interface CreateAdcpServerFromPlatformOptions<TAccount = unknown> extends Omit<
  AdcpServerConfig<TAccount>,
  'resolveAccount' | 'capabilities' | 'name' | 'version' | 'mediaBuy' | 'creative' | 'governance' | 'brandRights'
> {
  name: string;
  version: string;
  /**
   * Explicit compatibility seam for raw protocol handlers that have not yet
   * migrated to canonical DecisioningPlatform methods. Wire support remains
   * available through AdCP 3.x. A legacy `signals.getSignals` handler supplied
   * here (or through the inherited `opts.signals` compatibility field) satisfies
   * signal-specialism platform validation without requiring an invented
   * `activateSignal` implementation. Raw creative identity must never look like
   * a primary platform hook.
   */
  legacyHandlers?: LegacyDecisioningHandlerGroups<TAccount>;
  /**
   * Convert seller/creative-agent-specific legacy format refs before modern
   * platform handlers run. Known AAO formats are normalized automatically;
   * an unmapped ref is rejected unless this callback returns a canonical
   * declaration (normally `format_kind: 'custom'` + shape/schema).
   */
  legacyCreativeFormatConverter?: LegacyFormatConverter;
  /**
   * Resolve seller-specific legacy product formats asynchronously before the
   * canonical `get_products` projection. The resolver receives only the exact
   * format tuple plus non-secret request routing context and fails closed.
   */
  legacyCreativeFormatResolver?: LegacyFormatResolver;
  /** Shared resolver-phase deadline in milliseconds. Defaults to 10 seconds. */
  legacyCreativeFormatResolverTimeoutMs?: number;
  /** Maximum concurrent resolver calls within one get_products response (1–64). Defaults to 8. */
  legacyCreativeFormatResolverConcurrency?: number;
  /** Resolve persisted canonical custom formats when this server emits a legacy wire response. */
  canonicalFormatLegacyResolver?: CanonicalFormatLegacyResolver;
  /**
   * Override the framework's task registry. Useful for tests that want to
   * pre-seed task records or assert on them across multiple servers.
   * Defaults to a fresh `createInMemoryTaskRegistry()` per server instance
   * (gated by NODE_ENV — see `buildDefaultTaskRegistry`).
   */
  taskRegistry?: TaskRegistry;
  /**
   * Trusted tenant/deployment namespace for the `pool` task-registry shortcut.
   * Required when `pool` supplies the registry. Use the same value with the
   * migration helper so legacy rows remain reachable after upgrade.
   */
  taskRegistryNamespace?: string;
  /**
   * Stable, non-secret identity for the physical database/schema used by the
   * pooled task registry. Required only when its scoped refs will be settled
   * by an out-of-process worker after restart.
   */
  taskRegistryStorageId?: string;
  /**
   * Durable push settlement for externally settled handoffs. With it, a
   * request that carries `push_notification_config` may use
   * `ctx.handoffToTask(fn, { settlement: 'external' })`: before the buyer is
   * told the task was submitted, the SDK stores the buyer's validated push
   * route (URL, operation id, signing profile, and the token, protected by
   * the coordinator's `authenticationAdapter`) bound to the task in the
   * coordinator's database, and reports `has_webhook: true`. A trusted
   * worker then settles with `completeBoundPushTask()` /
   * `failBoundPushTask()` / `rejectBoundPushTask()` (or
   * `applyTaskSettlementIntent(intent, { coordinator })`), which read that
   * route; the worker never supplies the destination or token. The terminal
   * webhook is checkpointed in the coordinator's outbox in the same
   * transaction as the task transition, and the webhook recovery worker
   * delivers it with the emitter's signing, retries and idempotency.
   *
   * Must come from `createPostgresTaskSettlementCoordinator()` on this
   * server's `taskRegistry` (a `createPostgresTaskRegistry` with a
   * `storageId`). The registry table needs the `push_binding` column: the
   * bootstrap DDL has it, and `getTaskPushBindingMigration()` adds it to an
   * existing table. Run a recovery worker for `coordinator.recovery`, since
   * `has_webhook: true` promises delivery. The binding is kept on the task
   * row, so its location follows the registry identity, not coordinator
   * settings. Run the webhook outbox migration on the same database too.
   * Without a coordinator, an external handoff with
   * `push_notification_config` is refused at `ctx.handoffToTask(...)`.
   * A push config with a token additionally needs the coordinator's
   * `authenticationAdapter`.
   */
  taskSettlementCoordinator?: PostgresTaskSettlementCoordinator;
  /**
   * Override the framework's status-change event bus for this server.
   * Defaults to a fresh per-server `createInMemoryStatusChangeBus()` so
   * tests get isolation without touching the module-level singleton from
   * `publishStatusChange(...)`. Adopters who publish from non-handler code
   * (webhook handlers, crons) typically use the module-level primitive
   * — pass an explicit bus here only when you want a per-server channel.
   */
  statusChangeBus?: StatusChangeBus;

  /**
   * Lifecycle observability hooks. Adopters wire their telemetry backend
   * (DataDog, Prometheus, OpenTelemetry, structured logger, etc.) by
   * supplying any subset of the callbacks below. The framework calls them
   * at well-known dispatch points; throws inside callbacks are caught and
   * logged via `opts.logger.warn` — they never break dispatch.
   *
   * For an out-of-the-box OpenTelemetry binding, `@adcp/sdk/telemetry/otel`
   * (peer-dep, opt-in) returns a pre-wired `DecisioningObservabilityHooks`
   * object. Adopters using DataDog, Prometheus, or hand-rolled metrics
   * implement the callbacks directly.
   */
  observability?: DecisioningObservabilityHooks;

  /**
   * Merge-seam collision behavior. When an adopter-supplied custom handler
   * (e.g. `opts.legacyHandlers.mediaBuy.getMediaBuys`) collides with a platform-derived
   * handler (e.g. `platform.sales.getMediaBuys`), the platform-derived one
   * wins per-key and the adopter override is silently shadowed.
   *
   * Modes:
   * - `'warn'` (default) — log a warning at every construction that hits a
   *   collision. Migration signal without breaking running deployments.
   * - `'log-once'` — log a warning the first time each `(domain, keys)`
   *   collision is seen in the process; subsequent constructions with the
   *   same shape stay silent. Right default for multi-tenant hosts (one
   *   process, N `createAdcpServerFromPlatform` calls) and hot-reload dev
   *   (server reconstructed every file change).
   * - `'strict'` — throw `PlatformConfigError`. Recommended for CI / new
   *   deployments where the v6 surface is the canonical source.
   * - `'silent'` — skip the check. For adopters who deliberately use the
   *   merge seam as an override (e.g., wrapping platform behavior with
   *   logging in their custom handler).
   */
  mergeSeam?: MergeSeamMode;

  /**
   * Override the webhook emitter the framework uses to push HITL task
   * completion to the buyer's `push_notification_config.url`. Default: when
   * the host wired `webhooks` on the underlying `AdcpServerConfig`, use
   * `ctx.emitWebhook` from the per-request HandlerContext (the framework
   * binds `webhookEmitter.emit` to it). Pass an explicit emitter here when
   * you want a dedicated webhook delivery path for task completions
   * (different signing key, different retry policy, different fetch impl)
   * separate from your other webhook emissions, or to inject a fake for
   * tests without wiring full RFC 9421 signing.
   *
   * Custom emitters are restricted to test/development because they cannot
   * prove the AdCP 3.2 durable delivery binding, retry horizon, or retired-ID
   * tombstone contract. Production deployments MUST configure `webhooks` and
   * use the framework emitter exposed as `ctx.emitWebhook`.
   */
  taskWebhookEmitter?: {
    emit: NonNullable<HandlerContext<Account>['emitWebhook']>;
    /**
     * Set to `true` when this test/development emitter does NOT sign the
     * webhook payload (RFC 9421). This flag is descriptive only; custom task
     * emitters are rejected outside test/development regardless of signing.
     */
    unsigned?: boolean;
  };

  /**
   * `comply_test_controller` adapter set. When supplied, the framework
   * composes `createComplyController` (`@adcp/sdk/testing`) with the adopter's
   * adapters and registers the wire tool after platform handlers wire up. MCP
   * registration is framework-owned so principal visibility, `tools/list`
   * filtering, and direct-call method-not-found behavior can be enforced.
   *
   * Adopter declares the scenarios they support — `seed: { product, … }`,
   * `force: { creative_status, … }`, `simulate: { delivery, … }`. The
   * framework auto-derives `capabilities.compliance_testing.scenarios`
   * from which adapters are present, projecting the discovery field to
   * `get_adcp_capabilities` so conformance harnesses see what's
   * supported.
   *
   * **Deployment + sandbox gating.** Supplying `complyTest` wires the
   * controller for sandbox/conformance deployments. The framework then hides
   * the capability block, filters `tools/list`, and returns MCP method-not-
   * found for direct controller calls unless the auth-derived principal
   * resolves to `mode: 'sandbox' | 'mock'` (or legacy resolved
   * `sandbox: true`, or the legacy deployment bridge `ADCP_SANDBOX=1` is set).
   * Within a visible sandbox/mock deployment, target-account dispatch still
   * refuses live or unresolved non-sandbox accounts with `PERMISSION_DENIED`;
   * a buyer-supplied `account.sandbox: true` is only an unresolved-target
   * fallback and never overrides a resolved live account.
   *
   * **Capability-vs-adapter consistency.** Both directions are enforced:
   *
   * - `capabilities.compliance_testing` declared without `complyTest` →
   *   `PlatformConfigError` at construction (and a **compile-time error**
   *   when `P` is typed with `compliance_testing` non-optional, via
   *   `RequiredOptsFor<P>`).
   * - `complyTest` supplied without `capabilities.compliance_testing` →
   *   `PlatformConfigError` at construction (runtime defense-in-depth).
   *
   * To enforce the invariant at compile time when building the platform
   * as an object literal, wrap it with `definePlatformWithCompliance`:
   * TypeScript will then require `compliance_testing` on the platform
   * and `complyTest` on opts together.
   *
   * @public
   */
  complyTest?: ComplyControllerConfig;

  /**
   * Single-pool shortcut: pass a `pg.Pool` (or any `PgQueryable`) and the
   * framework wires `idempotency` + `ctxMetadata` + `taskRegistry`
   * internally with sensible defaults. One connection, three concerns.
   *
   * Adopters who pass any of `idempotency` / `ctxMetadata` / `taskRegistry`
   * explicitly keep override priority — the explicit values win, and the
   * pool fills only the unset ones.
   *
   * Use `getAllAdcpMigrations({ taskRegistryNamespace })` while provisioning a
   * new database to create the three required tables (idempotency cache,
   * ctx-metadata cache, task registry). Populated legacy task tables require
   * the explicit scope-v1 operator upgrade.
   *
   * @example
   * ```ts
   * import { Pool } from 'pg';
   * import {
   *   createAdcpServerFromPlatform,
   *   getAllAdcpMigrations,
   * } from '@adcp/sdk/server';
   *
   * const pool = new Pool({ connectionString: process.env.DATABASE_URL });
   * const taskRegistryNamespace = 'tenant:my-agent';
   * await pool.query(getAllAdcpMigrations({ taskRegistryNamespace }));
   *
   * const server = createAdcpServerFromPlatform(myPlatform, {
   *   name: 'my-agent',
   *   version: '1.0.0',
   *   pool,                                // wires all three persistence stores
   *   taskRegistryNamespace,
   *   taskRegistryStorageId: 'prod-eu1:primary-db',
   * });
   * ```
   *
   * **Memory-only deployment:** omit `pool` entirely. Framework defaults to
   * in-memory backends for all three (fine for dev / single-process; not
   * suitable for cluster).
   */
  pool?: PgQueryable;

  /**
   * Ctx-metadata store. Wire to enable the v6.1 `ctx_metadata` round-trip
   * cache: publishers attach opaque platform-specific blobs to any returned
   * resource (`{ product_id, ctx_metadata: { gam: {...} } }`); the framework
   * persists by `(account.id, kind, id)` and threads back into
   * `ctx.ctxMetadata` on subsequent calls referencing the same ID.
   *
   * Memory backend (`memoryCtxMetadataStore()`) for dev / single-process.
   * Postgres (`pgCtxMetadataStore(pool)`) for cluster — silent ctx_metadata
   * loss after rolling restart on memory backend produces "package not
   * found" errors that look like publisher bugs and run for weeks.
   *
   * @example
   * ```ts
   * import { Pool } from 'pg';
   * import {
   *   createAdcpServerFromPlatform,
   *   createCtxMetadataStore,
   *   pgCtxMetadataStore,
   *   getCtxMetadataMigration,
   * } from '@adcp/sdk/server';
   *
   * const pool = new Pool({ connectionString: process.env.DATABASE_URL });
   * await pool.query(getCtxMetadataMigration());
   *
   * const ctxMetadata = createCtxMetadataStore({ backend: pgCtxMetadataStore(pool) });
   *
   * createAdcpServerFromPlatform(myPlatform, {
   *   name: 'My Adapter',
   *   version: '1.0.0',
   *   ctxMetadata,
   * });
   * ```
   *
   * @see docs/proposals/decisioning-platform-v6-1-ctx-metadata.md
   */
  ctxMetadata?: CtxMetadataStore;

  /**
   * Opinionated media-buy store that satisfies the seller spec contract for
   * creation context and targeting echo: persist buy/package `context` and
   * `packages[].targeting_overlay` from `create_media_buy`, then fill missing
   * fields on `get_media_buys`. Targeting updates preserve creation context
   * and prior `property_list` / `collection_list` references.
   *
   * Wire to honor the
   * `schemas/cache/<v>/media-buy/get-media-buys-response.json` contract
   * without each adapter persisting + merging by hand. Sellers claiming
   * `property-lists` / `collection-lists` MUST echo the persisted refs;
   * `mediaBuyStore` is the framework-side way to do it.
   *
   * Backed by any `AdcpStateStore`: `InMemoryStateStore` for dev,
   * `PostgresStateStore` for production. Failures are logged and swallowed
   * (auto-echo MUST NOT break a successful seller response).
   *
   * @example
   * ```ts
   * import {
   *   createAdcpServerFromPlatform,
   *   createMediaBuyStore,
   *   InMemoryStateStore,
   * } from '@adcp/sdk/server';
   *
   * const stateStore = new InMemoryStateStore();
   *
   * createAdcpServerFromPlatform(myPlatform, {
   *   mediaBuyStore: createMediaBuyStore({ store: stateStore }),
   * });
   * ```
   */
  mediaBuyStore?: MediaBuyStore;

  /**
   * Proposal lifecycle ledger — wires the v1.5 ProposalManager dispatch
   * seams. When supplied alongside `platform.proposalManager`, the
   * framework drives the full lifecycle:
   *
   *   - `getProducts` / refine responses persist `proposals[]` as DRAFT
   *     records (with typed recipes pulled from
   *     `Product.implementation_config`).
   *   - `refine[i].action: 'finalize'` entries are intercepted before
   *     dispatch; the manager's `finalizeProposal` is called and the
   *     proposal is committed via the store.
   *   - `createMediaBuy` requests carrying `proposal_id` are validated
   *     against expiry + capability overlap, the proposal is reserved
   *     (atomic CAS `COMMITTED → CONSUMING`), and `ctx.recipes` is
   *     hydrated from the record. Adapter success → `CONSUMING →
   *     CONSUMED`; adapter throw → rollback to `COMMITTED`.
   *   - `updateMediaBuy` / `getMediaBuyDelivery` hydrate `ctx.recipes`
   *     via the reverse-index `getByMediaBuyId`.
   *
   * Backed by any {@link ProposalStore} — `InMemoryProposalStore` for
   * dev / single-process; adopters wire their own durable backings for
   * production. Without this option (and/or without
   * `platform.proposalManager`), the v1 path runs unchanged.
   */
  proposalStore?: import('../proposal').ProposalStore;

  /**
   * Allow `push_notification_config.url` to point at loopback / private-IP
   * destinations. Default is `false` — the framework's request-ingest
   * validator rejects loopback (`localhost`, `127.0.0.0/8`, `::1`),
   * RFC 1918 / CGNAT / link-local ranges, and IPv4-mapped IPv6 forms
   * targeting any of those, since accepting them at production webhook
   * endpoints is a SSRF / cloud-metadata exfiltration path.
   *
   * Set `true` for sandbox / local-testing deployments where
   * adopter-controlled receivers (storyboard webhook receivers, pytest
   * httptest fixtures) bind to `127.0.0.1:<ephemeral>`. The flag bypasses
   * ONLY the private-range branch — malformed-URL, non-http(s) scheme,
   * and the `http://` reject (separately gated by NODE_ENV / the
   * `ADCP_DECISIONING_ALLOW_HTTP_WEBHOOKS` env) all still fire.
   *
   * Adopters typically scope this themselves on `NODE_ENV !== 'production'`
   * or a sandbox env flag — the framework doesn't auto-enable it because
   * the safe default is "reject private destinations." When the flag is
   * `true` AND `NODE_ENV` is unset / `'production'`, the framework emits
   * a one-shot console.warn at construction calling out the relaxation.
   */
  allowPrivateWebhookUrls?: boolean;

  /**
   * When `true`, throw `PlatformConfigError` at construction if any
   * specialism declared in `capabilities.specialisms[]` is missing a
   * platform method matching one of its required tools (per the manifest's
   * `SPECIALISM_REQUIRED_TOOLS`). Default `false` — the framework emits a
   * `console.warn` for each missing method instead, so adopters mid-
   * implementation aren't blocked on incomplete specialism coverage.
   *
   * Recommended for production CI builds: catches "claimed sales-non-
   * guaranteed but forgot to implement getProducts" before the deploy.
   * Recommended off in dev / sandbox where adopters are iterating.
   *
   * Tracked: adcp-client#1299 (manifest adoption stage 3).
   */
  strictSpecialismValidation?: boolean;

  /**
   * @deprecated Ignored under AdCP 3.2. Synchronous terminal responses MUST
   * remain silent on the task-webhook channel; only an async task lifecycle
   * may publish later status observations.
   */
  autoEmitCompletionWebhooks?: boolean;

  // ---------------------------------------------------------------------
  // Custom-handler escape hatch (incremental migration seam)
  // ---------------------------------------------------------------------
  //
  // The inherited `mediaBuy` / `creative` / `accounts` / `eventTracking` /
  // `signals` / `governance` / `brandRights` / `sponsoredIntelligence`
  // / `testController` keys (from `AdcpServerConfig`) accept raw
  // handler-style entries for tools the v6 platform doesn't yet model.
  //
  // **Merge semantics**: platform-derived handlers WIN per-key. Adopter-
  // supplied handlers fill gaps for un-wired tools (`getMediaBuys`,
  // `listCreativeFormats`, `providePerformanceFeedback`, `reportUsage`,
  // `syncEventSources`, `logEvent`, `getAccountFinancials`, content-
  // standards CRUD, etc.).
  //
  // Lets adopters with established handler-style adapters migrate
  // incrementally — move sales / audiences / signals to the v6 platform
  // shape today, keep custom handlers wired for tools whose specialism
  // interfaces are deferred to v1.1+ / rc.1 (event-tracking, catalog,
  // financials, content-standards, creative-review, brand-rights).
  //
  //     createAdcpServerFromPlatform(platform, {
  //       name: 'Adapter', version: '1.0.0',
  //       legacyHandlers: { mediaBuy: {
  //         // platform.sales already wires get_products / create / update /
  //         // sync_creatives / get_media_buy_delivery; fill the rest:
  //         getMediaBuys: async (params, ctx) => myDb.queryBuys(params),
  //         providePerformanceFeedback: async (params, ctx) => ack(params),
  //       } },
  //       eventTracking: {
  //         // platform.audiences wires sync_audiences; fill the trio:
  //         syncEventSources: async (params, ctx) => ...,
  //         logEvent: async (params, ctx) => ...,
  //         syncCatalogs: async (params, ctx) => ...,
  //       },
  //     });
}

/**
 * Derives the opts type for `createAdcpServerFromPlatform` based on whether
 * the platform declares `capabilities.compliance_testing`.
 *
 * When `P` carries a non-optional `compliance_testing` block (e.g. because
 * the caller used `definePlatformWithCompliance`), this resolves to
 * `CreateAdcpServerFromPlatformOptions & { complyTest: ComplyControllerConfig }`,
 * making `complyTest` required. For all other platform shapes the resolved
 * type is the plain `CreateAdcpServerFromPlatformOptions` — no change.
 *
 * Both directions of the mismatch are still caught at runtime by the
 * `PlatformConfigError` check in `createAdcpServerFromPlatform` as
 * defense-in-depth for untyped callers.
 *
 * @public
 */
export type RequiredOptsFor<P extends DecisioningPlatform<any, any>> = P extends {
  capabilities: { compliance_testing: ComplianceTestingCapabilities };
}
  ? CreateAdcpServerFromPlatformOptions<AccountOf<P>> & { complyTest: ComplyControllerConfig }
  : CreateAdcpServerFromPlatformOptions<AccountOf<P>>;

/**
 * Adcp server returned by `createAdcpServerFromPlatform`. Adds task-state
 * accessors on top of the standard `AdcpServer` so test harnesses (and the
 * forthcoming `tasks/get` wire handler) can inspect lifecycle.
 */
export interface DecisioningAdcpServer extends AdcpServer {
  /**
   * Read the current lifecycle state for a HITL task. Returns `null` if the
   * `taskId` is unknown or the account/principal scope does not match.
   *
   * Async to accommodate storage-backed task registries
   * (`createPostgresTaskRegistry`); the in-memory impl resolves synchronously.
   */
  getTaskState<TResult = unknown>(taskId: string, scope: TaskRegistryScope): Promise<TaskRecord<TResult> | null>;
  /**
   * Await any in-flight background completion for `taskId` (HITL handoff
   * function still running). Resolves immediately if the task is terminal
   * or has no registered background. Used by tests + the `tasks/get` wire
   * path for deterministic settlement.
   */
  awaitTask(taskId: string, scope: TaskRegistryScope): Promise<void>;
  /** Administrative/test wait across all scopes with this task_id. Never expose to buyer traffic. */
  awaitTaskUnsafe(taskId: string): Promise<void>;
  /**
   * Per-server status-change bus. Delegates to the same internal bus the
   * framework uses for MCP Resources subscription projection.
   *
   * Use `server.statusChange.publish(...)` in tests to push events scoped
   * to this specific server instance — avoids contaminating sibling servers
   * that share the module-level `activeBus` when running multiple servers
   * in the same process. Production webhook/cron code that does not hold a
   * server reference keeps calling the module-level `publishStatusChange(...)`.
   *
   * **Projection wiring contract** (rc.1): when the MCP Resources subscription
   * projection commit lands, the projector MUST fan-in from BOTH this
   * per-server bus AND the module-level `activeBus`. Anchoring the subscriber
   * to only one source silently makes the other call site inert in production
   * — adopters who scope to `server.statusChange.publish(...)` for tenant
   * isolation must still reach buyer-facing subscriptions, and webhook/cron
   * code calling module-level `publishStatusChange(...)` must too.
   */
  statusChange: StatusChangeBus;
}

// Use `DecisioningPlatform<any, any>` for the generic constraint. The default
// `TCtxMeta = Record<string, unknown>` doesn't accept adopter metadata interfaces
// without an index signature (e.g., `interface MyMeta { brand_id: string }`),
// which is a needless friction point — adopter metadata is opaque to the
// framework, so we don't need to constrain it here.
export function createAdcpServerFromPlatform<P extends DecisioningPlatform<any, any>>(
  platform: P &
    RequiredPlatformsFor<P['capabilities']['specialisms'][number]> &
    RequiredCapabilitiesFor<P['capabilities']['specialisms'][number]>,
  opts: RequiredOptsFor<P>
): DecisioningAdcpServer {
  if (Boolean(opts.identity33) !== isIdentity33SchemaScope())
    return withIdentity33SchemaScope(() => {
      const instance = createAdcpServerFromPlatform<P>(platform, opts);
      return opts.identity33 ? bindIdentity33SchemaScope(instance) : instance;
    }, Boolean(opts.identity33));
  // Runtime-only compatibility for pre-13 JavaScript/config objects. The
  // public type exposes these raw handler groups only under legacyHandlers;
  // retaining the hidden fallback avoids turning a type migration into an
  // abrupt wire-support break for untyped deployments.
  const runtimeLegacyOptions = opts as typeof opts & Partial<LegacyDecisioningHandlerGroups<AccountOf<P>>>;
  const legacyHandlers: LegacyDecisioningHandlerGroups<AccountOf<P>> = {
    mediaBuy: opts.legacyHandlers?.mediaBuy ?? runtimeLegacyOptions.mediaBuy,
    creative: opts.legacyHandlers?.creative ?? runtimeLegacyOptions.creative,
    governance: opts.legacyHandlers?.governance ?? runtimeLegacyOptions.governance,
    brandRights: opts.legacyHandlers?.brandRights ?? runtimeLegacyOptions.brandRights,
    signals: opts.legacyHandlers?.signals ?? runtimeLegacyOptions.signals,
  };
  // Runtime adapters normalize account values to `Account<any>`. Preserve
  // the platform's exact account type on the public migration seam while
  // keeping that historical internal boundary localized here.
  const runtimeOpts = opts as unknown as CreateAdcpServerFromPlatformOptions<Account>;
  // The options type omits `capabilities`: the platform declaration is the
  // only capability source, and the projection below replaces the whole
  // object. Refuse an untyped or cast `opts.capabilities` instead of silently
  // advertising something other than what the caller wrote.
  if ((opts as { capabilities?: unknown }).capabilities !== undefined) {
    throw new PlatformConfigError(
      'createAdcpServerFromPlatform: options.capabilities is not supported. Declare capabilities on ' +
        'platform.capabilities instead (for example platform.capabilities.supported_versions).'
    );
  }
  const implicitIdentityPolicy: ImplicitIdentityPolicy = { strict: runtimeOpts.strictAccountReferences === true };
  const runtimeLegacyHandlers = legacyHandlers as unknown as LegacyDecisioningHandlerGroups<Account>;
  validatePlatform(platform, {
    creative: legacyHandlers.creative,
    campaignGovernance: legacyHandlers.governance,
    brandRights: legacyHandlers.brandRights,
    signals: legacyHandlers.signals,
  });

  // Specialism→required-tools coverage check (adcp-client#1299).
  //
  // For each specialism declared in `capabilities.specialisms[]`, verify the
  // platform exposes a method matching every tool the manifest's
  // `SPECIALISM_REQUIRED_TOOLS` lists for that specialism. Catches the
  // common adopter mistake of declaring `'sales-non-guaranteed'` while
  // forgetting to implement `getProducts` / `createMediaBuy` / etc. —
  // would otherwise surface as a runtime error when a buyer actually
  // calls the missing tool.
  //
  // Default behavior is console.warn — strictSpecialismValidation: true
  // escalates to a thrown `PlatformConfigError`. The check is method-
  // presence-anywhere on the platform (not method-on-specific-field) so
  // adopters with non-standard layouts (e.g., a single mega-platform vs.
  // the conventional sales/creative/accounts split) aren't false-positively
  // flagged.
  {
    const specialisms = (platform.capabilities as { specialisms?: readonly string[] }).specialisms;
    const effectiveSpecialismSurface = {
      ...platform,
      mediaBuy: legacyHandlers.mediaBuy,
      creative: platform.creative ?? legacyHandlers.creative,
      governance: legacyHandlers.governance,
      brandRights: platform.brandRights ?? legacyHandlers.brandRights,
      signals: platform.signals ?? legacyHandlers.signals,
    };
    const issues = validateSpecialismRequiredTools(effectiveSpecialismSurface, specialisms);
    if (issues.length > 0) {
      const messages = issues.map(formatSpecialismIssue);
      if (opts.strictSpecialismValidation === true) {
        throw new PlatformConfigError(
          `Platform missing methods for ${issues.length} specialism-required tool(s). ` +
            `Strict mode (\`strictSpecialismValidation: true\`) treats this as fatal.\n` +
            messages.map(m => `  - ${m}`).join('\n')
        );
      }
      // eslint-disable-next-line no-console
      for (const message of messages) console.warn(message);
    }
  }

  // Upstream-managed account namespaces must expose account discovery.
  //
  // `resolution: 'derived'` declares "the platform I front owns the account
  // roster; buyers address accounts by `account_id`". `list_accounts` is the
  // only way a buyer can learn those ids, so it is the discovery contract
  // for the mode, not optional polish (adcp#5062; adcp-client#1647). A
  // credential bound to exactly one account still lists it — one row — so
  // buyer SDKs can auto-select and send an explicit ref on required-account
  // tasks.
  //
  // Checked here rather than in `validatePlatform` because `list_accounts`
  // can legitimately be served from the merge seam
  // (`opts.accounts.listAccounts`) instead of the platform interface.
  //
  // If your ids are only ever handed out out-of-band and there is nothing to
  // enumerate, you are a seller-defined account-id namespace: declare
  // `'explicit'`. `createDerivedAccountStore` wires `list` for you.
  if (
    normalizeAccountResolution(platform.accounts.resolution) === 'derived' &&
    platform.accounts.list == null &&
    runtimeOpts.accounts?.listAccounts == null
  ) {
    throw new PlatformConfigError(
      `accounts.resolution: 'derived' requires list_accounts — it is the discovery contract for an ` +
        `upstream-managed account namespace (buyers cannot learn an account_id otherwise). Wire ` +
        `accounts.list (or opts.accounts.listAccounts), use createDerivedAccountStore (which provides it), ` +
        `or declare resolution: 'explicit' if account ids are only issued out-of-band.`
    );
  }

  // Compliance-testing capability/adapter consistency.
  //
  // Two failure modes the framework refuses to ship:
  //   1. Capability declared, no adapter — discovery field projects to
  //      `get_adcp_capabilities` but the wire tool has no implementation
  //      behind it. Conformance harnesses would dispatch and crash.
  //   2. Adapter wired, capability not declared — discovery field is
  //      missing from `get_adcp_capabilities` so buyers / harnesses can't
  //      tell the agent supports compliance testing.
  //
  // Both throw at construction with `PlatformConfigError`. Adopters who
  // want one without the other are doing it wrong; the right escape hatch
  // is to set `compliance_testing.scenarios = []` (a noop block, but the
  // spec disallows empty `scenarios` so this should never come up in
  // practice — included only to make the constraint explicit).
  const capHasComplianceTesting = platform.capabilities.compliance_testing != null;
  const optsHasComplyTest = opts.complyTest != null;
  if (capHasComplianceTesting && !optsHasComplyTest) {
    throw new PlatformConfigError(
      `capabilities.compliance_testing is declared but opts.complyTest is missing. ` +
        `Either supply complyTest (the ComplyControllerConfig adapter set) or remove ` +
        `the compliance_testing capability block — the framework refuses to advertise ` +
        `comply_test_controller without an implementation.`
    );
  }
  if (optsHasComplyTest && !capHasComplianceTesting) {
    throw new PlatformConfigError(
      `opts.complyTest is supplied but capabilities.compliance_testing is not declared. ` +
        `Add 'compliance_testing: {}' to your platform.capabilities — the framework needs ` +
        `the discovery block to project comply_test_controller scenarios on get_adcp_capabilities. ` +
        `Scenarios auto-derive from your supplied adapters; explicit 'scenarios: [...]' is optional.`
    );
  }

  // Footgun guard for `allowPrivateWebhookUrls` — same DEV_ALLOWLIST
  // inversion pattern as other production guards. Adopters
  // intentionally relaxing the SSRF gate for sandbox testing aren't
  // doing anything wrong; production deployments that flip this on
  // accidentally are. Warn on construction when the flag is true AND
  // NODE_ENV is unset / 'staging' / 'prod' / 'live' AND no explicit
  // ack env. Keeps the relaxation usable for real local-test setups
  // without letting it sneak into production.
  if (opts.allowPrivateWebhookUrls === true) {
    const env = process.env.NODE_ENV;
    const isDevOrTest = env === 'test' || env === 'development';
    const ack = process.env.ADCP_DECISIONING_ALLOW_PRIVATE_WEBHOOK_URLS === '1';
    if (!isDevOrTest && !ack) {
      // eslint-disable-next-line no-console
      console.warn(
        '[adcp/decisioning] allowPrivateWebhookUrls: true relaxes the loopback / private-IP ' +
          'guard on push_notification_config.url. NODE_ENV is not test/development and ' +
          'ADCP_DECISIONING_ALLOW_PRIVATE_WEBHOOK_URLS is not set — accepting private ' +
          'destinations in production is a SSRF / cloud-metadata exfiltration path. ' +
          'For sandbox/local testing, scope this on your own NODE_ENV check.'
      );
    }
  }

  if (opts.taskWebhookEmitter && process.env.NODE_ENV !== 'test' && process.env.NODE_ENV !== 'development') {
    throw new PlatformConfigError(
      'taskWebhookEmitter is test/development-only under AdCP 3.2. Production task webhooks must use the ' +
        'framework webhooks configuration so durable delivery binding, retry-horizon advertisement, signing, ' +
        'and retired delivery-ID tombstones are enforced.'
    );
  }

  // Pool shortcut: when `opts.pool` is wired and a specific store/registry
  // is NOT explicitly set, derive that store from pool with sensible
  // defaults. Explicit per-store opts always win — this is "fill the gaps,"
  // not "override what the adopter passed."
  const pooledIdempotency: IdempotencyStore | undefined =
    opts.pool && opts.idempotency === undefined ? createIdempotencyStore({ backend: pgBackend(opts.pool) }) : undefined;
  const pooledCtxMetadata: CtxMetadataStore | undefined =
    opts.pool && opts.ctxMetadata === undefined
      ? createCtxMetadataStore({ backend: pgCtxMetadataStore(opts.pool) })
      : undefined;
  if (opts.pool && opts.taskRegistry === undefined && opts.taskRegistryNamespace === undefined) {
    throw new PlatformConfigError(
      'taskRegistryNamespace is required when opts.pool supplies the task registry. ' +
        'Use the same trusted namespace with getAllAdcpMigrations({ taskRegistryNamespace }) or ' +
        'getDecisioningTaskRegistryBootstrap({ namespace }).'
    );
  }
  const pooledTaskRegistry: TaskRegistry | undefined =
    opts.pool && opts.taskRegistry === undefined
      ? createPostgresTaskRegistry({
          pool: opts.pool,
          namespace: opts.taskRegistryNamespace!,
          ...(opts.taskRegistryStorageId !== undefined && { storageId: opts.taskRegistryStorageId }),
        })
      : undefined;

  // Effective resolved values. Explicit > pooled > default.
  const effectiveIdempotency: IdempotencyStore | 'disabled' | undefined = opts.idempotency ?? pooledIdempotency;
  const effectiveCtxMetadata: CtxMetadataStore | undefined = opts.ctxMetadata ?? pooledCtxMetadata;
  const taskRegistry = opts.taskRegistry ?? pooledTaskRegistry ?? buildDefaultTaskRegistry();
  if (taskRegistry.scopeVersion !== 1) {
    throw new PlatformConfigError(
      'taskRegistry.scopeVersion must be 1. Migrate custom registries to the account/principal-scoped TaskRegistry signatures before use.'
    );
  }
  let externalPushSettlement: TaskPushBindingSupport | undefined;
  if (opts.taskSettlementCoordinator !== undefined) {
    externalPushSettlement = _taskPushBindingSupport(opts.taskSettlementCoordinator);
    if (externalPushSettlement === undefined) {
      throw new PlatformConfigError(
        'taskSettlementCoordinator must be created by createPostgresTaskSettlementCoordinator().'
      );
    }
    if (
      taskRegistry.durability !== 'durable' ||
      typeof taskRegistry.registryId !== 'string' ||
      externalPushSettlement.registryId !== taskRegistry.registryId
    ) {
      throw new PlatformConfigError(
        "taskSettlementCoordinator must be bound to this server's taskRegistry: create both from the same " +
          'createPostgresTaskRegistry({ pool, namespace, storageId }) and pass that registry as taskRegistry.'
      );
    }
  }
  const baseBus = opts.statusChangeBus ?? createInMemoryStatusChangeBus();
  const taskWebhookEmit = opts.taskWebhookEmitter?.emit;

  // Wrap the status-change bus so every publish fires onStatusChangePublish.
  // Subscribers / recent-buffer behavior pass through unchanged — the wrap
  // is only for the publish side. Hook-throw is caught + logged so adopter
  // telemetry mistakes don't break event delivery.
  const observability = opts.observability;
  const statusChangeBus: StatusChangeBus = observability?.onStatusChangePublish
    ? wrapBusWithObservability(baseBus, observability)
    : baseBus;
  const fwLogger = opts.logger ?? DEFAULT_FRAMEWORK_LOGGER;
  const mergeOpts = { mode: opts.mergeSeam ?? 'warn', logger: fwLogger };

  // AdCP 3.3 account.requests: requests are read back through list_accounts (`read_task`), so the
  // hook that serves them rides on the platform's list_accounts handler.
  if (platform.accounts.listRequests != null && platform.accounts.list == null) {
    throw new PlatformConfigError(
      'accounts.listRequests serves account_requests on list_accounts and needs accounts.list; wire both.'
    );
  }
  if (
    runtimeOpts.accounts?.requestAccount != null &&
    platform.accounts.listRequests == null &&
    runtimeOpts.accounts?.listAccounts == null
  ) {
    fwLogger.warn(
      'request_account is registered without accounts.listRequests: list_accounts (the advertised ' +
        'account.requests read_task) returns no account_requests, so buyers cannot poll a pending request. ' +
        'Implement accounts.listRequests.'
    );
  }

  // Project per-domain capability blocks declared on the platform onto
  // get_adcp_capabilities via createAdcpServer's `overrides.media_buy`
  // deep-merge seam. Adopters declare audience_targeting /
  // conversion_tracking / content_standards / supported_optimization_metrics
  // / frequency_capping on `platform.capabilities`; the framework wires
  // the deep-merge so buyers see the discovery fields without an opaque
  // custom get_adcp_capabilities tool (which the framework refuses anyway).
  //
  // Each rich block also forces the corresponding `media_buy.features.*`
  // boolean to `true`. Buyers gating on `features.audience_targeting`
  // (which the framework auto-derives as `false` by default) would
  // otherwise skip the rich block sitting next to it.
  //
  // `supported_optimization_metrics` (adcp#4669) and `frequency_capping`
  // (adcp#4670) are AdCP 3.1 additions. They have no corresponding
  // `features.*` boolean — buyers gate on presence of the block itself.
  const at = platform.capabilities.audience_targeting;
  const ct = platform.capabilities.conversion_tracking;
  const cs = platform.capabilities.content_standards;
  const explicitSom = platform.capabilities.supported_optimization_metrics;
  const derivedSom =
    explicitSom == null && platform.capabilities.productCatalog != null
      ? rollupOptimizationMetricsFromProducts(platform.capabilities.productCatalog)
      : undefined;
  const somCandidate = explicitSom ?? derivedSom;
  // Empty arrays are an explicit "no seller-level rollup to advertise" signal,
  // not a malformed capability. Omit the wire field so buyers do not see an
  // empty support list as a positive 3.1 metric-optimization declaration.
  const som = somCandidate != null && somCandidate.length > 0 ? somCandidate : undefined;
  const fc = platform.capabilities.frequency_capping;
  const reportingDelivery = platform.reporting?.capabilities;
  const targeting = platform.capabilities.targeting
    ? normalizeTargetingCapabilities(platform.capabilities.targeting)
    : undefined;
  const hasSalesPlatform =
    platform.sales != null || platform.mediaBuyLifecycle != null || platform.proposalManager != null;
  const hasProposalPath =
    platform.proposalManager != null ||
    platform.mediaBuyLifecycle?.requestProposals != null ||
    platform.mediaBuyLifecycle?.refineProposals != null;
  const supportsProposals =
    platform.capabilities.supportsProposals ?? (hasProposalPath ? true : hasSalesPlatform ? false : undefined);
  const hasCatalogueHandler = platform.mediaBuyLifecycle?.listProducts != null;
  // A seller-declared list is checked against every handler the server will register, including the raw
  // `legacyHandlers.mediaBuy` / `proposalNegotiation` seams. Derivation stays on the platform's own handlers.
  const declaredBuyingModes =
    platform.capabilities.buyingModes === undefined
      ? undefined
      : validateDeclaredBuyingModes(platform.capabilities.buyingModes, {
          getProducts: platform.sales?.getProducts != null || legacyHandlers.mediaBuy?.getProducts != null,
          listProducts: hasCatalogueHandler || legacyHandlers.mediaBuy?.listProducts != null,
          proposals:
            hasProposalPath || legacyHandlers.mediaBuy?.requestProposals != null || opts.proposalNegotiation != null,
        });
  const hasMediaBuyProjection =
    hasSalesPlatform ||
    at != null ||
    ct != null ||
    cs != null ||
    som != null ||
    fc != null ||
    reportingDelivery != null ||
    targeting != null ||
    supportsProposals !== undefined ||
    declaredBuyingModes !== undefined;
  // App `version` / capability `build_version` are deployment metadata and
  // never negotiate protocol behavior. Only the configured AdCP schema pin
  // determines whether this server may advertise the 3.1 feature bit (3.2+
  // makes canonical creatives part of the release contract itself).
  const configuredAdcpVersion = opts.adcpVersion ?? ADCP_VERSION;
  const configuredRelease = parseAdcpRelease(configuredAdcpVersion);
  if (!configuredRelease) {
    throw new PlatformConfigError(
      `Configured AdCP version '${configuredAdcpVersion}' is not a valid release identifier`
    );
  }
  if (reportingDelivery && !isAdcpVersionAtLeast(configuredAdcpVersion, '3.2.0-rc.4')) {
    throw new PlatformConfigError('Reliable Reporting Core requires an AdCP 3.2.0-rc.4 or newer schema pin');
  }
  // A 1.2 report definition serves AdCP 3.3 callers only, so a server pinned below 3.3 could serve
  // such an offering to no one (core/reporting-report-definition.json package_dimension).
  const reportingAdcp33OnlyOfferingIds = Object.keys(platform.reporting?.adcp33OnlyOfferings ?? {});
  if (reportingAdcp33OnlyOfferingIds.length > 0 && !acceptsReportDefinition12(configuredAdcpVersion)) {
    throw new PlatformConfigError(
      `Reporting offerings ${reportingAdcp33OnlyOfferingIds.map(id => JSON.stringify(id)).join(', ')} serve ` +
        `AdCP 3.3 callers only (a contract_version 1.2 report definition, or undeclared under ` +
        `withhold_from_pre_3_3), but this server is pinned to ${configuredAdcpVersion}. Serve them from an ` +
        'AdCP 3.3 server, or publish a 1.0 or 1.1 definition.'
    );
  }
  // Reporting reads use the selected release's request and response schemas.
  // They are available wherever the Reliable Reporting Core contract exists.
  // A live sales/lifecycle handler keeps its own range for cumulative reads.
  const liveMediaBuyDelivery = platform.mediaBuyLifecycle?.getMediaBuyDelivery ?? platform.sales?.getMediaBuyDelivery;
  const reportingRange = { min: '3.2.0-rc.4', max: configuredAdcpVersion } as const;
  const effectiveToolVersions = reportingDelivery
    ? {
        ...runtimeOpts.toolVersions,
        get_reporting_status: reportingRange,
        ...(platform.reporting?.syncReportingStatus !== undefined && {
          sync_reporting_status: reportingRange,
        }),
        ...(platform.reporting?.syncReportingReceipts !== undefined && {
          sync_reporting_receipts: reportingRange,
        }),
        ...(liveMediaBuyDelivery === undefined && {
          get_media_buy_delivery: reportingRange,
        }),
      }
    : runtimeOpts.toolVersions;
  for (const advertisedVersion of platform.capabilities.supported_versions ?? []) {
    const advertisedRelease = parseAdcpRelease(advertisedVersion);
    if (!advertisedRelease) {
      throw new PlatformConfigError(
        `capabilities.supported_versions contains invalid release identifier '${advertisedVersion}'`
      );
    }
    if (compareAdcpReleases(advertisedRelease, configuredRelease) > 0) {
      throw new PlatformConfigError(
        `capabilities.supported_versions advertises AdCP ${advertisedVersion}, newer than the configured server schema ${configuredAdcpVersion}`
      );
    }
  }
  const canonicalCreativeCapability = supportsCanonicalCreativeCapability(configuredAdcpVersion);
  // createAdcpServerFromPlatform is the modern, canonical SDK boundary and
  // advertises canonicalCreatives for every capable release. In transitional
  // 3.1, concrete legacy request fields still select the legacy projection;
  // an otherwise ambiguous read follows the capability the server advertises.
  const defaultCreativeWireMode = canonicalCreativeCapability ? 'canonical' : 'legacy';
  const mediaBuyOverrides: Partial<NonNullable<GetAdCPCapabilitiesResponse['media_buy']>> = {
    ...(declaredBuyingModes !== undefined
      ? { buying_modes: declaredBuyingModes }
      : hasSalesPlatform && {
          buying_modes: deriveBuyingModes(
            platform.sales?.getProducts != null || hasProposalPath,
            hasCatalogueHandler,
            supportsProposals
          ),
        }),
    ...(at != null && { audience_targeting: at }),
    ...(ct != null && { conversion_tracking: ct }),
    ...(cs != null && { content_standards: cs }),
    ...(som != null && { supported_optimization_metrics: som }),
    ...(fc != null && { frequency_capping: fc }),
    ...(reportingDelivery != null && { reporting_delivery: reportingDelivery }),
    ...(targeting != null && { execution: { targeting } }),
    ...(supportsProposals !== undefined && { supports_proposals: supportsProposals }),
    features: {
      ...(canonicalCreativeCapability && { canonical_creatives: true }),
      ...(at != null && { audience_targeting: true }),
      ...(ct != null && { conversion_tracking: true }),
      ...(cs != null && { content_standards: true }),
    },
  };

  if (process.env.NODE_ENV !== 'production') {
    if (explicitSom != null && explicitSom.length > 0) {
      fwLogger.info(
        `[adcp/decisioning] using explicit media_buy.supported_optimization_metrics override (${explicitSom.length} metric${explicitSom.length === 1 ? '' : 's'}).`
      );
    } else if (derivedSom != null) {
      fwLogger.info(
        `[adcp/decisioning] derived media_buy.supported_optimization_metrics from productCatalog (${derivedSom.length} metric${derivedSom.length === 1 ? '' : 's'}).`
      );
    }
  }

  // Brand-protocol capability projection. Adopters who declare
  // `capabilities.brand` get the block projected via `overrides.brand`.
  // When `BrandRightsPlatform` is supplied, `rights: true` is auto-
  // derived (the framework knows the wire tools are available); adopter-
  // declared `right_types` / `available_uses` / `generation_providers` /
  // `description` ride the deep-merge.
  const adopterBrand = platform.capabilities.brand;
  const hasBrandRightsImpl = platform.brandRights != null;
  const hasBrandProjection = adopterBrand != null || hasBrandRightsImpl;
  const brandOverrides: Partial<NonNullable<GetAdCPCapabilitiesResponse['brand']>> = {
    ...(hasBrandRightsImpl && { rights: true }),
    ...adopterBrand,
  };

  // Account-mode capability projection. Two redundant adopter signals
  // resolve into the same wire bit:
  //   - `capabilities.requireOperatorAuth: true` — explicit override
  //   - an account-id-namespace `accounts.resolution` — `'explicit'`
  //     (seller-owned ids) or `'derived'` (upstream-managed roster,
  //     discovered via `list_accounts`). In both, operators authenticate
  //     independently and account-scoped calls carry `{ account_id }`
  //     rather than provisioning by natural key through `sync_accounts`.
  //     Per adcp#5062 `require_operator_auth: true` is the capability bit
  //     for account-id namespaces; only `'implicit'` (buyer-declared
  //     accounts) projects false. Derived joined this branch in
  //     adcp-client#1647.
  // Either, taken alone, projects to `account.require_operator_auth: true`.
  // The conformance storyboard runner reads this bit at step time and
  // grades `sync_accounts` steps as `'not_applicable'` (rather than the
  // misleading `'missing_tool'`) for explicit-mode adopters who correctly
  // don't implement that tool. See storyboard runner.ts account-mode gate.
  //
  // `supportedBillings` projects onto the parallel `account.supported_billing`
  // wire field — buyers pre-flight check whether the seller bills the
  // operator (retail-media model) or the buying agent (pass-through). Without
  // the projection, retail-media adopters that declared `['operator']` saw
  // their buyers default-route to agent-billed flows.
  // Only an explicitly declared account-id-namespace mode projects the bit;
  // an omitted `resolution` keeps the pre-existing "no projection" behavior
  // even though it defaults to `'explicit'` for dispatch purposes. Adopters
  // who want the capability emitted declare the mode (or set
  // `capabilities.requireOperatorAuth`) rather than inheriting it silently.
  const declaredResolution =
    platform.accounts.resolution === undefined ? undefined : normalizeAccountResolution(platform.accounts.resolution);
  const requireOperatorAuth =
    platform.capabilities.requireOperatorAuth ??
    (declaredResolution === 'explicit' || declaredResolution === 'derived');
  const supportedBillings = platform.capabilities.supportedBillings;
  const hasAccountProjection = requireOperatorAuth === true || (supportedBillings?.length ?? 0) > 0;
  // Schema requires `supported_billing` (minItems: 1) whenever the account
  // block is emitted. Default to ['agent'] when adopters don't declare —
  // matches the documented platform interface default at
  // `capabilities.ts:130` ("Defaults to ['agent'] when omitted"). v6 was
  // dropping the field on undefined which failed schema validation; v5's
  // `?? []` would also fail (minItems: 1). 'agent' (agent consolidates
  // billing) is the least-surprising default for non-media-buy specialisms.
  // An adopter passing supportedBillings: [] also lands in the default
  // branch — the closed enum has no semantic meaning for empty, and
  // emitting an empty array would fail schema regardless.
  const accountOverrides: Partial<NonNullable<GetAdCPCapabilitiesResponse['account']>> = {
    ...(requireOperatorAuth === true && { require_operator_auth: true }),
    ...(hasAccountProjection && {
      supported_billing: supportedBillings?.length ? [...supportedBillings] : ['agent'],
    }),
  };

  const autoSeedStore: Map<string, Map<string, unknown>> | undefined =
    opts.complyTest != null &&
    platform.sales?.getProducts != null &&
    !opts.testController &&
    !opts.complyTest.seed?.product &&
    !opts.complyTest.seed?.pricing_option
      ? new Map<string, Map<string, unknown>>()
      : undefined;

  const complyTestForProjection: ComplyControllerConfig | undefined =
    opts.complyTest != null && autoSeedStore != null
      ? {
          ...opts.complyTest,
          seed: {
            ...opts.complyTest.seed,
            // Projection advertises auto-seed scenarios through the normal
            // complyTest surface; makeAutoSeedBridge handles the real writes.
            product: opts.complyTest.seed?.product ?? (() => undefined),
            pricing_option: opts.complyTest.seed?.pricing_option ?? (() => undefined),
          },
        }
      : opts.complyTest;

  // Compliance-testing scenarios projection. Adopters who claim the
  // `compliance_testing` capability AND wire `complyTest` adapters
  // expect buyers to discover which scenarios they implement via
  // `get_adcp_capabilities.compliance_testing.scenarios`. Without
  // projection the wire response carried an empty `compliance_testing: {}`
  // block, the comply-track runner emitted a warning on every call,
  // and adopters saw an actionable-looking message pointing at
  // something they'd already done correctly. Auto-derive scenario names
  // from the wired adapters; let an explicit
  // `capabilities.compliance_testing.scenarios` override the
  // auto-derivation when adopters want to advertise a subset.
  const declaredCT = platform.capabilities.compliance_testing;
  const wiredComplyTest = complyTestForProjection;
  const hasComplianceTestingProjection = declaredCT != null && wiredComplyTest != null;
  const complianceTestingOverrides: NonNullable<GetAdCPCapabilitiesResponse['compliance_testing']> | undefined =
    hasComplianceTestingProjection
      ? {
          scenarios: declaredCT.scenarios ? [...declaredCT.scenarios] : deriveScenariosFromAdapters(wiredComplyTest),
        }
      : undefined;

  // Forward specialisms declared on the platform into the inner createAdcpServer
  // config. `capabilities` is omitted from CreateAdcpServerFromPlatformOptions so
  // there is no other forwarding path — without this, createAdcpServer's boot-time
  // guards always see an empty specialisms list and throw when signedRequests is wired.
  const platformSpecialisms = platform.capabilities.specialisms ?? [];
  const hasSpecialisms = platformSpecialisms.length > 0;
  // The signed-requests guard in createAdcpServer (lines 3125 + 3145) requires both
  // `capabilities.specialisms` including 'signed-requests' AND `capabilities.request_signing.
  // supported === true`. DecisioningCapabilities has no request_signing field, so synthesize
  // the minimal block from the specialism claim — supported:true is implied by claiming it.
  const claimsSignedSpecialism = platformSpecialisms.includes('signed-requests' as never);
  const hasOverridesProjection =
    hasMediaBuyProjection || hasBrandProjection || hasAccountProjection || hasComplianceTestingProjection;

  // Adopter-declared passthrough fields (issue #2199). DecisioningCapabilities
  // exposes a subset of AdcpCapabilitiesConfig that wasn't previously reachable
  // through definePlatform; forward them so adopters can declare not-supported
  // feature blocks, creative-capability flags, account-shape additions,
  // deep-merge overrides, and release-precision supported_versions without
  // dropping to the lower-level createAdcpServer API.
  //
  // Precedence per the brief on #2199:
  //  - features:  adopter base; auto-derived audience_targeting /
  //               conversion_tracking / content_standards booleans take
  //               precedence (handled downstream by applyCapabilityOverrides
  //               on the inner createAdcpServer call — the framework's
  //               media_buy override is applied AFTER capConfig.features
  //               lays down the base).
  //  - account:   adopter base; existing requireOperatorAuth /
  //               supportedBilling projections overlay through the
  //               per-domain account override below.
  //  - overrides: adopter-declared overrides merged before framework's
  //               per-domain blocks so framework-derived blocks remain
  //               authoritative on the keys the projection engine handles.
  // This framework canonicalizes every creative before adopter handlers run,
  // but the feature bit exists only in canonical-capable protocol schemas.
  // Strip an adopter claim on a 3.0 pin instead of leaking a future feature
  // into a legacy capability response.
  const { canonicalCreatives: _adopterCanonicalCreatives, ...adopterFeatureBase } =
    platform.capabilities.features ?? {};
  void _adopterCanonicalCreatives;
  const adopterFeatures = {
    ...adopterFeatureBase,
    ...(canonicalCreativeCapability && { canonicalCreatives: true }),
  };
  const adopterCreative = platform.capabilities.creative;
  const adopterAccount = platform.capabilities.account;
  const adopterExtensionsSupported = platform.capabilities.extensions_supported;
  const adopterCapabilityExt = platform.capabilities.ext;
  const adopterOverrides = platform.capabilities.overrides;
  const adopterExperimentalFeatures = (adopterOverrides?.experimental_features ?? []) as readonly string[];
  // AdCP 3.3: advertising reporting subscriptions requires the
  // media_buy.reporting_subscriptions feature id and the principal section that
  // serves them. Without a subscriptions block and a principal block the list is
  // exactly what it was before 3.3.
  const principalCapability = platform.capabilities.principal;
  const advertisesSubscriptions = reportingDelivery?.subscriptions !== undefined;
  if (
    advertisesSubscriptions &&
    !(principalCapability?.supported_sections as readonly string[] | undefined)?.includes('reporting_subscriptions')
  ) {
    throw new PlatformConfigError(
      'Advertising reporting subscriptions requires capabilities.principal with reporting_subscriptions in ' +
        'supported_sections; pass the principal runtime capabilities created with reportingSubscriptions'
    );
  }
  const principalSections = (principalCapability?.supported_sections as readonly string[] | undefined) ?? [];
  if (
    principalSections.includes('reporting_subscriptions') &&
    !(reportingDelivery?.configuration_tasks as readonly string[] | undefined)?.includes('sync_principal')
  ) {
    throw new PlatformConfigError(
      'capabilities.principal lists reporting_subscriptions, but the reporting capability does not list sync_principal ' +
        'in configuration_tasks; create the reliable reporting service with subscriptions'
    );
  }
  const derivedFeatureIds = [
    ...(reportingDelivery ? ['media_buy.reporting_delivery'] : []),
    ...(advertisesSubscriptions ? ['media_buy.reporting_subscriptions'] : []),
    ...(principalCapability ? ['protocol.principal'] : []),
  ];
  if (
    derivedFeatureIds.some(id => !adopterExperimentalFeatures.includes(id)) &&
    new Set([...adopterExperimentalFeatures, ...derivedFeatureIds]).size > 32
  ) {
    throw new PlatformConfigError(
      reportingDelivery
        ? 'Reliable Reporting Core cannot be added because experimental_features already contains 32 entries'
        : 'protocol.principal cannot be added because experimental_features already contains 32 entries'
    );
  }
  const experimentalFeatures =
    derivedFeatureIds.length > 0
      ? Array.from(new Set([...adopterExperimentalFeatures, ...derivedFeatureIds]))
      : adopterOverrides?.experimental_features;
  const adopterSupportedVersions = platform.capabilities.supported_versions;
  const hasOverridesObject =
    hasOverridesProjection || adopterOverrides !== undefined || platform.capabilities.principal !== undefined;

  const projectedCapabilitiesConfig = {
    ...(hasSpecialisms && {
      specialisms: [...platformSpecialisms] as NonNullable<GetAdCPCapabilitiesResponse['specialisms']>,
    }),
    ...(claimsSignedSpecialism && { request_signing: { supported: true as const } }),
    ...((hasMediaBuyProjection || Object.keys(adopterFeatureBase).length > 0) && {
      features: adopterFeatures,
    }),
    ...(adopterCreative !== undefined && { creative: adopterCreative }),
    ...(adopterAccount !== undefined && { account: adopterAccount }),
    ...(adopterExtensionsSupported !== undefined && {
      extensions_supported: [...adopterExtensionsSupported],
    }),
    ...(adopterCapabilityExt !== undefined && { ext: adopterCapabilityExt }),
    ...(adopterSupportedVersions !== undefined && {
      supported_versions: [...adopterSupportedVersions],
    }),
    ...(principalCapability !== undefined && { principal: structuredClone(principalCapability) }),
    ...(platform.capabilities.capability_changes !== undefined && {
      capability_changes: structuredClone(platform.capabilities.capability_changes),
    }),
    ...(platform.capabilities.accountRequests !== undefined && {
      accountRequests: structuredClone(platform.capabilities.accountRequests),
    }),
    ...(reportingAdcp33OnlyOfferingIds.length > 0 && {
      reportingAdcp33OnlyOfferingIds: [...reportingAdcp33OnlyOfferingIds],
    }),
    ...(hasOverridesObject && {
      overrides: {
        ...(adopterOverrides ?? {}),
        ...(hasMediaBuyProjection
          ? { media_buy: mergeCapabilityOverride(adopterOverrides?.media_buy, mediaBuyOverrides) }
          : adopterOverrides?.media_buy !== undefined && { media_buy: adopterOverrides.media_buy }),
        ...(hasBrandProjection && {
          brand: mergeCapabilityOverride(adopterOverrides?.brand, brandOverrides),
        }),
        ...(hasAccountProjection && {
          account: mergeCapabilityOverride(adopterOverrides?.account, accountOverrides),
        }),
        ...(hasComplianceTestingProjection &&
          complianceTestingOverrides != null && { compliance_testing: complianceTestingOverrides }),
        ...(experimentalFeatures !== undefined && { experimental_features: experimentalFeatures }),
      },
    }),
  };

  // Per-server `ctxFor` closure; threads the effective ctx-metadata store
  // (explicit > pooled > none) into `buildRequestContext` so handlers see
  // `ctx.ctxMetadata` as an account-scoped accessor. Multi-tenant hosts
  // (TenantRegistry) get one closure per server, so per-tenant store
  // routing is preserved.
  const ctxFor = makeCtxFor(effectiveCtxMetadata);
  const taskPushOptions = {
    allowPrivateWebhookUrls: opts.allowPrivateWebhookUrls === true,
    autoEmitCompletionWebhooks: opts.autoEmitCompletionWebhooks === true,
    // Handler results are in this release; task webhooks convert them to the served one.
    serverAdcpVersion: configuredAdcpVersion,
    ...(externalPushSettlement !== undefined && { externalPushSettlement }),
  };
  const platformProposalNegotiation = buildProposalNegotiationHandlers(
    platform,
    taskRegistry,
    taskWebhookEmit,
    observability,
    fwLogger,
    taskPushOptions,
    ctxFor
  );
  if (platformProposalNegotiation && opts.proposalNegotiation) {
    throw new PlatformConfigError(
      'Configure refine_proposals through platform.mediaBuyLifecycle or opts.proposalNegotiation, not both'
    );
  }

  // Construction-time warn: when the default `resolveIdempotencyPrincipal`
  // is used (no explicit hook), established tools retain the SDK 13 chain:
  //   ctx.authInfo.clientId → ctx.sessionKey → ctx.account.id → undefined
  // Compact media-buy mutations instead require a stable authenticated
  // principal below; they never fall through to session/account identity.
  // The `account.id` fallback collapses unauthenticated buyers into one
  // shared idempotency namespace per account — fine for single-tenant
  // deployments where every buyer authenticates, dangerous for multi-
  // tenant hosts serving unauthenticated traffic over a shared
  // account_id. Gate via the dev-allowlist pattern: warn unless
  // NODE_ENV ∈ {test, development} OR the operator explicitly acks via
  // ADCP_DECISIONING_ALLOW_ACCOUNT_ID_PRINCIPAL=1.
  if (opts.resolveIdempotencyPrincipal === undefined) {
    const env = process.env.NODE_ENV;
    const inDevAllowlist = env === 'test' || env === 'development';
    const acked = process.env.ADCP_DECISIONING_ALLOW_ACCOUNT_ID_PRINCIPAL === '1';
    if (!inDevAllowlist && !acked) {
      // eslint-disable-next-line no-console
      console.warn(
        `[adcp/decisioning] resolveIdempotencyPrincipal not explicitly wired. ` +
          `Default falls through: authInfo.clientId → sessionKey → account.id → undefined. ` +
          `The account.id fallback collapses unauthenticated buyers into one shared idempotency ` +
          `namespace per account. SAFE for single-tenant deployments where every buyer ` +
          `authenticates; UNSAFE for multi-tenant hosts serving unauthenticated traffic over a ` +
          `shared account_id. Wire \`authenticate\` on serve() (verifyApiKey / verifyIntrospection) ` +
          `OR pass an explicit \`resolveIdempotencyPrincipal\` in opts. ` +
          `Set ADCP_DECISIONING_ALLOW_ACCOUNT_ID_PRINCIPAL=1 to silence this warning.`
      );
    }
  }

  // Auto-seed: when the platform has a `getProducts` catalog and the adopter
  // wired `complyTest` without explicit product/pricing seed adapters and
  // without a `testController` bridge, the framework provides default
  // in-memory seed adapters. The bridge makes seeded products visible in
  // sandbox `get_products` responses. `autoSeedStore` is computed before
  // capability projection so `seed_product` / `seed_pricing_option` are also
  // advertised when the framework wires them on the adopter's behalf.

  const config: AdcpServerConfig<Account> = {
    ...runtimeOpts,
    ...(effectiveToolVersions !== undefined && { toolVersions: effectiveToolVersions }),
    requireCompactMutationAccountScope: true,
    taskRegistry,
    ...(autoSeedStore != null && { testController: makeAutoSeedBridge(autoSeedStore) }),
    ...(projectedCapabilitiesConfig != null && { capabilities: projectedCapabilitiesConfig }),
    // Buyer-agent registry (Phase 1 of #1269). Threaded through from the
    // platform so the v5 dispatcher can call `agentRegistry.resolve()` on
    // every request and populate `ctx.agent`. When the platform omits the
    // field, the v5 surface stays unchanged.
    //
    // Precedence: this spread runs AFTER `...opts`, so `platform.agentRegistry`
    // wins over any `opts.agentRegistry` an adopter passes via the v5 escape
    // hatch. Same convention as the `idempotency` spread below — the platform
    // is the authoritative v6 surface; opts is a low-level escape hatch.
    ...(platform.agentRegistry !== undefined && { agentRegistry: platform.agentRegistry }),
    // Server-level `instructions` (closes #1312). Same precedence pattern as
    // `agentRegistry` above — platform-declared instructions win over the
    // v5 `opts.instructions` escape hatch when both are present, so v6
    // adopters can colocate platform facts / decision policy with the rest
    // of their platform declaration.
    ...(platform.instructions !== undefined && { instructions: platform.instructions }),
    ...(platform.onInstructionsError !== undefined && { onInstructionsError: platform.onInstructionsError }),
    // Pool-derived stores override the spread above when adopters supplied
    // `pool` but no explicit per-store opt. Explicit values still win.
    ...(effectiveIdempotency !== undefined && { idempotency: effectiveIdempotency }),
    // Preserve the SDK 13 principal namespace for established tools so a
    // retry spanning a rolling 13→14 deployment still finds its durable
    // idempotency entry. The new compact lifecycle uses credential-kind
    // namespacing and refuses session/account fallbacks, preventing
    // cross-credential collisions without reopening a duplicate-buy window
    // on create_media_buy/update_media_buy. Explicit adopter resolvers still
    // win for every tool.
    // A service-installed reporting platform names the consumer a receipt is
    // deposited for; scope that tool's replay by the same value rather than by
    // the caller's credential, which two operator seats can share.
    ...((opts.resolveReportingConsumerId ?? platform.reporting?.resolveConsumerId)
      ? {
          resolveReportingConsumerId:
            opts.resolveReportingConsumerId ??
            ((ctx, params) =>
              platform.reporting!.resolveConsumerId!(
                ctxFor(ctx as HandlerContext<Account>, params) as RequestContext<Account>
              )),
        }
      : {}),
    resolveIdempotencyPrincipal:
      opts.resolveIdempotencyPrincipal ??
      ((ctx, _params, toolName) =>
        COMPACT_MEDIA_BUY_MUTATION_TOOLS.has(toolName)
          ? authenticatedPrincipalFor(ctx)
          : (ctx.authInfo?.clientId ?? ctx.sessionKey ?? ctx.account?.id ?? undefined)),
    resolveAccount: async (ref, ctx) => {
      const start = Date.now();
      let resolved = false;
      let resolvedAccountId: string | undefined;
      try {
        // Enforce the JSDoc contract documented at `AccountStore.resolution`:
        // each mode declares one durable reference shape and the framework
        // refuses the other before the adopter's resolver runs. Implicit
        // (#1364): natural key is durable, inline `account_id` refused.
        // Derived (#1647): `account_id` is durable (discovered via
        // `list_accounts` on the upstream-managed roster), natural key
        // refused. Explicit: no constraint.
        enforceAccountRefShapeForResolution(platform.accounts.resolution, ref);
        const account = assertResolvedAccountMatchesRef(
          platform.accounts.resolution,
          ref,
          await platform.accounts.resolve(
            ref,
            toResolveCtx(ctx, ctx.toolName, ctx.toolName === 'sync_accounts' ? structuredClone(ctx.input) : ctx.input)
          ),
          fwLogger,
          implicitIdentityPolicy,
          ctx.servedAdcpVersion
        );
        resolved = account != null;
        resolvedAccountId = account?.id;
        return account;
      } catch (err) {
        if (err instanceof AccountNotFoundError) return null;
        throw err;
      } finally {
        safeFire(
          observability?.onAccountResolve,
          {
            tool: ctx.toolName,
            durationMs: Date.now() - start,
            resolved,
            fromAuth: false,
            ...(resolvedAccountId !== undefined && { accountId: resolvedAccountId }),
          },
          'onAccountResolve',
          fwLogger
        );
      }
    },
    // Auth-derived path: framework calls this when the request omits
    // `account` (`provide_performance_feedback`, `list_creative_formats`,
    // `tasks_get`). The platform's resolver runs
    // with `undefined` ref + `authInfo` available — adopters of any
    // `resolution` mode can return a non-null Account here:
    //
    //   - `'derived'` — return the one account the caller's credential
    //     reaches; `null` when it reaches several (ambiguity is not a
    //     default) or none.
    //   - `'implicit'` — look up by `ctx.authInfo.clientId`.
    //   - `'explicit'` — also handle the `undefined` ref branch by
    //     looking up via `ctx.authInfo.clientId` (or whichever principal
    //     field your auth wires). The framework calls this resolver
    //     regardless of declared `resolution` mode; only adopters who
    //     intentionally don't model these tools return null.
    //
    // A `null` return is legal for tools that don't need tenant scoping
    // (publisher-wide format catalogs). Authenticated compact mutations
    // instead get the mode-aware ACCOUNT_REQUIRED envelope below; anonymous
    // calls fall through so the dispatcher's AUTH_MISSING gate keeps priority.
    resolveAccountFromAuth: async ctx => {
      const start = Date.now();
      let resolved = false;
      let resolvedAccountId: string | undefined;
      const compactAccountRequired =
        COMPACT_MEDIA_BUY_MUTATION_TOOLS.has(ctx.toolName) && authenticatedPrincipalFor(ctx) !== undefined;
      try {
        const account = await platform.accounts.resolve(
          undefined,
          toResolveCtx(ctx, ctx.toolName, ctx.toolName === 'sync_accounts' ? structuredClone(ctx.input) : ctx.input)
        );
        resolved = account != null;
        resolvedAccountId = account?.id;
        if (account == null && compactAccountRequired) {
          throw missingAccountError(ctx.toolName, platform.accounts.resolution);
        }
        return account;
      } catch (err) {
        if (err instanceof AccountNotFoundError) {
          if (compactAccountRequired) {
            throw missingAccountError(ctx.toolName, platform.accounts.resolution);
          }
          return null;
        }
        if (
          err instanceof AdcpError &&
          err.code === 'ACCOUNT_NOT_FOUND' &&
          COMPACT_MEDIA_BUY_MUTATION_TOOLS.has(ctx.toolName)
        ) {
          if (compactAccountRequired) {
            throw missingAccountError(ctx.toolName, platform.accounts.resolution);
          }
          return null;
        }
        throw err;
      } finally {
        safeFire(
          observability?.onAccountResolve,
          {
            tool: ctx.toolName,
            durationMs: Date.now() - start,
            resolved,
            fromAuth: true,
            ...(resolvedAccountId !== undefined && { accountId: resolvedAccountId }),
          },
          'onAccountResolve',
          fwLogger
        );
      }
    },
    // Merge: platform-derived handlers WIN per-key over adopter-supplied
    // custom handlers. Adopter handlers fill gaps for tools the v6 platform
    // doesn't yet model (content-standards CRUD, sync_event_sources, etc.).
    // See `CreateAdcpServerFromPlatformOptions` JSDoc for the migration-seam
    // contract.
    mediaBuy: mergeMediaBuyHandlers(
      runtimeLegacyHandlers.mediaBuy,
      buildMediaBuyHandlers(
        platform,
        taskRegistry,
        taskWebhookEmit,
        observability,
        fwLogger,
        taskPushOptions,
        ctxFor,
        effectiveCtxMetadata,
        opts.mediaBuyStore,
        opts.proposalStore,
        opts.legacyCreativeFormatConverter,
        opts.legacyCreativeFormatResolver,
        {
          timeoutMs: legacyFormatResolverLimit(
            opts.legacyCreativeFormatResolverTimeoutMs,
            DEFAULT_LEGACY_FORMAT_RESOLVER_TIMEOUT_MS,
            'legacyCreativeFormatResolverTimeoutMs',
            MAX_LEGACY_FORMAT_RESOLVER_TIMEOUT_MS
          ),
          concurrency: legacyFormatResolverLimit(
            opts.legacyCreativeFormatResolverConcurrency,
            DEFAULT_LEGACY_FORMAT_RESOLVER_CONCURRENCY,
            'legacyCreativeFormatResolverConcurrency',
            MAX_LEGACY_FORMAT_RESOLVER_CONCURRENCY
          ),
        },
        opts.canonicalFormatLegacyResolver,
        defaultCreativeWireMode
      ),
      'mediaBuy',
      mergeOpts,
      defaultCreativeWireMode,
      platform.mediaBuyLifecycle?.getMediaBuyDelivery !== undefined || platform.sales?.getMediaBuyDelivery !== undefined
    ),
    proposalNegotiation: platformProposalNegotiation ?? opts.proposalNegotiation,
    creative: mergeHandlers(
      runtimeLegacyHandlers.creative,
      buildCreativeHandlers(
        platform,
        taskRegistry,
        taskWebhookEmit,
        observability,
        fwLogger,
        taskPushOptions,
        ctxFor,
        opts.legacyCreativeFormatConverter,
        opts.canonicalFormatLegacyResolver,
        defaultCreativeWireMode
      ),
      'creative',
      mergeOpts
    ),
    eventTracking: mergeHandlers(
      opts.eventTracking,
      buildEventTrackingHandlers(platform, ctxFor),
      'eventTracking',
      mergeOpts
    ),
    signals: mergeHandlers(
      runtimeLegacyHandlers.signals,
      buildSignalsHandlers(
        platform,
        taskRegistry,
        taskWebhookEmit,
        observability,
        fwLogger,
        taskPushOptions,
        ctxFor,
        effectiveCtxMetadata
      ),
      'signals',
      mergeOpts
    ),
    sponsoredIntelligence: mergeHandlers(
      opts.sponsoredIntelligence,
      buildSponsoredIntelligenceHandlers(platform, ctxFor, effectiveCtxMetadata, fwLogger),
      'sponsoredIntelligence',
      mergeOpts
    ),
    governance: mergeHandlers(
      runtimeLegacyHandlers.governance,
      buildGovernanceHandlers(platform, ctxFor),
      'governance',
      mergeOpts
    ),
    accounts: (() => {
      const platformAccountHandlers = buildAccountHandlers(platform, ctxFor, fwLogger, implicitIdentityPolicy);
      const merged = mergeHandlers(opts.accounts, platformAccountHandlers, 'accounts', mergeOpts);
      return guardDerivedSyncGovernance(
        guardAdopterSyncAccounts(merged, platform, platformAccountHandlers, fwLogger),
        platform,
        fwLogger
      );
    })(),
    brandRights: mergeHandlers(
      runtimeLegacyHandlers.brandRights,
      buildBrandRightsHandlers(platform, ctxFor, effectiveCtxMetadata, fwLogger),
      'brandRights',
      mergeOpts
    ),
    customTools: (() => {
      // MCP tool names cannot contain `/`, so expose the AdCP work-status
      // polling surface under the MCP-safe `tasks_get` alias only. A2A keeps
      // using the transport-native `tasks/get` method name on its own path.
      const tasksGetTool = buildTasksGetTool(
        platform,
        taskRegistry,
        platform.agentRegistry,
        fwLogger,
        runtimeOpts.resolveSessionKey,
        opts.credentialPolicy,
        implicitIdentityPolicy,
        configuredAdcpVersion
      );
      return {
        ...opts.customTools,
        tasks_get: tasksGetTool,
      };
    })(),
  };

  const server = createAdcpServer(config);
  const mcp = getSdkServer(server);
  type McpExtra = { authInfo?: ResolvedAuthInfo } | undefined;

  const resolveComplyBuyerAgent = async (
    extra: McpExtra,
    input?: Readonly<Record<string, unknown>>
  ): Promise<BuyerAgent | undefined> => {
    if (platform.agentRegistry === undefined) return undefined;
    try {
      const inboundCredential = extra?.authInfo?.extra?.credential;
      const credential =
        extra?.authInfo?.credential ?? (inboundCredential as ResolvedAuthInfo['credential'] | undefined);
      const resolved = await platform.agentRegistry.resolve({
        ...(credential !== undefined && { credential }),
        ...(extra?.authInfo?.extra !== undefined && { extra: extra.authInfo.extra }),
        ...(input !== undefined && { input }),
      });
      if (resolved == null) return undefined;
      if (!Object.isFrozen(resolved)) {
        if (resolved.billing_capabilities instanceof Set) {
          Object.freeze(resolved.billing_capabilities);
        }
        Object.freeze(resolved);
      }
      return resolved;
    } catch (err) {
      fwLogger.warn?.('Buyer-agent registry resolution failed during comply controller visibility check', {
        error: redactCredentialPatterns(err instanceof Error ? err.message : String(err)),
      });
      return undefined;
    }
  };

  const resolveComplyPrincipalAuthority = async (
    extra: McpExtra,
    toolName?: string,
    input?: Readonly<Record<string, unknown>>
  ): Promise<{ agent?: BuyerAgent; principalAccount: Account | null }> => {
    const agent = await resolveComplyBuyerAgent(extra, input);
    let principalAccount: Account | null = null;
    try {
      principalAccount = await platform.accounts.resolve(
        undefined,
        toResolveCtx(
          {
            ...(extra?.authInfo !== undefined && { authInfo: extra.authInfo }),
            ...(agent !== undefined && { agent }),
          },
          toolName,
          input
        )
      );
    } catch {
      principalAccount = null;
    }
    return { ...(agent !== undefined && { agent }), principalAccount };
  };

  const isComplyControllerVisible = (principalAccount: Account | null): boolean => {
    recordResolvedAccountMode(principalAccount);

    if (isSandboxOrMockAccount(principalAccount)) return true;

    if (process.env.ADCP_SANDBOX === '1') {
      if (hasObservedLiveMode()) {
        throw new Error(
          'comply_test_controller: ADCP_SANDBOX=1 is set but this process has resolved at least one ' +
            'live-mode account from platform.accounts.resolve. Remove ADCP_SANDBOX from your prod ' +
            'environment; gate the controller via mode: "sandbox" on resolved sandbox accounts instead. ' +
            'See docs/proposals/lifecycle-state-and-sandbox-authority.md.'
        );
      }
      return true;
    }

    return false;
  };

  const resolveComplyControllerVisible = async (
    extra: McpExtra,
    toolName?: string,
    input?: Readonly<Record<string, unknown>>
  ): Promise<boolean> => {
    const { principalAccount } = await resolveComplyPrincipalAuthority(extra, toolName, input);
    return isComplyControllerVisible(principalAccount);
  };

  if (hasComplianceTestingProjection) {
    setToolVisibilityResolver(server, ({ toolName, authInfo, input }) => {
      if (toolName !== 'comply_test_controller') return true;
      return resolveComplyControllerVisible(authInfo === undefined ? undefined : { authInfo }, toolName, input);
    });
  }

  if (mcp != null && hasComplianceTestingProjection) {
    const wrappedCapabilities = wrapRegisteredToolHandler(mcp, 'get_adcp_capabilities', async (orig, args, extra) => {
      const response = await orig(args, extra);
      if (
        await resolveComplyControllerVisible(
          extra as McpExtra,
          'get_adcp_capabilities',
          args as Readonly<Record<string, unknown>>
        )
      ) {
        return response;
      }
      if (response == null || typeof response !== 'object') return response;

      const structured = (response as { structuredContent?: unknown }).structuredContent;
      if (structured == null || typeof structured !== 'object') return response;
      if (!Object.hasOwn(structured, 'compliance_testing')) return response;

      const nextStructured = { ...(structured as Record<string, unknown>) };
      delete nextStructured['compliance_testing'];
      return { ...(response as Record<string, unknown>), structuredContent: nextStructured };
    });
    if (!wrappedCapabilities) {
      throw new Error(
        'createAdcpServerFromPlatform: failed to wrap get_adcp_capabilities for comply_test_controller visibility. ' +
          'The MCP SDK registered-tool internals may have changed.'
      );
    }
  }

  // Wire `comply_test_controller` if the adopter supplied adapters.
  // `createComplyController` builds the tool definition + handler + raw
  // dispatch. The framework registers the tool itself (bypassing
  // `controller.register(server)`) so the sandbox-authority gate can
  // resolve the calling account through `platform.accounts.resolve`
  // BEFORE dispatching — under no circumstances should the controller
  // operate on a `live`-mode account, regardless of what the caller
  // claims on the wire. See `docs/proposals/lifecycle-state-and-sandbox-authority.md`
  // for the full three-mode design and #1435 phase 2.
  if (opts.complyTest != null) {
    let complyConfig = opts.complyTest;

    if (autoSeedStore != null) {
      // Inject auto-seed adapters for `seed_product` and `seed_pricing_option`
      // when the adopter didn't wire explicit ones. Explicit adapters win — the
      // spread only fills the undefined slots.
      //
      // Namespace writes with the same trusted account id the framework used
      // for the sandbox gate. The raw account reference remains only as a
      // compatibility fallback for custom transports that do not provide
      // resolved authority to the controller.
      const explicitSeed = opts.complyTest.seed ?? {};
      const autoSeed = { ...explicitSeed };

      if (!explicitSeed.product) {
        autoSeed.product = async (params, ctx) => {
          const accountId = ctx.account?.id ?? readAutoSeedAccountId(ctx.input);
          if (accountId == null) {
            fwLogger.warn(
              '[adcp/auto-seed] seed_product fired without `account.account_id`; dropping write. ' +
                'Verify the request envelope carries an account ref and the sandboxGate is configured correctly.',
              { product_id: params.product_id }
            );
            throw new TestControllerError(
              'INVALID_PARAMS',
              'seed_product requires a resolved sandbox account; no fixture was written'
            );
          }
          autoSeedStoreFor(autoSeedStore, accountId).set(params.product_id, {
            ...params.fixture,
            product_id: params.product_id,
          });
        };
      }

      if (!explicitSeed.pricing_option) {
        autoSeed.pricing_option = async (params, ctx) => {
          const accountId = ctx.account?.id ?? readAutoSeedAccountId(ctx.input);
          if (accountId == null) {
            fwLogger.warn(
              '[adcp/auto-seed] seed_pricing_option fired without `account.account_id`; dropping write. ' +
                'Verify the request envelope carries an account ref and the sandboxGate is configured correctly.',
              { product_id: params.product_id, pricing_option_id: params.pricing_option_id }
            );
            throw new TestControllerError(
              'INVALID_PARAMS',
              'seed_pricing_option requires a resolved sandbox account; no fixture was written'
            );
          }
          const accountStore = autoSeedStoreFor(autoSeedStore, accountId);
          const existing = accountStore.get(params.product_id) as Record<string, unknown> | undefined;
          const pricingOption = { ...params.fixture, pricing_option_id: params.pricing_option_id };
          const existingOptions = Array.isArray(
            (existing as { pricing_options?: unknown[] } | undefined)?.pricing_options
          )
            ? (existing as { pricing_options: unknown[] }).pricing_options
            : [];
          const filtered = existingOptions.filter(
            (p): p is Record<string, unknown> =>
              p != null &&
              typeof p === 'object' &&
              (p as Record<string, unknown>).pricing_option_id !== params.pricing_option_id
          );
          accountStore.set(params.product_id, {
            ...(existing ?? { product_id: params.product_id }),
            pricing_options: [...filtered, pricingOption],
          });
        };
      }

      complyConfig = { ...opts.complyTest, seed: autoSeed };
    }

    const controller = createComplyController(complyConfig);

    // Manual registration with framework-side sandbox-authority gate. See
    // top-of-block rationale and `docs/proposals/lifecycle-state-and-sandbox-authority.md`.
    //
    // Trust boundary: the gate consults the *resolved* account from
    // `platform.accounts.resolve`, NOT a buyer-supplied claim like
    // `account.sandbox === true` on the wire. The resolver is the only
    // thing that names the account's mode; the gate refuses dispatch when
    // mode is `live` (or the resolver fails to produce an account, modulo
    // the narrow fallbacks below).
    //
    // Fallback paths (deprecated):
    //   - `account.sandbox === true` admits only for unresolved target-account
    //     refs after a sandbox/mock principal has already passed the discovery
    //     visibility gate. A buyer wire claim never overrides a resolved live
    //     account and is never used for principal visibility.
    //   - `process.env.ADCP_SANDBOX === '1'` admits the principal visibility
    //     check and target dispatch for legacy conformance deployments. It
    //     fails closed if the same process has ever resolved an explicit
    //     `mode: 'live'` account from the resolver: that pairing is a
    //     misconfiguration (env var should be unset on prod) and leaving it
    //     open re-exposes the live principal we just gated against.
    //
    // `list_scenarios` is exempt from the target-account gate once the
    // principal can see the controller. Read-only and reveals nothing beyond
    // which scenarios the adopter advertised in capabilities.
    if (mcp == null) {
      // Non-MCP server — fall back to the controller's own registration so
      // adopters wiring a custom transport keep the v5 behavior. The gate is
      // an MCP-side concern; A2A and other transports are wired separately.
      controller.register(server);
    } else {
      // Preserve the controller's complete account identity through the
      // platform wrapper's compatibility shape. Sandbox authorization below
      // still comes from the trusted principal/target resolvers, never from
      // buyer-supplied account fields.
      const gatedInputSchema = {
        ...controller.toolDefinition.inputSchema,
        account: z
          .object({
            account_id: z.string().min(1).optional(),
            brand: z.unknown().optional(),
            operator: z.string().optional(),
            operator_unit: z.unknown().optional(),
            currency: z.string().optional(),
            timezone: z.string().optional(),
            sandbox: z.boolean().optional(),
          })
          .strict()
          .optional(),
      };

      const registeredController = mcp.registerTool(
        controller.toolDefinition.name,
        {
          description: controller.toolDefinition.description,
          inputSchema: gatedInputSchema,
        },
        (async (
          rawInput: Record<string, unknown>,
          extra: { authInfo?: ResolvedAuthInfo; readonly servedAdcpVersion?: string } | undefined
        ) => {
          // Parse exactly once. Every decision below, and the controller,
          // reads the parsed value; none reads `rawInput` again.
          const parsed = await parseDeclaredToolInput(mcp, controller.toolDefinition.name, rawInput, {
            echoContext: cappedComplyEcho,
          });
          if (!parsed.success) {
            // A principal that cannot see the controller learns nothing about
            // its schema: the rejection is MethodNotFound, as for a valid
            // call. There is no parsed value, so this deny-only check reads
            // the raw arguments, as the tools/call visibility gate does.
            if (!(await resolveComplyControllerVisible(extra, 'comply_test_controller', rawInput))) {
              throw new McpError(ErrorCode.MethodNotFound, 'Method not found');
            }
            return parsed.response;
          }
          const input = parsed.data as Record<string, unknown>;
          const callerContext = cappedComplyEcho(isPlainObject(rawInput) ? rawInput.context : undefined);
          const reject = (response: McpToolResponse): McpToolResponse =>
            finishDeclaredInputRejection(mcp, controller.toolDefinition.name, response, {
              context: callerContext,
              releaseArgs: input,
            });
          const principalAuthority = await resolveComplyPrincipalAuthority(extra, 'comply_test_controller', input);
          if (!isComplyControllerVisible(principalAuthority.principalAccount)) {
            throw new McpError(ErrorCode.MethodNotFound, 'Method not found');
          }

          // Answer at the caller's served release (adcp-client#3769). Selected
          // only once the principal may see the controller, so a hidden
          // controller still answers MethodNotFound, never VERSION_UNSUPPORTED.
          return serveDeclaredToolAtRelease(
            mcp,
            controller.toolDefinition.name,
            { context: callerContext, releaseArgs: input },
            async (): Promise<McpToolResponse> => {
              // Probe exempt — capability discovery, no state mutation.
              if (input.scenario === 'list_scenarios') {
                return controller.handle(input);
              }

              // Read account ref from top-level (extended shape) or from
              // `context.account` (canonical AdCP routing). First non-null wins.
              const refFromTop = input.account as AccountReference | undefined;
              const refFromContext = (input.context as { account?: AccountReference } | undefined)?.account;
              const accountRef = refFromTop ?? refFromContext;

              if (accountRef !== undefined && (typeof accountRef !== 'object' || Array.isArray(accountRef))) {
                return reject(adcpError('INVALID_REQUEST', { message: 'account must be an object' }));
              }

              // Enforce the same per-mode reference shape as buyer dispatch. The
              // check runs inside the try so its typed INVALID_REQUEST becomes a
              // structured AdCP error rather than a raw MCP exception.
              // The controller's account_id arm also carries a sandbox assertion.
              // It is not part of the core AccountReference accepted by account
              // stores; the resolved account mode remains the authority.
              const requestedAccountId = refAccountId(accountRef);
              if (
                requestedAccountId !== undefined &&
                (typeof requestedAccountId !== 'string' ||
                  requestedAccountId.length === 0 ||
                  (accountRef !== undefined && ('brand' in accountRef || 'operator' in accountRef)))
              ) {
                return reject(adcpError('INVALID_REQUEST', { message: 'Invalid account_id reference' }));
              }
              const resolverRef = requestedAccountId === undefined ? accountRef : { account_id: requestedAccountId };
              let resolvedAccount: Account | null = null;
              const agent = principalAuthority.agent;
              try {
                enforceAccountRefShapeForResolution(platform.accounts.resolution, accountRef);
                resolvedAccount = await platform.accounts.resolve(
                  resolverRef,
                  toResolveCtx(
                    {
                      ...(extra?.authInfo !== undefined && { authInfo: extra.authInfo }),
                      ...(extra?.servedAdcpVersion !== undefined && {
                        servedAdcpVersion: extra.servedAdcpVersion,
                      }),
                      ...(agent !== undefined && { agent }),
                    },
                    'comply_test_controller',
                    input
                  )
                );
              } catch (err) {
                if (
                  err instanceof AccountNotFoundError ||
                  (err instanceof AdcpError && err.code === 'ACCOUNT_NOT_FOUND')
                ) {
                  resolvedAccount = null;
                } else if (err instanceof AdcpError) {
                  return reject(adcpError(err.code, err.toStructuredError()));
                } else {
                  fwLogger.error?.('Account resolution failed during comply controller dispatch', {
                    error_type: err instanceof Error ? err.name : typeof err,
                  });
                  return reject(adcpError('SERVICE_UNAVAILABLE', { message: 'Account resolution failed' }));
                }
              }
              resolvedAccount = assertResolvedAccountMatchesRef(
                platform.accounts.resolution,
                accountRef,
                resolvedAccount,
                fwLogger,
                implicitIdentityPolicy,
                extra?.servedAdcpVersion
              );

              // Record the resolved account's explicit mode (if any). Used by the
              // env-fallback fail-closed guard below.
              recordResolvedAccountMode(resolvedAccount);

              const accountIsSandbox = resolvedAccount != null && isSandboxOrMockAccount(resolvedAccount);
              // Spec-defined fallback for the unresolved-account path: read
              // `sandbox: true` off the wire `AccountReference` (per
              // `core/account-ref.json`). Only consulted when the resolver
              // returned `null` — if the resolver names the account, the
              // resolver wins. The buyer's wire claim never overrides a
              // resolved live account.
              //
              // The fallback uses the original accountRef and is scoped to refs
              // that name no account. A buyer who named an account and had it
              // refused by the resolver must not
              // re-admit themselves by asserting `sandbox: true` alongside it.
              // Fail-closed resolvers (`createDerivedAccountStore` and any
              // verified `'derived'` store) make `resolvedAccount == null`
              // reachable on demand — without this scoping, naming another
              // tenant's account id plus `sandbox: true` would admit the
              // controller with no framework account authority attached.
              const refSandbox =
                (accountRef as { sandbox?: unknown } | undefined)?.sandbox === true &&
                refAccountId(accountRef) === undefined;
              const envSandbox = process.env.ADCP_SANDBOX === '1';

              const wouldAdmitOnlyViaEnv = envSandbox && !accountIsSandbox && !(resolvedAccount == null && refSandbox);

              // Fail-closed guard on the env fallback. If the env var is the only
              // signal that would admit AND this process has ever resolved an
              // explicit `mode: 'live'` account from the resolver, the env is
              // misconfigured. Refuse loudly so operators notice, instead of
              // silently downgrading the gate for live principals.
              if (wouldAdmitOnlyViaEnv && hasObservedLiveMode()) {
                throw new Error(
                  'comply_test_controller: ADCP_SANDBOX=1 is set but this process has resolved at least one ' +
                    'live-mode account from platform.accounts.resolve. Remove ADCP_SANDBOX from your prod ' +
                    'environment; gate the controller via mode: "sandbox" on resolved sandbox accounts instead. ' +
                    'See docs/proposals/lifecycle-state-and-sandbox-authority.md.'
                );
              }

              const allowed = accountIsSandbox || (resolvedAccount == null && refSandbox) || envSandbox;

              if (!allowed) {
                // Refuse with the standard AdCP permission code once the
                // sandbox/mock principal can see the controller but the target
                // account is live or unresolved. Live principals never reach
                // this branch: they get MCP method-not-found above.
                const requestContext = cappedComplyEcho((input as { context?: unknown }).context);
                const requestExt = cappedComplyEcho((input as { ext?: unknown }).ext);
                const response = adcpError('PERMISSION_DENIED', {
                  message:
                    'comply_test_controller requires a sandbox or mock target account; ' +
                    'resolved target account is live or unresolved.',
                  recovery: 'terminal',
                  details: {
                    scope: 'sandbox-gate',
                    tool: 'comply_test_controller',
                    reason: 'sandbox-or-mock-required',
                  },
                });
                if (requestContext !== undefined || requestExt !== undefined) {
                  const structured = response.structuredContent as Record<string, unknown>;
                  if (requestContext !== undefined) structured['context'] = requestContext;
                  if (requestExt !== undefined) structured['ext'] = requestExt;
                  response.content = [{ type: 'text', text: JSON.stringify(structured) }];
                }
                // Finished like every other framework rejection: envelope
                // status and the served release (adcp-client#3769).
                return reject(response);
              }

              const controllerParams =
                input.params !== null && typeof input.params === 'object'
                  ? (input.params as { task_id?: unknown })
                  : undefined;
              const controllerTaskId = controllerParams?.task_id;
              const taskLookupParams =
                input.scenario === 'force_task_completion' &&
                typeof controllerTaskId === 'string' &&
                controllerTaskId.length > 0 &&
                controllerTaskId.length <= 255
                  ? { task_id: controllerTaskId }
                  : undefined;
              let sessionKey: string | undefined;
              if (opts.resolveSessionKey !== undefined && resolvedAccount !== null && taskLookupParams !== undefined) {
                try {
                  sessionKey = await opts.resolveSessionKey(
                    withImmutableServedAdcpVersion(
                      {
                        // Resolve exactly the scope the framework's tasks/get path
                        // would authorize for this task-oriented controller action.
                        toolName: 'tasks_get' as AdcpServerToolName,
                        params: taskLookupParams,
                        account: resolvedAccount,
                        ...(agent !== undefined && { agent }),
                      },
                      extra?.servedAdcpVersion
                    )
                  );
                } catch (err) {
                  fwLogger.warn?.('Session key resolution failed during comply controller dispatch', {
                    error: redactCredentialPatterns(err instanceof Error ? err.message : String(err)),
                  });
                  return reject(
                    adcpError('SERVICE_UNAVAILABLE', {
                      message: 'Session key resolution failed',
                      recovery: 'transient',
                    })
                  );
                }
              }

              let taskScope: Readonly<TaskRegistryScope> | undefined;
              if (resolvedAccount !== null) {
                const ownerCtx: HandlerContext<Account> = withImmutableServedAdcpVersion(
                  {
                    store: {} as HandlerContext<Account>['store'],
                    account: resolvedAccount,
                    ...(extra?.authInfo !== undefined && { authInfo: extra.authInfo }),
                    ...(agent !== undefined && { agent }),
                    ...(sessionKey !== undefined && { sessionKey }),
                  },
                  extra?.servedAdcpVersion
                );
                taskScope = Object.freeze({
                  accountId: resolvedAccount.id,
                  ownerScope: taskOwnerScopeFor(ownerCtx, resolvedAccount.id),
                  ...(taskRegistry.registryId !== undefined && { registryId: taskRegistry.registryId }),
                });
              }

              return _handleComplyControllerWithResolvedAuthority(controller, input, {
                ...(resolvedAccount !== null && { account: resolvedAccount }),
                ...(agent !== undefined && { agent }),
                ...(extra?.authInfo !== undefined && { authInfo: extra.authInfo }),
                ...(taskScope !== undefined && { taskScope }),
              });
            }
          );
        }) as Parameters<typeof mcp.registerTool>[2]
      );
      validateToolInputAtAdcpLayer(mcp, controller.toolDefinition.name, registeredController);

      const wrappedToolsCall = wrapSdkRequestHandler(mcp, 'tools/call', async (orig, req, extra) => {
        const params = (req.params ?? {}) as { name?: unknown; arguments?: unknown };
        if (params.name === 'comply_test_controller') {
          const input =
            params.arguments != null && typeof params.arguments === 'object'
              ? (params.arguments as Readonly<Record<string, unknown>>)
              : undefined;
          if (!(await resolveComplyControllerVisible(extra as McpExtra, 'comply_test_controller', input))) {
            throw new McpError(ErrorCode.MethodNotFound, 'Method not found');
          }
        }
        return orig(req, extra);
      });
      if (!wrappedToolsCall) {
        throw new Error(
          'createAdcpServerFromPlatform: failed to wrap MCP tools/call for comply_test_controller visibility. ' +
            'The MCP SDK request-handler internals may have changed.'
        );
      }

      const wrappedToolsList = wrapSdkRequestHandler(mcp, 'tools/list', async (orig, req, extra) => {
        const response = await orig(req, extra);
        const input =
          req.params != null && typeof req.params === 'object'
            ? (req.params as Readonly<Record<string, unknown>>)
            : undefined;
        if (await resolveComplyControllerVisible(extra as McpExtra, undefined, input)) return response;
        if (response == null || typeof response !== 'object') return response;
        const tools = (response as { tools?: unknown }).tools;
        if (!Array.isArray(tools)) return response;
        return {
          ...(response as Record<string, unknown>),
          tools: tools.filter(tool => (tool as { name?: unknown } | null)?.name !== 'comply_test_controller'),
        };
      });
      if (!wrappedToolsList) {
        throw new Error(
          'createAdcpServerFromPlatform: failed to wrap MCP tools/list for comply_test_controller visibility. ' +
            'The MCP SDK request-handler internals may have changed.'
        );
      }
    }
  }

  return Object.assign(server, {
    getTaskState: async <TResult = unknown>(
      taskId: string,
      scope: TaskRegistryScope
    ): Promise<TaskRecord<TResult> | null> => {
      const record = await taskRegistry.getTask<TResult>(taskId, scope);
      return record && taskRecordMatchesScope(record, scope) ? record : null;
    },
    awaitTask: (taskId: string, scope: TaskRegistryScope): Promise<void> => taskRegistry.awaitTask(taskId, scope),
    awaitTaskUnsafe: (taskId: string): Promise<void> => taskRegistry._awaitTaskUnsafe(taskId),
    statusChange: statusChangeBus,
  });
}

// ---------------------------------------------------------------------------
// `tasks_get` polling tool — buyer-facing wire path for HITL task lifecycle
// ---------------------------------------------------------------------------

/**
 * Custom tool exposing a scoped `taskRegistry.getTask(taskId, scope)` over the wire so
 * buyer agents can poll HITL task state. Snake-case `tasks_get` (MCP tool
 * names disallow `/`) approximates the spec's `tasks/get` method.
 *
 * Native MCP `tasks/get` integration via the SDK's experimental
 * `registerToolTask` path lands in v6.1 — that registers HITL tools
 * (`create_media_buy`, `sync_creatives`) as MCP task tools and the SDK
 * handles the protocol-level `tasks/get` natively. Until then, this
 * custom tool is the buyer-facing polling surface.
 *
 * **Tenant scoping.** The handler resolves both the trusted account and
 * authenticated owner scope before the registry read. Postgres-backed
 * deployments additionally isolate each server/tenant through the registry
 * namespace configured by `taskRegistryNamespace`.
 */
function buildTasksGetTool<P extends DecisioningPlatform<any, any>>(
  platform: P,
  taskRegistry: TaskRegistry,
  agentRegistry: BuyerAgentRegistry | undefined,
  logger: AdcpLogger,
  resolveSessionKey: AdcpServerConfig<Account>['resolveSessionKey'] | undefined,
  credentialPolicy: CredentialPolicy | undefined,
  implicitIdentityPolicy: ImplicitIdentityPolicy,
  serverAdcpVersion: string
) {
  const credentialPolicyPatterns =
    credentialPolicy === undefined || typeof credentialPolicy === 'string' ? undefined : credentialPolicy.patterns;
  const credentialPolicyError = (
    args: Record<string, unknown>,
    extra: { authInfo?: ResolvedAuthInfo; servedAdcpVersion?: string } | undefined
  ): AdcpErrorResponse | undefined => {
    if (credentialPolicy === undefined) return undefined;
    const effectivePolicy = resolveCredentialPolicyForTool(credentialPolicy, 'tasks_get');
    if (effectivePolicy !== 'lax') {
      const hits = scanArgsForCredentials(args, credentialPolicyPatterns);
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
      extra?.authInfo?.extra !== null &&
      extra?.authInfo?.extra !== undefined &&
      typeof extra.authInfo.extra === 'object'
    ) {
      const authInfoHits = scanArgsForCredentials(extra.authInfo.extra, credentialPolicyPatterns);
      if (authInfoHits.length > 0) {
        try {
          logger.warn?.('credentialPolicy: authInfo.extra carries credential-shaped keys', {
            tool: 'tasks_get',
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

  const inputShape = {
    // Cap task_id length: framework-issued task ids are
    // `task_<UUIDv4>` = 41 chars. Cap at 128 so a malicious buyer can't
    // hand us megabytes of string for a parameterized read query.
    task_id: z
      .string()
      .min(1)
      .max(128)
      .describe('Task identifier returned in the submitted envelope of a HITL tool call.'),
    // Full canonical `AccountReference` per `core/account-ref.json`:
    // `oneOf({ account_id }, { brand, operator, sandbox? })`. Modeled as
    // a single object with all four fields optional so either arm
    // passes; the resolver narrows on shape at dispatch. `brand` content
    // is `unknown()` because the inner `brand-ref.json` shape is itself
    // a oneOf and the resolver validates it. Top-level `.strict()`
    // blocks unknown keys at the framework boundary.
    account: z
      .object({
        account_id: z.string().min(1).optional(),
        brand: z.unknown().optional(),
        operator: z.string().optional(),
        sandbox: z.boolean().optional(),
      })
      .strict()
      .optional()
      .describe(
        'Optional account reference for tenant scoping. Either AccountReference arm is accepted: ' +
          '`{account_id}` for explicit accounts or `{brand, operator, sandbox?}` for implicit accounts.'
      ),
    include_result: z
      .boolean()
      .optional()
      .describe('Include a canonical terminal artifact for completed, failed, or rejected tasks.'),
    adcp_version: z.string().optional().describe('Requested AdCP release for response negotiation.'),
    adcp_major_version: z.number().int().optional().describe('Requested AdCP major version.'),
  };
  return {
    description:
      'Call this when you receive `{ status: "submitted", task_id }` from create_media_buy ' +
      'or sync_creatives — pass the same `task_id` plus your `account` to retrieve the ' +
      'terminal lifecycle state. Returns the spec-flat tasks-get-response shape ' +
      '(`status`, `result` on completed, `error: { code, message }` on failed). ' +
      "Snake-case substitute for the spec's `tasks/get` method (MCP tool names disallow " +
      '`/`); native MCP method dispatch lands in v6.1. Webhook delivery is the push-based ' +
      'alternative when the buyer set `push_notification_config` on the original request.',
    title: 'Get Task State',
    inputSchema: inputShape,
    annotations: { readOnlyHint: true },
    // Handler receives the MCP RequestHandlerExtra as second arg — carries
    // the caller's `authInfo` extracted by `serve({ authenticate })`. Thread
    // it through `accounts.resolve(ref, ctx)` so adopters' `'explicit'`-mode
    // resolvers can authorize the resolution against the principal — without
    // this, an attacker passing `{ account: { account_id: 'tenant_B' } }`
    // gets tenant B's account back from a naive `findById(ref.account_id)`
    // resolver and reads tenant B's task. Same threading as the regular
    // `resolveAccount` dispatch flow in `create-adcp-server.ts:2380-2398`.
    handler: async (
      args: {
        task_id: string;
        account?: { account_id?: string };
        include_result?: boolean;
        adcp_version?: string;
        adcp_major_version?: number;
      },
      extra: { authInfo?: ResolvedAuthInfo; readonly servedAdcpVersion?: string }
    ) => {
      const policyError = credentialPolicyError(args as Record<string, unknown>, extra);
      if (policyError) return policyError;
      const ref = args.account;
      if (extra?.authInfo) {
        const inboundCredential = extra.authInfo.extra?.credential;
        if (inboundCredential !== undefined && extra.authInfo.credential === undefined) {
          extra.authInfo.credential = inboundCredential as ResolvedAuthInfo['credential'];
        }
      }
      // Resolve the buyer agent (when an `agentRegistry` is configured) so
      // adopters' `accounts.resolve` impl sees `ctx.agent` — same contract as
      // every other AccountStore method. Bypasses the dispatcher's
      // resolution-and-status-enforcement seam at
      // `create-adcp-server.ts:2748-2832` deliberately:
      //
      //   - **Status enforcement is intentionally skipped on tasks_get
      //     polls.** A buyer agent suspended AFTER kicking off an HITL task
      //     must still be able to learn the task's terminal state — refusing
      //     the poll would strand work with no visibility. Hard-cutoff
      //     sellers implement that policy inside their `accounts.resolve`
      //     or downstream by reading `ctx.agent.status` themselves.
      //   - **Registry failures are surfaced as SERVICE_UNAVAILABLE.** The
      //     task owner scope may have been persisted as `agent:${agent_url}`;
      //     falling back to credential/session/account scope on a transient
      //     registry outage would turn a valid task into a false 404.
      let agent: BuyerAgent | undefined;
      if (agentRegistry !== undefined) {
        try {
          const resolved = await agentRegistry.resolve({
            ...(extra?.authInfo?.credential !== undefined && { credential: extra.authInfo.credential }),
            ...(extra?.authInfo?.extra !== undefined && { extra: extra.authInfo.extra }),
            input: args,
          });
          if (resolved != null) {
            // Mirror the dispatcher's freeze contract: lock the resolved
            // record (and `billing_capabilities` Set if present) so adopter
            // code cannot mutate shared registry state across requests.
            // See `create-adcp-server.ts:2762-2779` for the full rationale.
            if (!Object.isFrozen(resolved)) {
              if (resolved.billing_capabilities instanceof Set) {
                Object.freeze(resolved.billing_capabilities);
              }
              Object.freeze(resolved);
            }
            agent = resolved;
          }
        } catch (err) {
          logger.error?.('Buyer-agent registry resolution failed during tasks_get poll', {
            error: err instanceof Error ? err.message : String(err),
          });
          return adcpError('SERVICE_UNAVAILABLE', {
            message: 'Buyer-agent registry resolution failed',
          });
        }
      }
      const resolveCtx = withImmutableServedAdcpVersion(
        {
          ...(extra?.authInfo !== undefined && { authInfo: extra.authInfo }),
          toolName: 'tasks_get',
          ...(agent !== undefined && { agent }),
        },
        extra?.servedAdcpVersion
      );
      let resolvedAccountId: string | undefined;
      let resolvedAccount: Account | undefined;
      if (ref) {
        enforceAccountRefShapeForResolution(platform.accounts.resolution, ref as AccountReference);
        try {
          const resolved = assertResolvedAccountMatchesRef(
            platform.accounts.resolution,
            ref as AccountReference,
            await platform.accounts.resolve(ref as AccountReference, resolveCtx),
            logger,
            implicitIdentityPolicy,
            extra?.servedAdcpVersion
          );
          if (resolved) {
            resolvedAccountId = resolved.id;
            resolvedAccount = resolved;
          }
        } catch (err) {
          if (err instanceof AdcpError) {
            // Typed adopter/framework errors carry their own buyer-facing
            // verdict — `AUTH_REQUIRED` from a credential-gated store is the
            // common one. Mapping those to SERVICE_UNAVAILABLE told an
            // unauthenticated poller "server problem" instead of
            // "authenticate", which is what the main dispatcher does.
            throw err;
          }
          if (!(err instanceof AccountNotFoundError)) {
            logger.error?.('Account resolution failed during tasks_get poll', {
              error: err instanceof Error ? err.message : String(err),
            });
            return adcpError('SERVICE_UNAVAILABLE', { message: 'Account resolution failed' });
          }
        }
        if (!resolvedAccountId) {
          const suggestion = accountNotFoundSuggestion(platform.accounts.resolution);
          return adcpError('ACCOUNT_NOT_FOUND', {
            message: 'The specified account does not exist',
            field: 'account',
            ...(suggestion !== undefined && { suggestion }),
          });
        }
      } else {
        try {
          const resolved = await platform.accounts.resolve(undefined, resolveCtx);
          if (resolved) {
            resolvedAccountId = resolved.id;
            resolvedAccount = resolved;
          }
        } catch (err) {
          if (err instanceof AdcpError && err.code === 'ACCOUNT_NOT_FOUND') {
            const missing = missingAccountError('tasks_get', platform.accounts.resolution);
            return adcpError(missing.code, {
              message: missing.message,
              recovery: missing.recovery,
              field: missing.field,
              suggestion: missing.suggestion,
            });
          }
          if (!(err instanceof AccountNotFoundError)) {
            logger.error?.('Auth-derived account resolution failed during tasks_get poll', {
              error: err instanceof Error ? err.message : String(err),
            });
            return adcpError('SERVICE_UNAVAILABLE', { message: 'Account resolution failed' });
          }
        }
      }
      let sessionKey: string | undefined;
      if (resolveSessionKey !== undefined) {
        try {
          sessionKey = await resolveSessionKey(
            withImmutableServedAdcpVersion(
              {
                toolName: 'tasks_get' as AdcpServerToolName,
                params: args,
                ...(resolvedAccount !== undefined && { account: resolvedAccount }),
                ...(agent !== undefined && { agent }),
              },
              extra?.servedAdcpVersion
            )
          );
        } catch (err) {
          logger.error?.('Session key resolution failed during tasks_get poll', {
            error: err instanceof Error ? err.message : String(err),
          });
          return adcpError('SERVICE_UNAVAILABLE', {
            message: 'Session key resolution failed',
          });
        }
      }

      if (resolvedAccountId === undefined) {
        const missing = missingAccountError('tasks_get', platform.accounts.resolution);
        return adcpError(missing.code, {
          message: missing.message,
          recovery: missing.recovery,
          field: missing.field,
          suggestion: missing.suggestion,
        });
      }
      const ownerCtx: HandlerContext<Account> = withImmutableServedAdcpVersion(
        {
          store: {} as HandlerContext<Account>['store'],
          ...(extra?.authInfo !== undefined && { authInfo: extra.authInfo }),
          ...(agent !== undefined && { agent }),
          ...(sessionKey !== undefined && { sessionKey }),
          account: resolvedAccount ?? ({ id: resolvedAccountId } as Account),
        },
        extra?.servedAdcpVersion
      );
      const expectedOwnerScope = taskOwnerScopeFor(ownerCtx, resolvedAccountId);

      let record;
      try {
        record = await taskRegistry.getTask(args.task_id, {
          accountId: resolvedAccountId,
          ownerScope: expectedOwnerScope,
        });
      } catch (err) {
        logger.error?.('Task registry read failed during tasks_get poll', {
          error: err instanceof Error ? err.message : String(err),
        });
        return adcpError('SERVICE_UNAVAILABLE', { message: 'Task registry read failed' });
      }
      if (record == null) {
        return adcpError('REFERENCE_NOT_FOUND', {
          message: `Task ${args.task_id} not found`,
          field: 'task_id',
        });
      }
      if (
        !taskRecordMatchesScope(record, {
          accountId: resolvedAccountId,
          ownerScope: expectedOwnerScope,
        })
      ) {
        return adcpError('REFERENCE_NOT_FOUND', {
          message: `Task ${args.task_id} not found`,
          field: 'task_id',
        });
      }
      // Spec shape: `tasks-get-response.json` requires task_id, task_type,
      // status, created_at, updated_at, protocol. Optional: progress/message
      // (live work), completed_at (terminal states), error (failed tasks —
      // top-level, NOT inside result), result (success-arm body for completed
      // tasks), has_webhook (whether buyer wired push_notification_config).
      const payload: Record<string, unknown> = {
        task_id: record.taskId,
        task_type: record.tool,
        status: record.status,
        protocol: protocolForTool(record.tool),
        has_webhook: record.hasWebhook === true,
        created_at: record.createdAt,
        updated_at: record.updatedAt,
      };
      // Terminal states get `completed_at` per spec (covers completed,
      // failed, rejected, canceled). The framework writes terminal-state transitions
      // by stamping `updated_at`, so the two coincide today.
      if (
        record.status === 'completed' ||
        record.status === 'failed' ||
        record.status === 'rejected' ||
        record.status === 'canceled'
      ) {
        payload.completed_at = record.updatedAt;
      }
      if (record.statusMessage) payload.message = record.statusMessage;
      if (record.progress !== undefined) {
        try {
          payload.progress = sanitizeTaskProgressForStorage(record.progress);
        } catch {
          // Legacy/custom registries may contain progress written before the
          // current validation and secret-stripping boundary existed. Omit
          // malformed or oversized data rather than exposing it or failing
          // an otherwise valid scoped lifecycle poll.
          logger.warn?.('Omitting unsafe stored task progress during tasks_get poll');
        }
      }
      if (record.ext !== undefined) payload.ext = record.ext;
      if (
        args.include_result === true &&
        (record.status === 'completed' || record.status === 'failed' || record.status === 'rejected') &&
        record.result !== undefined
      ) {
        const sanitized = _sanitizeStoredTaskResultForWire(record.result, {
          taskId: record.taskId,
          accountId: resolvedAccountId,
          ownerScope: expectedOwnerScope,
          ...(taskRegistry.registryId !== undefined && { registryId: taskRegistry.registryId }),
        });
        // Stored rows carry whichever platform identifier name the seller
        // wrote. Give them the names the server's release defines; an older
        // reader's projection converts them again (AdCP 3.3).
        const result = toolHasPlatformIdRows(record.tool)
          ? projectPlatformIdsForRelease(sanitized, serverAdcpVersion)
          : sanitized;
        if (result !== undefined) payload.result = result;
        else logger.warn?.('Omitting unsafe stored task result during tasks_get poll');
      }
      if (record.status === 'failed' && record.error) {
        // Spec shape: top-level `error: { code, message, details? }` —
        // matches `tasks-get-response.json`'s required `code` + `message`
        // shape with optional `details` carrying a flattened structured-error
        // tail (`recovery`, `field`, `suggestion`, `retry_after`) plus safe
        // adopter-supplied detail fields.
        const { code, message, details: safeDetails, ...tail } = sanitizeStructuredAdcpError(record.error);
        const details =
          safeDetails !== null &&
          safeDetails !== undefined &&
          typeof safeDetails === 'object' &&
          !Array.isArray(safeDetails)
            ? { ...tail, ...(safeDetails as Record<string, unknown>) }
            : safeDetails !== undefined
              ? { ...tail, details: safeDetails }
              : tail;
        payload.error = {
          code,
          message,
          ...(Object.keys(details).length > 0 && { details }),
        };
      }
      return noteStoredTaskResult(
        {
          content: [{ type: 'text' as const, text: `Task ${record.taskId} status: ${record.status}` }],
          structuredContent: payload,
        },
        record.result
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Handler merge — incremental migration seam
// ---------------------------------------------------------------------------

/**
 * Merge adopter-supplied custom handlers with platform-derived handlers.
 * Platform-derived wins per-key when both define the same handler; adopter
 * handlers fill any gaps. Returns `undefined` when neither side has any
 * handlers (so the framework knows the domain is unrouted and can omit it
 * from `tools/list`).
 *
 * Used to bridge the gap between v6 specialism interfaces (which model the
 * stable v1.0 surface) and adopter codebases that need to dispatch
 * tools the platform shape doesn't cover yet (getMediaBuys,
 * listCreativeFormats, providePerformanceFeedback, reportUsage,
 * sync_event_sources, log_event, content-standards CRUD, etc.).
 *
 * **Collision detection.** When a custom-supplied handler would be
 * shadowed by a platform-derived one (i.e., the framework added native
 * coverage for a tool the adopter previously filled via the merge seam),
 * the resolver logs a warning by default. Tells adopters to migrate the
 * custom logic into the platform method. Adopters who genuinely want
 * the custom logic to win can pass `mergeSeam: 'silent'` to skip the
 * warning, `'strict'` to throw a `PlatformConfigError`, or `'log-once'`
 * to suppress duplicate warnings across multiple server constructions
 * in the same process (multi-tenant deployments, hot-reload dev).
 */
type MergeSeamMode = 'warn' | 'log-once' | 'silent' | 'strict';

// Module-level dedupe set for `'log-once'` mode. Keyed on
// `${domain}|${sortedColliders}` so two constructions hitting the same
// collision pattern only log once across the lifetime of the process.
// Cleared via `_resetMergeSeamDedupe()` in tests.
const mergeSeamLoggedKeys = new Set<string>();

/** @internal — reset the log-once dedupe set. Tests only. */
export function _resetMergeSeamDedupe(): void {
  mergeSeamLoggedKeys.clear();
}

function mergeHandlers<T extends object>(
  custom: T | undefined,
  platform: T | undefined,
  domain: string,
  opts: { mode: MergeSeamMode; logger: AdcpLogger },
  // Keys the caller composes into a single routed handler instead of letting
  // one side shadow the other. They are not a migration-seam collision, so
  // strict mode must not reject them.
  composedKeys: ReadonlySet<string> = new Set()
): T | undefined {
  if (!custom && !platform) return undefined;
  if (!custom) return platform;
  if (!platform) return custom;

  if (opts.mode !== 'silent') {
    const collisions: string[] = [];
    for (const key of Object.keys(platform)) {
      if (composedKeys.has(key)) continue;
      if (key in (custom as Record<string, unknown>)) collisions.push(key);
    }
    if (collisions.length > 0) {
      // Sort for stable dedupe key — same collision set logs the same key
      // regardless of declaration order across constructions.
      const dedupeKey = `${domain}|${[...collisions].sort().join(',')}`;
      const shouldLog = opts.mode !== 'log-once' || !mergeSeamLoggedKeys.has(dedupeKey);

      const message =
        `[adcp/decisioning] opts.legacyHandlers.${domain}.{${collisions.join(', ')}} ` +
        `${collisions.length === 1 ? 'is' : 'are'} shadowed by platform-derived handlers. ` +
        `The merge seam is for tools the platform doesn't model yet — once a tool has a native ` +
        `platform method, move the logic there and remove the opts override.`;

      if (opts.mode === 'strict') {
        throw new PlatformConfigError(message);
      }
      if (shouldLog) {
        opts.logger.warn(message);
        if (opts.mode === 'log-once') mergeSeamLoggedKeys.add(dedupeKey);
      }
    }
  }

  return { ...custom, ...platform };
}

/**
 * Native media-buy methods operate on the canonical platform surface, while
 * the explicitly named `legacyHandlers` surface is the adopter's raw-wire
 * compatibility escape hatch. For the three lifecycle methods that can echo
 * package selectors, route an actually negotiated legacy request to that raw
 * handler when both implementations are present. Canonical requests continue
 * to use the native platform method, and strict merge-seam collision checking
 * remains unchanged.
 */
function mergeMediaBuyHandlers(
  custom: MediaBuyHandlers<Account> | undefined,
  platform: MediaBuyHandlers<Account> | undefined,
  domain: string,
  opts: { mode: MergeSeamMode; logger: AdcpLogger },
  fallbackWireMode: 'canonical' | 'legacy',
  platformServesCumulativeDelivery: boolean
): MediaBuyHandlers<Account> | undefined {
  // Decide the composition first so collision enforcement can see it: a
  // reporting-only platform contributes `getMediaBuyDelivery` solely for exact
  // revision reads, which is a deliberate split of one tool across two owners
  // rather than an un-migrated override for strict mode to reject.
  const composesDelivery =
    !platformServesCumulativeDelivery &&
    typeof custom?.getMediaBuyDelivery === 'function' &&
    typeof platform?.getMediaBuyDelivery === 'function';
  const merged = mergeHandlers(
    custom,
    platform,
    domain,
    opts,
    composesDelivery ? new Set(['getMediaBuyDelivery']) : undefined
  );
  if (!custom || !platform || !merged) return merged;

  const routed = { ...merged } as Record<string, unknown>;
  // Installing reporting makes the platform emit `getMediaBuyDelivery` purely to
  // serve exact revision reads. On a reporting-only platform that key would
  // otherwise shadow an adopter's still-current cumulative handler and answer
  // UNSUPPORTED_FEATURE, so route unbound reads back to the adopter. The custom
  // handler keeps receiving the raw HandlerContext it is written against.
  const customDelivery = custom.getMediaBuyDelivery;
  const platformDelivery = platform.getMediaBuyDelivery;
  if (composesDelivery && typeof customDelivery === 'function' && typeof platformDelivery === 'function') {
    routed.getMediaBuyDelivery = (...args: unknown[]) => {
      const revisionId = (args[0] as { reporting_revision_id?: unknown } | undefined)?.reporting_revision_id;
      const exactRevisionRead = typeof revisionId === 'string' && revisionId.length > 0;
      return exactRevisionRead
        ? Reflect.apply(platformDelivery, platform, args)
        : Reflect.apply(customDelivery, custom, args);
    };
  }
  for (const key of ['createMediaBuy', 'updateMediaBuy', 'getMediaBuys'] as const) {
    const customHandler = (custom as Record<string, unknown>)[key];
    const platformHandler = (platform as Record<string, unknown>)[key];
    if (typeof customHandler !== 'function' || typeof platformHandler !== 'function') continue;
    routed[key] = (...args: unknown[]) => {
      const ctx = args[1] as HandlerContext<Account> | undefined;
      if (ctx && creativeWireModeForRequest(ctx, fallbackWireMode, args[0]) === 'legacy') {
        return Reflect.apply(customHandler, custom, args);
      }
      return Reflect.apply(platformHandler, platform, args);
    };
  }
  return routed as MediaBuyHandlers<Account>;
}

// ---------------------------------------------------------------------------
// Observability hook plumbing
// ---------------------------------------------------------------------------

/**
 * Fire an observability callback with throw-safe semantics — both sync
 * throws AND rejected promises are caught + logged so a buggy span/metric
 * callback never breaks dispatch. The framework does NOT await the
 * callback; if you need async tracer work, do it inside the callback and
 * the framework will not hold the dispatch path waiting for it.
 */
/**
 * Derive scenario names from a wired `ComplyControllerConfig` adapter
 * set. Each adapter slot maps to one wire scenario name. Order is
 * stable (force → simulate) so adopter wire-fixture snapshots don't
 * churn between releases. Used by the projection seam to populate
 * `get_adcp_capabilities.compliance_testing.scenarios` when the adopter
 * doesn't supply an explicit subset.
 *
 * `list_scenarios` itself is implicit and is not advertised.
 */
function deriveScenariosFromAdapters(
  cfg: ComplyControllerConfig
): NonNullable<NonNullable<GetAdCPCapabilitiesResponse['compliance_testing']>['scenarios']> {
  const out: Array<NonNullable<NonNullable<GetAdCPCapabilitiesResponse['compliance_testing']>['scenarios']>[number]> =
    [];
  if (cfg.force?.creative_status) out.push('force_creative_status');
  if (cfg.force?.account_status) out.push('force_account_status');
  if (cfg.force?.media_buy_status) out.push('force_media_buy_status');
  if (cfg.force?.session_status) out.push('force_session_status');
  if (cfg.force?.create_media_buy_arm) out.push('force_create_media_buy_arm');
  if (cfg.force?.task_completion) out.push('force_task_completion');
  if (cfg.force?.creative_purge) out.push('force_creative_purge');
  if (cfg.simulate?.delivery) out.push('simulate_delivery');
  if (cfg.simulate?.budget_spend) out.push('simulate_budget_spend');
  if (cfg.seed?.account) out.push('seed_account');
  if (cfg.seed?.product) out.push('seed_product');
  if (cfg.seed?.pricing_option) out.push('seed_pricing_option');
  if (cfg.seed?.creative) out.push('seed_creative');
  if (cfg.seed?.plan) out.push('seed_plan');
  if (cfg.seed?.media_buy) out.push('seed_media_buy');
  if (cfg.seed?.creative_format) out.push('seed_creative_format');
  if (cfg.seed?.measurement_catalog) out.push('seed_measurement_catalog');
  if (cfg.queryUpstreamTraffic) out.push('query_upstream_traffic');
  if (cfg.queryProvenanceAuditObservations) out.push('query_provenance_audit_observations');
  if (cfg.force?.upstream_unavailable) out.push('force_upstream_unavailable');
  if (cfg.reportingSubscriptionProbe) out.push('reporting_subscription_probe');
  if (cfg.resetState) out.push('reset_state' as (typeof out)[number]);
  return out;
}

function safeFire<T>(fn: ((arg: T) => unknown) | undefined, arg: T, hookName: string, logger: AdcpLogger): void {
  if (!fn) return;
  let result: unknown;
  try {
    result = fn(arg);
  } catch (err) {
    logger.warn(
      `[adcp/decisioning] observability hook ${hookName} threw — telemetry callbacks must never throw. ` +
        `Error: ${err instanceof Error ? err.message : String(err)}`
    );
    return;
  }
  // Catch rejected promises from accidentally-async callbacks. Without
  // this an `async () => { throw ... }` hook would surface as
  // UnhandledPromiseRejection and on `--unhandled-rejections=strict`
  // would crash the process. `Promise.resolve()` coerces both real
  // promises and user-land thenables (a thenable returning sync values
  // is wrapped, a true Promise is returned as-is) — safer than the
  // duck-typed `typeof .catch === 'function'` check.
  if (result !== undefined && result !== null) {
    Promise.resolve(result).catch((err: unknown) => {
      logger.warn(
        `[adcp/decisioning] observability hook ${hookName} returned a rejected promise — ` +
          `telemetry callbacks must never reject. ` +
          `Error: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }
}

/**
 * Wrap a `StatusChangeBus` so every publish fires `onStatusChangePublish`
 * after the underlying bus persists the event. Subscribers + recent-buffer
 * pass through; only the publish side is observed.
 */
function wrapBusWithObservability(bus: StatusChangeBus, observability: DecisioningObservabilityHooks): StatusChangeBus {
  return {
    publish<TPayload>(eventOpts: PublishStatusChangeOpts<TPayload>): void {
      bus.publish(eventOpts);
      if (observability.onStatusChangePublish) {
        try {
          observability.onStatusChangePublish({
            accountId: eventOpts.account_id,
            resourceType: eventOpts.resource_type,
            resourceId: eventOpts.resource_id,
          });
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn(
            `[adcp/decisioning] observability hook onStatusChangePublish threw: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    },
    subscribe: bus.subscribe.bind(bus),
    recent: bus.recent.bind(bus),
  };
}

// ---------------------------------------------------------------------------
// Default task registry — gated by NODE_ENV
// ---------------------------------------------------------------------------

/**
 * Build the default in-memory task registry, gated by NODE_ENV.
 *
 * The in-memory registry loses task state on process restart — fine for
 * tests and local dev, NOT fine for production. Gate via allowlist:
 * `NODE_ENV` must be `'test'` or `'development'`, OR the operator must
 * explicitly opt in via `ADCP_DECISIONING_ALLOW_INMEMORY_TASKS=1`.
 *
 * Pattern follows `feedback_node_env_allowlist.md`: never compare
 * `=== 'production'` (production may unset NODE_ENV entirely); always
 * allowlist the safe modes.
 */
/**
 * Combined DDL for all framework persistence tables: idempotency cache,
 * ctx-metadata cache, and decisioning task registry. Run once per database
 * while provisioning a new database. It is bootstrap DDL, not an in-place
 * upgrade path for a populated legacy task registry.
 *
 * Use with the `pool` shortcut on `createAdcpServerFromPlatform`:
 *
 * ```ts
 * const pool = new Pool({ connectionString: process.env.DATABASE_URL });
 * const taskRegistryNamespace = 'tenant:my-agent';
 * await pool.query(getAllAdcpMigrations({ taskRegistryNamespace }));
 *
 * createAdcpServerFromPlatform(myPlatform, {
 *   name: '...', version: '...',
 *   pool,
 *   taskRegistryNamespace,
 * });
 * ```
 *
 * Adopters who don't use the `pool` shortcut should call the per-store
 * migration helpers (`getIdempotencyMigration`, `getCtxMetadataMigration`,
 * `getDecisioningTaskRegistryBootstrap`) only for the stores they wire.
 *
 * @public
 */
export function getAllAdcpMigrations(options: { taskRegistryNamespace: string }): string {
  if (!options) {
    throw new PlatformConfigError(
      'getAllAdcpMigrations requires { taskRegistryNamespace }; use a stable, trusted deployment or tenant namespace.'
    );
  }
  return [
    getIdempotencyMigration(),
    getCtxMetadataMigration(),
    getDecisioningTaskRegistryBootstrap({ namespace: options.taskRegistryNamespace }),
  ].join('\n\n');
}

function buildDefaultTaskRegistry(): TaskRegistry {
  const env = process.env.NODE_ENV;
  const safe = env === 'test' || env === 'development';
  const ack = process.env.ADCP_DECISIONING_ALLOW_INMEMORY_TASKS === '1';
  if (!safe && !ack) {
    throw new Error(
      'createAdcpServerFromPlatform: in-memory task registry refused outside ' +
        '{NODE_ENV=test, NODE_ENV=development}. Production deployments need a ' +
        'durable task registry — pick one of:\n' +
        '  1. (Recommended) Pass `taskRegistry: createPostgresTaskRegistry({ pool, namespace: tenantId })` ' +
        'to keep HITL tasks across restarts. See `@adcp/sdk/server` ' +
        'for `getDecisioningTaskRegistryBootstrap({ namespace })` on a new DB (use the scope-v1 operator upgrade for populated legacy tables).\n' +
        '  2. Pass `taskRegistry: createInMemoryTaskRegistry()` explicitly if you ' +
        'accept that in-flight tasks are lost on process restart. The explicit ' +
        'pass-in is the contract — saying "yes I want in-memory in production" ' +
        'in code is the right shape.\n' +
        '  3. ADCP_DECISIONING_ALLOW_INMEMORY_TASKS=1 env flag is the ops escape ' +
        'hatch (same effect as #2 but config-only); prefer #2 in adopter code.'
    );
  }
  return createInMemoryTaskRegistry();
}

// ---------------------------------------------------------------------------
// Sync vs HITL dispatch
// ---------------------------------------------------------------------------

type SubmittedEnvelope = {
  status: 'submitted';
  task_id: string;
  /** Adopter-supplied, vendor-namespaced extension (`TaskHandoffOptions.ext`). */
  ext?: Record<string, unknown>;
};

/**
 * Mid-request token refresh hook config (#1145 Gap 2). When `refresh.fn`
 * is defined and the platform method throws `AdcpError` with a
 * recovery-correctable auth code (`AUTH_REQUIRED` from 3.0.x sellers, or
 * `AUTH_MISSING` from 3.1+ sellers), `projectSync` refreshes the account's
 * token via the hook, mutates or creates `account.authInfo`, and retries the
 * platform method ONCE. `AUTH_INVALID` is terminal — credentials were
 * presented and rejected — so we deliberately do NOT refresh on it (auto-
 * retry against an SSO endpoint on a revoked token is the retry-storm
 * pattern adcp#3730 split the code to prevent). If the refresh hook itself
 * throws, projects to legacy-compatible `AUTH_REQUIRED` with
 * `recovery: 'correctable'` so existing buyers re-link via their UI flow.
 *
 * Parameterized over `TCtxMeta` (#1168) so adopters' refresh hooks see
 * typed `account.ctx_metadata` rather than `unknown`. Default `unknown`
 * preserves backward compat for call sites that don't thread the
 * adopter's metadata shape through.
 */
interface RefreshConfig<TCtxMeta = unknown> {
  account: Account<TCtxMeta>;
  fn?: (account: Account<TCtxMeta>, reason: 'auth_required') => Promise<{ token: string; expiresAt?: number }>;
}

function cloneAccountForRequest<TCtxMeta>(account: Account<TCtxMeta>): Account<TCtxMeta> {
  try {
    return structuredClone(account);
  } catch (cause) {
    const publicError = new AdcpError('CONFIGURATION_ERROR', {
      message: 'Resolved account is not safely cloneable for request-local auth refresh.',
      recovery: 'terminal',
    });
    (publicError as Error & { cause?: unknown }).cause = cause;
    throw publicError;
  }
}

/** Auth codes that signal "credentials missing, refresh and retry once." */
const REFRESHABLE_AUTH_CODES: ReadonlySet<string> = new Set(['AUTH_REQUIRED', 'AUTH_MISSING']);

/**
 * Run a platform method with reactive token refresh on missing-credential
 * auth codes (`AUTH_REQUIRED` on 3.0.x sellers, `AUTH_MISSING` on 3.1+).
 * Without a refresh fn (or no `refresh` at all) this passes the call
 * through. With one, catches the refreshable code, calls `refresh.fn`,
 * mutates or creates `account.authInfo` (including `expiresAt` when
 * returned), and retries the inner call exactly once.
 *
 * `AUTH_INVALID` is intentionally NOT refreshed — it's terminal by
 * spec (credentials presented and rejected); refreshing creates the
 * SSO retry-storm pattern adcp#3730 split the code to prevent.
 *
 * Failure modes:
 *   - Refresh hook throws → re-throw legacy-compatible `AUTH_REQUIRED` with
 *     `recovery: 'correctable'` so the buyer re-links via their UI.
 *   - Retried call throws a refreshable auth code again → bubble out
 *     (don't refresh a second time).
 */
async function runWithTokenRefresh<TCtxMeta, T>(
  fn: () => Promise<T>,
  refresh: RefreshConfig<TCtxMeta> | undefined
): Promise<T> {
  if (!refresh?.fn) return fn();
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof AdcpError) || !REFRESHABLE_AUTH_CODES.has(err.code)) {
      throw err;
    }
    let refreshed: { token: string; expiresAt?: number };
    try {
      refreshed = await refresh.fn(refresh.account, 'auth_required');
    } catch (cause) {
      // Refresh-fn exception text is intentionally NOT echoed on the wire
      // — upstream identity-provider error messages routinely embed
      // refresh-token prefixes, internal hostnames, OAuth provider error
      // codes, and stack-trace fragments. Adopters log details server-
      // side; the buyer gets a fixed message + correctable recovery
      // signaling they need to re-authorize.
      const publicError = new AdcpError('AUTH_REQUIRED', {
        message: 'Token refresh failed; re-authentication required',
        recovery: 'correctable',
      });
      (publicError as Error & { cause?: unknown }).cause = cause;
      throw publicError;
    }
    // `authInfo` became optional in #1286. A 3.1-native AUTH_MISSING can mean
    // the upstream request had no usable credential at all, so attach the
    // freshly minted OAuth-style token even when the resolver omitted
    // account.authInfo.
    const authInfo = refresh.account.authInfo ?? { kind: 'oauth' as const };
    authInfo.token = refreshed.token;
    if (refreshed.expiresAt !== undefined) {
      authInfo.expiresAt = refreshed.expiresAt;
    }
    refresh.account.authInfo = authInfo;
    return fn();
  }
}

/**
 * Project a sync platform call onto the wire dispatch shape. `AdcpError`
 * throws → wire `adcp_error` envelope; other thrown errors bubble to the
 * framework's `SERVICE_UNAVAILABLE` mapping.
 *
 * When `refresh` is provided and the call throws a refreshable auth code, the
 * framework calls `refresh.fn(refresh.account, 'auth_required')`, updates
 * `account.authInfo`, and retries the platform method once.
 */
async function projectSync<TResult, TWire, TCtxMeta = unknown>(
  fn: () => Promise<TResult>,
  mapResult: (r: TResult) => TWire,
  refresh?: RefreshConfig<TCtxMeta>
): Promise<TWire | AdcpErrorResponse> {
  try {
    const result = await runWithTokenRefresh(fn, refresh);
    if (_extractResponseSummaryEntry(result)) {
      throw new TypeError('withResponseSummary is supported only for synchronous getProducts results');
    }
    const wire = mapResult(result as TResult);
    // Single-chokepoint runtime strip: ctx_metadata MUST NEVER cross to the
    // buyer. Defense-in-depth (compile-time WireShape<T> + runtime walk).
    // Mutates `wire` in place — every handler builds a fresh response per
    // call so mutation is safe. Runs BEFORE the framework wraps in envelope
    // / caches in idempotency, so cached replays stay clean too.
    //
    // implementation_config strip: same pattern. Recipes ride on
    // Product.implementation_config server-side (typed contract between
    // ProposalManager and DecisioningPlatform via ctx.recipes) but are
    // opaque-to-buyer. The wire schema is `additionalProperties: true`
    // so the field is technically legal — but recipes carry upstream
    // identifiers (network codes, line-item template ids, ad-unit ids,
    // GAM line-item priority) that leak topology to buyers. Strip
    // before the response leaves the dispatcher.
    if (wire != null && typeof wire === 'object') {
      stripCtxMetadata(wire as Record<string, unknown>);
      stripImplementationConfig(wire as Record<string, unknown>);
    }
    return wire;
  } catch (err) {
    if (err instanceof AdcpError) {
      return adcpError(err.code, {
        message: err.message,
        recovery: err.recovery,
        ...(err.field !== undefined && { field: err.field }),
        ...(err.suggestion !== undefined && { suggestion: err.suggestion }),
        ...(err.retry_after !== undefined && { retry_after: err.retry_after }),
        ...(err.details !== undefined && { details: err.details }),
      });
    }
    // AccountNotFoundError is documented as throwable only from
    // AccountStore.resolve(); but adopters new to the framework
    // sometimes throw it from a specialism method body. Project to
    // ACCOUNT_NOT_FOUND so the wire envelope is right either way —
    // closes the silent-SERVICE_UNAVAILABLE foot-gun the security
    // review flagged. Adopters are still encouraged to handle account
    // not-found inside resolve() (canonical) — this is a guardrail.
    if (err instanceof AccountNotFoundError) {
      return adcpError('ACCOUNT_NOT_FOUND', {
        message: 'Account not found',
        field: 'account',
      });
    }
    throw err;
  }
}

/**
 * HITL dispatch: allocate task, return submitted envelope to buyer
 * immediately, run the handoff function in background. Method's return
 * value becomes terminal `result`; throws become terminal `error`.
 *
 * **Webhook delivery on terminal state.** When the buyer passed
 * `push_notification_config: { url, token? }` in the request and the host
 * wired an `emitWebhook` callback (normally by configuring `webhooks` on
 * `serve()`), the framework emits a signed RFC 9421
 * webhook to that URL on terminal state with the task lifecycle payload.
 * Buyers don't need to poll — they receive completion via push. Polling via
 * `server.getTaskState(taskId, scope)` continues to work for harnesses + the
 * forthcoming wire-level `tasks/get`.
 */
interface DispatchHitlOpts {
  tool: string;
  accountId: string;
  ownerScope?: string;
  pushNotificationUrl?: string;
  pushNotificationToken?: string;
  pushNotificationSigningProfile?: 'adcp/webhook-signing/v1' | 'web-bot-auth';
  pushNotificationOperationId?: string;
  servedAdcpVersion?: string;
  /** The server's release, which the task's result is in. The terminal webhook converts it to `servedAdcpVersion`. */
  serverAdcpVersion?: string;
  emitWebhook?: HandlerContext<Account>['emitWebhook'];
  observability?: DecisioningObservabilityHooks;
  logger: AdcpLogger;
  /** @deprecated Ignored; retained internally during the SDK 14 compatibility window. */
  autoEmitCompletion?: boolean;
  /**
   * Durable push settlement for externally settled handoffs, present only
   * when the server was configured with `taskSettlementCoordinator`.
   */
  externalPushSettlement?: TaskPushBindingSupport;
}

const DEFAULT_PUSH_REFUSAL_LOG =
  '[adcp/decisioning] refusing push-enabled TaskHandoff before task creation: configure SDK webhooks for framework ' +
  'settlement, or remove push_notification_config and retry with a new idempotency_key.';

function refuseTaskWebhookHandoff(
  opts: TaskHandoffPreflightOpts,
  message: string,
  suggestion: string,
  quiet = false,
  operatorLog = DEFAULT_PUSH_REFUSAL_LOG
): never {
  try {
    // A `ctx.canHandoffToTask` probe is a question, not a refusal: the
    // handler may go on to answer synchronously, so it is not logged.
    if (!quiet) opts.logger.warn(operatorLog);
  } catch {
    // Logging is adopter-controlled diagnostics. It must not replace the
    // structured protocol error that protects this pre-create boundary.
  }
  throw new AdcpError('UNSUPPORTED_FEATURE', {
    recovery: 'correctable',
    field: 'push_notification_config',
    message,
    suggestion,
    details: { feature: 'task_webhook_delivery' },
  });
}

function resolveTaskWebhookDelivery(
  opts: TaskHandoffPreflightOpts,
  settlement: 'framework' | 'external',
  quiet = false
): boolean {
  // This value is populated only by extractPushConfig after URL validation.
  // A malformed or missing URL cannot turn an accepted task into has_webhook.
  if (opts.pushNotificationUrl === undefined) return false;
  // Request-schema validation may be disabled by an adopter. Keep the
  // beta.5+ operation-id requirement at this pre-create seam so a task cannot
  // start and later fail only while constructing its terminal webhook.
  if (opts.pushNotificationOperationId === undefined && isAdcpVersionAtLeast(opts.servedAdcpVersion, '3.2.0-beta.5')) {
    throw new AdcpError('INVALID_REQUEST', {
      message: 'push_notification_config.operation_id is required for webhook delivery',
      field: 'push_notification_config.operation_id',
    });
  }
  // An external producer's terminal webhook is delivered only through a
  // durable settlement coordinator: the SDK binds the buyer's validated route
  // to the task before acknowledging it, and a worker's bound settlement
  // checkpoints the webhook in the coordinator's outbox. A framework emitter
  // is not a delivery path for it. Without a coordinator, refuse rather than
  // let the submitted task claim a delivery it will never receive;
  // polling-only external settlement remains supported.
  if (settlement === 'external') {
    const pushSettlement = opts.externalPushSettlement;
    if (pushSettlement === undefined) {
      return refuseTaskWebhookHandoff(
        opts,
        'This seller cannot submit an externally settled task with push_notification_config because it has no durable push settlement, so the SDK cannot deliver its terminal webhook. ' +
          'Remove push_notification_config to use polling.',
        'Remove push_notification_config and retry with a new idempotency_key, or ask the seller to configure durable push settlement for externally settled tasks.',
        quiet,
        '[adcp/decisioning] refusing an externally settled TaskHandoff with push_notification_config before task creation: ' +
          'pass taskSettlementCoordinator (createPostgresTaskSettlementCoordinator on the same Postgres task registry) ' +
          'to createAdcpServerFromPlatform to deliver its terminal webhook, or let the buyer poll.'
      );
    }
    if (opts.pushNotificationToken !== undefined && !pushSettlement.protectsTokens) {
      return refuseTaskWebhookHandoff(
        opts,
        'This seller cannot submit an externally settled task whose push_notification_config carries a token. ' +
          'Remove push_notification_config.token, or remove push_notification_config to use polling.',
        'Retry without push_notification_config.token (or without push_notification_config) and a new idempotency_key.',
        quiet,
        '[adcp/decisioning] refusing an externally settled TaskHandoff whose push_notification_config carries a token: ' +
          'configure authenticationAdapter on the task settlement coordinator so the token is protected at rest.'
      );
    }
    if (!SPEC_WEBHOOK_TASK_TYPES.has(opts.tool)) {
      return refuseTaskWebhookHandoff(
        opts,
        `This seller cannot submit an externally settled ${opts.tool} task with push_notification_config because ${opts.tool} has no AdCP task-webhook type. ` +
          'Remove push_notification_config to use polling.',
        'Remove push_notification_config and retry with a new idempotency_key.',
        quiet
      );
    }
    if (
      opts.pushNotificationOperationId === undefined &&
      !(isValidAdcpVersion(opts.servedAdcpVersion) && !isAdcpVersionAtLeast(opts.servedAdcpVersion, '3.2.0-beta.5'))
    ) {
      // The bound route must reproduce the same operation_id after a restart;
      // only an explicit pre-beta.5 release may derive it from the task id.
      throw new AdcpError('INVALID_REQUEST', {
        message: 'push_notification_config.operation_id is required for webhook delivery',
        field: 'push_notification_config.operation_id',
      });
    }
    return true;
  }
  if (typeof opts.emitWebhook === 'function') return true;
  return refuseTaskWebhookHandoff(
    opts,
    'This seller cannot submit a task with push_notification_config because no task webhook delivery path is configured. ' +
      'Remove push_notification_config to use polling, or configure task webhooks on the seller.',
    'Remove push_notification_config and retry with a new idempotency_key, or ask the seller to configure task webhooks.',
    quiet
  );
}

/** Delivery options the pre-create handoff checks read; `DispatchHitlOpts` satisfies it. */
type TaskHandoffPreflightOpts = Pick<
  DispatchHitlOpts,
  | 'tool'
  | 'pushNotificationUrl'
  | 'pushNotificationToken'
  | 'pushNotificationOperationId'
  | 'servedAdcpVersion'
  | 'emitWebhook'
  | 'externalPushSettlement'
  | 'logger'
>;

/**
 * Every check that must pass before a `TaskHandoff` may create a task.
 * `dispatchHitl` runs it before `TaskRegistry.create`, and the request
 * context runs it when the handler calls `ctx.handoffToTask(...)`, so a
 * handler learns of a refusal before it does work the refusal would waste.
 * Returns whether the task has a terminal-webhook owner (`has_webhook`).
 */
function preflightTaskHandoff(
  taskRegistry: TaskRegistry,
  opts: TaskHandoffPreflightOpts,
  settlement: 'framework' | 'external',
  quiet = false
): boolean {
  const hasWebhook = resolveTaskWebhookDelivery(opts, settlement, quiet);
  if (
    settlement === 'external' &&
    (taskRegistry.durability !== 'durable' ||
      typeof taskRegistry.registryId !== 'string' ||
      taskRegistry.registryId.length === 0)
  ) {
    throw new Error('External task settlement requires a durable task registry with a stable identity');
  }
  return hasWebhook;
}

/**
 * Arm the call-time handoff check on a request context. Call before invoking
 * the platform method, with the delivery options later passed to dispatch.
 *
 * `requestChecks` holds the tool's own request-determined handoff refusals
 * (a wholesale request, a proposal-backed external handoff, no resolved
 * account). They run first, in the order dispatch applies them, so a buyer
 * is never told to drop push_notification_config only to hit one of those
 * errors on the retry.
 */
function armTaskHandoffPreflight(
  reqCtx: RequestContext<Account>,
  taskRegistry: TaskRegistry,
  opts: TaskHandoffPreflightOpts,
  requestChecks?: (settlement: 'framework' | 'external') => void
): void {
  _armTaskHandoffPreflight(reqCtx, (settlement, mode) => {
    requestChecks?.(settlement);
    preflightTaskHandoff(taskRegistry, opts, settlement, mode === 'probe');
  });
}

function wholesaleHandoffError(tool: 'get_products' | 'get_signals'): AdcpError {
  return tool === 'get_products'
    ? new AdcpError('INVALID_REQUEST', {
        message:
          'get_products buying_mode=wholesale must return synchronously; use incomplete[] for partial feed results.',
        field: 'buying_mode',
        recovery: 'correctable',
      })
    : new AdcpError('INVALID_REQUEST', {
        message:
          'get_signals discovery_mode=wholesale must return synchronously; use incomplete[] for partial feed results.',
        field: 'discovery_mode',
        recovery: 'correctable',
      });
}

function proposalExternalSettlementError(): AdcpError {
  return new AdcpError('INVALID_REQUEST', {
    recovery: 'correctable',
    field: 'proposal_id',
    message:
      'Proposal-backed create_media_buy does not support external task settlement; ' +
      'use a framework-settled handoff so proposal consumption can be finalized atomically.',
  });
}

function taskOwnerScopeFor(ctx: HandlerContext<Account>, accountId: string): string {
  if (ctx.sessionKey !== undefined) return `session:${ctx.sessionKey}`;
  if (ctx.agent?.agent_url) return `agent:${ctx.agent.agent_url}`;
  const credential = ctx.authInfo?.credential;
  if (credential?.kind === 'http_sig') return `http_sig:${credential.agent_url}`;
  if (credential?.kind === 'oauth') return `oauth:${credential.client_id}`;
  if (credential?.kind === 'api_key') return `api_key:${credential.key_id}`;
  if (typeof ctx.authInfo?.clientId === 'string' && ctx.authInfo.clientId.length > 0) {
    return `client:${ctx.authInfo.clientId}`;
  }
  return `account:${accountId}`;
}

function authenticatedPrincipalFor(ctx: Pick<HandlerContext<Account>, 'agent' | 'authInfo'>): string | undefined {
  if (ctx.agent?.agent_url) return `agent:${ctx.agent.agent_url}`;
  const credential = ctx.authInfo?.credential;
  if (credential?.kind === 'http_sig') return `http_sig:${credential.agent_url}`;
  if (credential?.kind === 'oauth') return `oauth:${credential.client_id}`;
  if (credential?.kind === 'api_key') return `api_key:${credential.key_id}`;
  if (typeof ctx.authInfo?.clientId === 'string' && ctx.authInfo.clientId.length > 0) {
    return `client:${ctx.authInfo.clientId}`;
  }
  return undefined;
}

function hasPushNotificationConfig(params: unknown): boolean {
  return (
    params != null &&
    typeof params === 'object' &&
    (params as { push_notification_config?: unknown }).push_notification_config !== undefined
  );
}

function rejectHandRolledSubmitted(result: unknown): void {
  // Catch the most common LLM-scaffolded mistake: hand-rolling a
  // `{status: 'submitted', task_id: '...'}` envelope instead of returning
  // `ctx.handoffToTask(fn)`. The framework owns the submitted envelope —
  // adopters either return the sync-success arm or a TaskHandoff marker.
  // A bare submitted-shape return here would slip past dispatch and fail
  // response-schema validation downstream with a generic shape error;
  // pointing at the right SDK primitive up-front saves the debug round-trip.
  if (
    result != null &&
    typeof result === 'object' &&
    (result as { status?: unknown }).status === 'submitted' &&
    'task_id' in (result as object)
  ) {
    throw new Error(
      `Specialism handler returned a hand-rolled \`{status: 'submitted', task_id}\` ` +
        `envelope. The framework owns the submitted envelope — return ` +
        `\`ctx.handoffToTask(async (taskCtx) => { ... })\` from the handler ` +
        `and the framework will issue the task_id, persist the handoff, and ` +
        `wrap the wire envelope. Returning a bare submitted shape skips the ` +
        `task registry and the buyer ends up polling a task_id the framework ` +
        `never registered.`
    );
  }
}

const RETURNED_ERROR_ARM_KEYS = new Set(['errors', 'context', 'ext', 'success', 'conflicting_standards_id']);

/** Match only a pure generated Error arm, never a success payload carrying advisory errors. */
function isReturnedErrorArm(value: unknown): value is { errors: unknown[]; context?: unknown; ext?: unknown } {
  if (value == null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.errors) || 'status' in record) return false;
  return Object.keys(record).every(key => RETURNED_ERROR_ARM_KEYS.has(key));
}

/**
 * Route a unified-shape return value: if it's a `TaskHandoff` marker,
 * dispatch through `dispatchHitl`; otherwise pass through the sync
 * projection.
 *
 * Adopter return type is `Success | TaskHandoff<Success>`. Each
 * specialism dispatcher uses this helper so all four call sites
 * (`createMediaBuy`, `updateMediaBuy`, `sales.syncCreatives`,
 * `creative.syncCreatives`)
 * route through a single seam — closes round-6 CR-1 (drift across
 * near-identical `isTaskHandoff` branches).
 *
 * `project` shapes both arms identically — for `syncCreatives`,
 * `rows → { creatives: rows }`; for `createMediaBuy`, identity.
 */
async function routeIfHandoff<TInner, TWire>(
  taskRegistry: TaskRegistry,
  opts: DispatchHitlOpts,
  result: TInner | TaskHandoff<TInner>,
  project: (inner: TInner) => TWire | Promise<TWire>,
  lifecycle?: {
    onHandoffSuccess?(inner: TInner): void | Promise<void>;
    onHandoffFailure?(error: unknown): void | Promise<void>;
  }
): Promise<TWire | SubmittedEnvelope> {
  const rejectResponseSummary = (value: unknown): void => {
    if (_extractResponseSummaryEntry(value)) {
      throw new TypeError('withResponseSummary is supported only for synchronous getProducts results');
    }
  };
  if (isTaskHandoff<TInner>(result)) {
    const entry = _extractHandoffEntry(result);
    if (!entry) {
      // Forgery — adopter constructed something with the brand symbol
      // but didn't go through ctx.handoffToTask. Treat as a sync
      // success arm with an empty body (caller-supplied projection
      // shapes the result; this branch is defensive).
      rejectResponseSummary(result);
      return await project(result as unknown as TInner);
    }
    const { fn: taskFn, options } = entry;
    if (options && 'settlement' in options && options.settlement === 'external') {
      // `_extractHandoffEntry` retains the broad framework callback type for
      // its opaque marker. The external option was validated at construction,
      // and its public overload supplies this narrower context at runtime.
      const externalTaskFn = taskFn as (taskCtx: ExternalTaskHandoffContext) => Promise<unknown>;
      return dispatchHitl(
        taskRegistry,
        opts,
        async taskRef => {
          await externalTaskFn(buildExternalHandoffContext(taskRegistry, taskRef, opts.servedAdcpVersion));
        },
        options.task_id,
        'external',
        options.ext
      );
    }
    let handoffTaskStarted = false;
    try {
      return await dispatchHitl(
        taskRegistry,
        opts,
        async taskRef => {
          handoffTaskStarted = true;
          let inner: TInner;
          try {
            inner = await taskFn(buildHandoffContext(taskRegistry, taskRef, opts.servedAdcpVersion));
          } catch (error) {
            // A business rejection still abandons proposal-backed work. The
            // callback releases the reservation before the rejection signal
            // escapes to dispatchHitl, which recognizes it and writes a
            // rejected (not failed) terminal task.
            await lifecycle?.onHandoffFailure?.(error);
            throw error;
          }
          // Once adopter work reports success, never release the reservation:
          // a finalization/projection failure may follow a real media-buy side
          // effect, and reopening the proposal would permit duplicate spend.
          rejectResponseSummary(inner);
          await lifecycle?.onHandoffSuccess?.(inner);
          return await project(inner);
        },
        options?.task_id,
        'framework',
        options?.ext
      );
    } catch (error) {
      // Allocation/registration failures happen before the background task
      // callback starts. Release any proposal reservation so a retry is not
      // permanently fenced by a task that was never created.
      if (!handoffTaskStarted) await lifecycle?.onHandoffFailure?.(error);
      throw error;
    }
  }
  rejectHandRolledSubmitted(result);
  rejectResponseSummary(result);
  return await project(result);
}

async function dispatchHitl<TResult>(
  taskRegistry: TaskRegistry,
  opts: DispatchHitlOpts,
  taskFn: (taskRef: ScopedTaskRef) => Promise<TResult>,
  overrideTaskId?: string,
  settlement: 'framework' | 'external' = 'framework',
  ext?: Record<string, unknown>
): Promise<SubmittedEnvelope> {
  // Fail before task creation, external producer callbacks, or any terminal
  // state can be persisted. A buyer gets Submitted only after a validated
  // destination has exactly one terminal-delivery owner. The request context
  // already ran this check when the handler called `ctx.handoffToTask`; this
  // repeat is the backstop for markers that reach dispatch some other way.
  const hasWebhook = preflightTaskHandoff(taskRegistry, opts, settlement);
  if (settlement === 'external' && hasWebhook) {
    // Confirm the registry can hold the push binding before creating a task,
    // so an unmigrated deployment refuses without an orphaned has_webhook task.
    try {
      await opts.externalPushSettlement!.ensureReady();
    } catch (readyError) {
      opts.logger.error(
        `[adcp/decisioning] external task push settlement is not ready for ${opts.tool}: ` +
          `${readyError instanceof Error ? readyError.message : String(readyError)}`
      );
      throw new Error('External task push settlement is not ready');
    }
  }
  const createStart = Date.now();
  const createdRef = await taskRegistry.create({
    tool: opts.tool,
    accountId: opts.accountId,
    ownerScope: opts.ownerScope ?? `account:${opts.accountId}`,
    // `tasks_get.has_webhook` promises a validated destination with an actual
    // owner, not merely buyer intent.
    hasWebhook,
    ...(overrideTaskId !== undefined && { overrideTaskId }),
  });
  if (
    createdRef == null ||
    typeof createdRef !== 'object' ||
    typeof createdRef.taskId !== 'string' ||
    createdRef.taskId.length === 0 ||
    typeof createdRef.accountId !== 'string' ||
    createdRef.accountId.length === 0 ||
    typeof createdRef.ownerScope !== 'string' ||
    createdRef.ownerScope.length === 0 ||
    (createdRef.registryId !== undefined &&
      (typeof createdRef.registryId !== 'string' || createdRef.registryId.length === 0))
  ) {
    throw new Error(
      'TaskRegistry.create() must return a complete ScopedTaskRef with non-empty taskId, accountId, and ownerScope'
    );
  }
  const expectedOwnerScope = opts.ownerScope ?? `account:${opts.accountId}`;
  if (createdRef.accountId !== opts.accountId || createdRef.ownerScope !== expectedOwnerScope) {
    throw new Error(
      'TaskRegistry.create() must return accountId and ownerScope exactly matching the trusted request scope'
    );
  }
  if (settlement === 'external' && createdRef.registryId !== taskRegistry.registryId) {
    throw new Error(
      'TaskRegistry.create() returned a registryId that does not match the durable external-settlement registry'
    );
  }
  const taskRef: ScopedTaskRef = createdRef;
  const { taskId } = taskRef;
  safeFire(
    opts.observability?.onTaskCreate,
    {
      tool: opts.tool,
      taskId,
      accountId: opts.accountId,
      durationMs: Date.now() - createStart,
    },
    'onTaskCreate',
    opts.logger
  );
  const taskStart = Date.now();

  // Single helper for the four `onTaskTransition` fire sites.
  const fireTransition = (status: 'completed' | 'failed' | 'rejected', errorCode?: string): void => {
    safeFire(
      opts.observability?.onTaskTransition,
      {
        taskId,
        tool: opts.tool,
        accountId: opts.accountId,
        status,
        durationMs: Date.now() - taskStart,
        ...(errorCode !== undefined && { errorCode }),
      },
      'onTaskTransition',
      opts.logger
    );
  };

  if (settlement === 'external') {
    if (typeof taskRef.registryId !== 'string' || taskRef.registryId.length === 0) {
      throw new Error('External task settlement requires a durable task registry with a stable identity');
    }
    if (hasWebhook) {
      // Bind the buyer's validated route to the task before the producer
      // sees the ref. The worker's bound settlement reads it from durable
      // storage, so the worker never supplies (and cannot redirect) the
      // destination or token. Preflight guaranteed the coordinator exists.
      try {
        await opts.externalPushSettlement!.bind(taskRef, {
          url: opts.pushNotificationUrl!,
          ...(opts.pushNotificationOperationId !== undefined && { operationId: opts.pushNotificationOperationId }),
          ...(opts.servedAdcpVersion !== undefined && { servedAdcpVersion: opts.servedAdcpVersion }),
          // The worker's result is in this release; its webhook is converted to the served one.
          ...(opts.serverAdcpVersion !== undefined && { serverAdcpVersion: opts.serverAdcpVersion }),
          ...(opts.pushNotificationToken !== undefined && { token: opts.pushNotificationToken }),
          ...(opts.pushNotificationSigningProfile !== undefined && {
            signingProfile: opts.pushNotificationSigningProfile,
          }),
        });
      } catch (bindError) {
        opts.logger.error(
          `[adcp/decisioning] external task push binding for ${taskId} (${opts.tool}) failed before durable handoff. ` +
            `Task remains submitted internally; the producer was not called and no buyer acknowledgment was written. ` +
            `Error type: ${bindError instanceof Error ? bindError.name : typeof bindError}`
        );
        throw new Error('External task push binding failed before durable handoff');
      }
    }
    try {
      // The callback owns the durable application-queue write. Do not tell the
      // buyer that the task was submitted until that write has committed.
      await taskFn(taskRef);
    } catch (taskFnError) {
      opts.logger.error(
        `[adcp/decisioning] external task producer for ${taskId} (${opts.tool}) failed before durable handoff. ` +
          `Task remains submitted internally; no terminal state, webhook, or buyer acknowledgment was written. ` +
          `Error type: ${taskFnError instanceof Error ? 'Error' : typeof taskFnError}`
      );
      // Keep the adopter's private queue error out of the wire response. The
      // server's ordinary error projection turns this into SERVICE_UNAVAILABLE.
      throw new Error('External task producer failed before durable handoff');
    }
    return { status: 'submitted', task_id: taskId };
  }

  // Three failure surfaces:
  //   1. taskFn throws → record failure → emit failed webhook
  //   2. taskFn succeeds but registry write fails (DB outage) → log only;
  //      do NOT emit webhook (buyer doesn't know task succeeded), do NOT
  //      try to fail() the task (taskFn DID succeed; mismatch would
  //      mislead operator reconciliation)
  //   3. taskFn fails AND registry fail-write also fails → log only;
  //      do not emit webhook (registry state is inconsistent)
  //
  // Webhook delivery is gated on the registry write succeeding so the
  // buyer's view (via webhook OR getTaskState) is always consistent.
  const completion: Promise<void> = (async () => {
    const registryScope = taskRef;
    let result: TResult | undefined;
    let taskFnError: unknown;
    try {
      result = await taskFn(taskRef);
      // AdCP 3.3: a row's platform_id and seller_id must agree. Fail the task
      // here, through the normal failure path, rather than letting the
      // registry refuse the write and strand the task in `submitted`.
      const mismatch = toolHasPlatformIdRows(opts.tool) ? findPlatformIdMismatch(result) : undefined;
      if (mismatch) {
        throw new AdcpError('INTERNAL_ERROR', {
          recovery: 'terminal',
          message: `${opts.tool} returned a row whose platform_id and seller_id differ (${mismatch.pointer}). The seller must report one platform identifier.`,
        });
      }
    } catch (err) {
      taskFnError = err;
    }

    if (taskFnError instanceof Error && isTaskHandoffRejection(taskFnError)) {
      // Keep business-rejection artifacts on the exact same wire-sanitization
      // boundary as normal completions before either durable storage or an
      // optional buyer webhook sees them.
      const rejectionResult = sanitizeTaskResultForWire(taskFnError.result, taskRef);
      try {
        if (typeof taskRegistry.reject !== 'function') {
          throw new Error(
            'TaskRegistry does not implement reject(). Upgrade the custom registry before using taskCtx.reject().'
          );
        }
        const outcome = await taskRegistry.reject(taskId, registryScope, rejectionResult, taskFnError.reason);
        if (outcome?.outcome === 'not_found_in_scope') {
          throw new Error('Scoped task registry rejection matched no task');
        }
        if (outcome?.outcome === 'already_terminal') return;
      } catch (registryErr) {
        opts.logger.error(
          `[adcp/decisioning] task ${taskId} (${opts.tool}) rejected but registry write failed — ` +
            `manual reconciliation required. Webhook not emitted; buyer state will diverge until resolved. ` +
            `Error type: ${registryErr instanceof Error ? 'Error' : typeof registryErr}`
        );
        fireTransition('failed', 'REGISTRY_WRITE_FAILED');
        return;
      }
      fireTransition('rejected');
      await emitTaskWebhook(opts, {
        task: {
          task_id: taskId,
          status: 'rejected',
          result: rejectionResult,
          ...(taskFnError.reason !== undefined && { message: taskFnError.reason }),
        },
      });
      return;
    }

    if (taskFnError === undefined) {
      // Success path. Strip wire-only-server fields BEFORE the registry
      // write so every downstream consumer (tasks/get polling at
      // line 1826, emitTaskWebhook below at line 2493, idempotency
      // replays of the Submitted envelope) inherits a clean payload.
      // Mirrors the same chokepoint pattern projectSync uses for the
      // sync arm. Without this strip, ctx_metadata + implementation_config
      // ride to the buyer via the HITL completion path even though the
      // sync path is clean — surfaced by security review on PR #1562.
      sanitizeTaskResultForWire(result, taskRef);
      try {
        const outcome = await taskRegistry.complete(taskId, registryScope, result as TResult);
        if (outcome?.outcome === 'not_found_in_scope') {
          throw new Error('Scoped task registry completion matched no task');
        }
        if (outcome?.outcome === 'already_terminal') return;
      } catch (registryErr) {
        opts.logger.error(
          `[adcp/decisioning] task ${taskId} (${opts.tool}) completed but registry write failed — ` +
            `manual reconciliation required. Webhook not emitted; buyer state will diverge until resolved. ` +
            `Error type: ${registryErr instanceof Error ? 'Error' : typeof registryErr}`
        );
        fireTransition('failed', 'REGISTRY_WRITE_FAILED');
        return;
      }
      fireTransition('completed');
      await emitTaskWebhook(opts, {
        task: { task_id: taskId, status: 'completed', result },
      });
      return;
    }

    // Failure path
    const structured = sanitizeStructuredAdcpError(
      taskFnError instanceof AdcpError
        ? taskFnError.toStructuredError()
        : {
            code: 'SERVICE_UNAVAILABLE' as const,
            recovery: 'transient' as const,
            message: 'Task failed',
          }
    );
    const failureArtifact = { errors: [structured] };
    try {
      const outcome = await taskRegistry.fail(taskId, registryScope, structured, failureArtifact);
      if (outcome?.outcome === 'not_found_in_scope') {
        throw new Error('Scoped task registry failure write matched no task');
      }
      if (outcome?.outcome === 'already_terminal') return;
    } catch (registryErr) {
      opts.logger.error(
        `[adcp/decisioning] task ${taskId} (${opts.tool}) failed AND registry fail-write also failed — ` +
          `manual reconciliation required. Webhook not emitted. ` +
          `Task error code: ${structured.code}; registry error type: ${registryErr instanceof Error ? 'Error' : typeof registryErr}`
      );
      fireTransition('failed', 'REGISTRY_WRITE_FAILED');
      return;
    }
    fireTransition('failed', structured.code);
    await emitTaskWebhook(opts, {
      task: { task_id: taskId, status: 'failed', result: failureArtifact, error: structured },
    });
  })();
  taskRegistry._registerBackground(taskId, taskRef, completion);

  return { status: 'submitted', task_id: taskId, ...(ext !== undefined && { ext }) };
}

/**
 * AdCP wire spec puts task / status / context fields on the webhook envelope
 * top level (`mcp-webhook-payload.json`); the success / failure body lives on
 * `result`. This helper builds that shape from the v6 task lifecycle data.
 *
 * Spec requires top-level: `idempotency_key`, `task_id`, `task_type`, `status`,
 * `timestamp`, `operation_id`. Optional: `protocol`, `context_id`, `message`,
 * `result`. We add `validation_token` (echoed from
 * `push_notification_config.token`) outside the spec but consistent with the
 * intent — receivers that don't expect it ignore the extra property.
 *
 * The webhook emitter replaces the placeholder `idempotency_key` with the
 * immutable key bound to its SDK-local `delivery_id`. The payload's
 * `operation_id` remains independent task correlation and can span multiple
 * lifecycle observations, each with a distinct delivery id/key.
 */
function buildTaskWebhookPayload(
  opts: DispatchHitlOpts,
  taskId: string,
  status: TaskStatus,
  artifact: { result?: unknown; error?: AdcpStructuredError; message?: string }
): Record<string, unknown> {
  const idempotencyKey = randomUUID();
  const payload: Record<string, unknown> = {
    idempotency_key: idempotencyKey,
    operation_id: resolveWebhookPayloadOperationId(opts, taskId),
    task_id: taskId,
    task_type: opts.tool,
    status,
    timestamp: new Date().toISOString(),
    protocol: protocolForTool(opts.tool),
  };
  // Spec doesn't define a wire field name for the echoed token. Buyers
  // pass `push_notification_config.token` on the request; we echo it back
  // under the same name `token` so receivers verifying via the request
  // field can find it. (Earlier preview drops named this `validation_token`
  // — that wasn't spec-aligned and won't be picked up by buyers wiring
  // against the spec request shape.)
  if (opts.pushNotificationToken !== undefined) {
    payload.token = opts.pushNotificationToken;
  }
  // `result` is the AdCP async-response-data union — for completed and
  // rejected it is the terminal artifact; for failed it carries
  // `errors: AdcpStructuredError[]` alongside the empty success shape.
  if ((status === 'completed' || status === 'rejected') && artifact.result !== undefined) {
    const { data, refused } = resultForServedRelease(opts, artifact.result, status);
    if (refused === undefined) {
      payload.result = webhookResultForRelease(opts, data, status);
    } else {
      // The task finished, but this buyer's release has no form for what it made.
      payload.status = 'failed';
      payload.result = data;
      payload.message = refused.message;
    }
  }
  if (status === 'rejected' && artifact.message !== undefined) {
    payload.message = artifact.message;
  }
  if (status === 'failed' && artifact.error !== undefined) {
    payload.result = resultForServedRelease(opts, artifact.result ?? { errors: [artifact.error] }, status).data;
    payload.message = artifact.error.message;
  }
  return payload;
}

/**
 * A task's result is in the server's release. The webhook carries it in the release the request was
 * served at, as the synchronous response and a `get_task_status` poll do (DR-0024). A bound
 * external push settlement converts its result with the same `projectTaskResultForRelease`. The
 * stored result is never mutated.
 */
function resultForServedRelease(
  opts: DispatchHitlOpts,
  result: unknown,
  status: TaskStatus
): Pick<ReturnType<typeof projectTaskResultForRelease>, 'data' | 'refused'> {
  const served = opts.servedAdcpVersion;
  if (served === undefined || opts.serverAdcpVersion === undefined) return { data: result };
  const { data, drifts, refused } = projectTaskResultForRelease(
    opts.tool,
    result,
    { fromVersion: opts.serverAdcpVersion, toVersion: served },
    { status }
  );
  if (drifts.length > 0) {
    opts.logger.info(`Converted ${opts.tool} task webhook result down to AdCP ${served}`, { tool: opts.tool, drifts });
  }
  return { data, ...(refused && { refused }) };
}

const WEBHOOK_MEDIA_BUY_RESULT_TOOLS = new Set(['create_media_buy', 'update_media_buy', 'cancel_media_buy']);
/** Lifecycle values that are never a task status, so a `status` holding one is the buy's. */
const MEDIA_BUY_ONLY_STATUS_VALUES = new Set(['pending_creatives', 'pending_start', 'active', 'paused']);

/**
 * A terminal webhook `result` is the task's full response, so it carries the task status like a
 * synchronous one (AdCP 3.1+; 3.3.0-beta.3 composes the protocol envelope into every response and
 * async status payload, adcp#8547). Normalize it as the synchronous path does: a media-buy lifecycle
 * value in `status` moves to `media_buy_status`, then the task status is stamped when absent. A
 * release whose schema has no `status` on the tool (3.2 `list_products` / `decline_proposals`) and
 * 3.0 keep the artifact as the platform returned it.
 */
function webhookResultForRelease(opts: DispatchHitlOpts, result: unknown, status: 'completed' | 'rejected'): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const served = opts.servedAdcpVersion;
  if (served === undefined || isPre31AdcpVersion(served) || omitsEnvelopeStatusForRelease(opts.tool, served)) {
    return result;
  }
  const body = { ...(result as Record<string, unknown>) };
  if (
    WEBHOOK_MEDIA_BUY_RESULT_TOOLS.has(opts.tool) &&
    typeof body.status === 'string' &&
    MEDIA_BUY_ONLY_STATUS_VALUES.has(body.status)
  ) {
    body.media_buy_status ??= body.status;
    delete body.status;
  }
  body.status ??= status;
  return body;
}

function resolveWebhookPayloadOperationId(opts: DispatchHitlOpts, taskId: string): string {
  if (opts.pushNotificationOperationId === undefined && isAdcpVersionAtLeast(opts.servedAdcpVersion, '3.2.0-beta.5')) {
    throw new AdcpError('INVALID_REQUEST', {
      message: 'push_notification_config.operation_id is required for webhook delivery',
      field: 'push_notification_config.operation_id',
    });
  }
  // Older negotiated bundles predate buyer-supplied operation IDs. Preserve
  // their stable compatibility value without allowing beta.5+ to synthesize.
  return opts.pushNotificationOperationId ?? `${opts.tool}.${taskId}`;
}

function resolveWebhookDeliveryId(opts: DispatchHitlOpts, taskId: string): string {
  return `task-webhook:${opts.accountId}:${opts.tool}:${taskId}`;
}

// `protocolForTool` and `SPEC_WEBHOOK_TASK_TYPES` are exported from
// `protocol-for-tool.ts` — see import at top of file.

async function emitTaskWebhook(
  opts: DispatchHitlOpts,
  source: {
    task: {
      task_id: string;
      status: 'completed' | 'failed' | 'rejected';
      result?: unknown;
      error?: AdcpStructuredError;
      message?: string;
    };
  }
): Promise<void> {
  if (!opts.emitWebhook || !opts.pushNotificationUrl) return;
  const taskId = source.task.task_id;
  // Spec gate: `enums/task-type.json` is a closed 20-value enum at AdCP
  // 3.0 GA. Spec-validating receivers reject envelopes with a non-spec
  // `task_type` value. The framework dispatches a wider tool surface
  // than the spec-listed task types — for those, skip webhook delivery
  // (adopters surface long-running state via `publishStatusChange`
  // instead). Tracking spec issue to widen the enum.
  if (!SPEC_WEBHOOK_TASK_TYPES.has(opts.tool)) {
    opts.logger.warn(
      `[adcp/decisioning] task webhook for ${taskId} (${opts.tool}) skipped — ` +
        `tool not in spec task-type enum (closed 20-value set per enums/task-type.json). ` +
        `Use publishStatusChange for long-running ${opts.tool} state.`
    );
    return;
  }
  const wirePayload = buildTaskWebhookPayload(opts, taskId, source.task.status, {
    ...(source.task.result !== undefined && { result: source.task.result }),
    ...(source.task.error !== undefined && { error: source.task.error }),
    ...(source.task.message !== undefined && { message: source.task.message }),
  });
  const start = Date.now();
  let success = false;
  let errorMessages: string[] | undefined;
  let errorCode: string | undefined;
  try {
    const result = await opts.emitWebhook({
      url: opts.pushNotificationUrl,
      ...(opts.pushNotificationSigningProfile && { signingProfile: opts.pushNotificationSigningProfile }),
      payload: wirePayload,
      delivery_id: resolveWebhookDeliveryId(opts, taskId),
    });
    success = result?.delivered === true;
    if (result && Array.isArray(result.errors) && result.errors.length > 0) {
      errorMessages = result.errors;
      errorCode = bucketWebhookError(result.errors[0] ?? '');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errorMessages = [msg];
    errorCode = bucketWebhookError(msg);
    // Webhook failures don't fail the task — registry already records the
    // terminal state. URL redacted from log to avoid leaking buyer-supplied
    // attacker-controllable values into operator log aggregators.
    opts.logger.warn(
      `[adcp/decisioning] task webhook for ${taskId} (${opts.tool}, status=${source.task.status}) ` + `failed: ${msg}`
    );
  } finally {
    safeFire(
      opts.observability?.onWebhookEmit,
      {
        taskId,
        tool: opts.tool,
        status: source.task.status,
        url: opts.pushNotificationUrl,
        success,
        durationMs: Date.now() - start,
        ...(errorCode && { errorCode }),
        ...(errorMessages && { errorMessages }),
      },
      'onWebhookEmit',
      opts.logger
    );
  }
}

/**
 * Bucket a free-text webhook error into a metric-tag-safe code. Matches
 * `DecisioningObservabilityHooks.onWebhookEmit.errorCode` documented enum
 * (`'TIMEOUT'`, `'CONNECTION_REFUSED'`, `'HTTP_4XX'`, `'HTTP_5XX'`,
 * `'SIGNATURE_FAILURE'`, `'UNKNOWN'`). Adopters tag DD/Prom by the bucket;
 * `errorMessages` carries the raw text for log adopters.
 */
function bucketWebhookError(msg: string): string {
  const lower = msg.toLowerCase();
  if (lower.includes('timeout') || lower.includes('etimedout')) return 'TIMEOUT';
  if (lower.includes('econnrefused') || lower.includes('connection refused')) return 'CONNECTION_REFUSED';
  if (lower.includes('signature') || lower.includes('rfc 9421')) return 'SIGNATURE_FAILURE';
  // Find ALL 3-digit HTTP-status-shaped tokens. Take the LARGEST one —
  // operator triage cares about the most-severe status, not the
  // left-most occurrence. Fixes "upstream 502 (proxy received 401)"
  // which would mis-bucket as HTTP_4XX under a first-match policy.
  // 3xx is included because signed webhook delivery never follows redirects, so
  // a redirecting endpoint is a real (and common) misconfiguration that would
  // otherwise bucket as UNKNOWN and stay invisible in operator dashboards.
  const matches = lower.match(/\b[345]\d\d\b/g);
  if (matches && matches.length > 0) {
    const codes = matches.map(m => parseInt(m, 10));
    const max = Math.max(...codes);
    if (max >= 500) return 'HTTP_5XX';
    if (max >= 400) return 'HTTP_4XX';
    return 'HTTP_REDIRECT';
  }
  return 'UNKNOWN';
}

// ---------------------------------------------------------------------------
// Specialism → handler-map adapters
// ---------------------------------------------------------------------------

/**
 * Per-server `ctxFor` builder. `createAdcpServerFromPlatform` constructs
 * one closure per server (capturing `opts.ctxMetadata` if wired) and
 * threads it into each handler-builder. Handler bodies invoke
 * `ctxFor(ctx, params)` at request time to derive the per-call
 * `RequestContext`. The `params` argument is the un-destructured wire
 * envelope; it lands on `RequestContext.input` so platform methods can
 * read request fields the typed signature doesn't model (`assignments[]`
 * on `sync_creatives`, `delete_missing` on `sync_audiences`, etc.).
 */
type CtxForFn = (
  handlerCtx: HandlerContext<Account>,
  input?: Readonly<Record<string, unknown>>
) => RequestContext<Account>;

function makeCtxFor(ctxMetadataStore?: CtxMetadataStore): CtxForFn {
  return (handlerCtx, input) => buildRequestContext(handlerCtx, ctxMetadataStore, input);
}

/**
 * Project a framework `HandlerContext` / `RequestContext` to the public
 * `ResolveContext` shape passed to every `AccountStore` method
 * (`resolve`, `upsert`, `list`, `reportUsage`, `getAccountFinancials`).
 *
 * Single source of truth for the threading shape: when `ResolveContext`
 * gains a new field, update this function and every account-method call
 * site picks it up. The alternative (inline literals at each call site)
 * is what produced the original asymmetric `agent` gap on `reportUsage`
 * and `getAccountFinancials` — fixed by routing all six framework call
 * sites through here.
 *
 * `toolName` is supplied per call site (handlers hardcode their tool
 * name; the dispatcher's `resolveAccount` / `resolveAccountFromAuth`
 * paths read it off `RequestContext.toolName`). Spread guards keep
 * `authInfo` / `agent` keys absent rather than `undefined` — adopters
 * can use `'authInfo' in ctx` as a presence check.
 */
function toResolveCtx(
  ctx: { authInfo?: ResolvedAuthInfo; agent?: BuyerAgent; servedAdcpVersion?: string },
  toolName: string | undefined,
  input?: Readonly<Record<string, unknown>>
): ResolveContext {
  return withImmutableServedAdcpVersion(
    {
      ...(ctx.authInfo !== undefined && { authInfo: ctx.authInfo }),
      ...(toolName !== undefined && { toolName }),
      provisioning: isAccountProvisioningTask(toolName),
      ...(ctx.agent != null && { agent: ctx.agent }),
      ...(input != null && { input }),
    },
    ctx.servedAdcpVersion
  );
}

/**
 * Auto-store helper. After a publisher returns resources from a discovery
 * tool (`getProducts`, `getMediaBuys`, etc.), persist each resource's wire
 * shape (minus `ctx_metadata`) alongside the publisher's `ctx_metadata`
 * blob. Subsequent calls referencing the same id by string can be hydrated
 * (publisher sees the full resource as `req.packages[i].product`).
 *
 * Failures are logged + swallowed — auto-store must NEVER break a
 * successful response.
 */
async function autoStoreResources(
  store: CtxMetadataStore | undefined,
  accountId: string | undefined,
  kind: ResourceKind,
  resources: readonly unknown[] | undefined,
  idField: string,
  logger: AdcpLogger
): Promise<void> {
  if (!store || !accountId || !resources) return;
  let skippedMissingId = 0;
  for (const r of resources) {
    if (r == null || typeof r !== 'object') continue;
    const obj = r as Record<string, unknown>;
    const id = obj[idField];
    if (typeof id !== 'string' || id.length === 0) {
      // The id field is wire-required on every resource the framework
      // auto-stores (e.g. `signal_agent_segment_id` on a signal,
      // `product_id` on a product). Silently skipping leaves buyers with
      // no way to reference the resource on a downstream mutating call —
      // a strong indicator the handler returned a misshaped response.
      skippedMissingId++;
      continue;
    }
    const ctxMeta = obj['ctx_metadata'];
    // Strip ctx_metadata from the resource before storing — round-trip
    // restores it on hydration. Keeping a pristine wire copy in `resource`.
    const {
      ctx_metadata: _stripped,
      [STORED_LEGACY_FORMAT_ROUTES]: _reservedRouteMetadata,
      ...wireResource
    } = obj as Record<string, unknown>;
    void _stripped;
    void _reservedRouteMetadata;
    const legacyFormatRoutes = kind === 'product' ? captureStoredLegacyFormatRoutes(obj) : undefined;
    if (legacyFormatRoutes) wireResource[STORED_LEGACY_FORMAT_ROUTES] = legacyFormatRoutes;
    try {
      // Use `setResource` (not `setEntry`) so a publisher's prior
      // `ctx.ctxMetadata.set(kind, id, blob)` is preserved when the
      // publisher returns the resource WITHOUT `ctx_metadata` inline.
      // Auto-store should never clobber adopter-managed state.
      await store.setResource(accountId, kind, id, wireResource, ctxMeta);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`[adcp/decisioning] auto-store ${kind} ${id} failed: ${msg}`);
    }
  }
  if (skippedMissingId > 0) {
    logger.warn(
      `[adcp/decisioning] auto-store skipped ${skippedMissingId} ${kind} ` +
        `record(s) missing required '${idField}' — buyers will not be able ` +
        `to reference these resources on a subsequent mutating call.`
    );
  }
}

/**
 * Persist creation context and `packages[].targeting_overlay` from a successful
 * `create_media_buy`. Called from the createMediaBuy projection so the
 * persistence applies to both the sync arm and the HITL completion arm
 * (the projection runs after the handoff fn resolves).
 *
 * Failures are logged + swallowed: a successful seller response must
 * never be turned into an error by the auto-echo plumbing.
 */
async function persistMediaBuyFromCreate(
  store: MediaBuyStore | undefined,
  accountId: string | undefined,
  request: unknown,
  result: unknown,
  logger: AdcpLogger
): Promise<void> {
  if (!store || !accountId) return;
  if (result == null || typeof result !== 'object') return;
  try {
    await store.persistFromCreate(
      accountId,
      request as CreateMediaBuyInputForStore,
      result as CreateMediaBuyResultForStore
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(`[adcp/decisioning] mediaBuyStore.persistFromCreate failed: ${msg}`);
  }
}

/**
 * Apply an `update_media_buy` patch to the persisted media-buy store.
 * Per-field merge inside `targeting_overlay`: omitted keeps prior,
 * present-non-null replaces, present-null clears.
 *
 * Failures are logged + swallowed for the same reason as the create
 * path — the seller's update succeeded; auto-merge is best-effort.
 */
async function persistTargetingOverlayFromUpdate(
  store: MediaBuyStore | undefined,
  accountId: string | undefined,
  mediaBuyId: string,
  patch: unknown,
  logger: AdcpLogger
): Promise<void> {
  if (!store || !accountId) return;
  try {
    await store.mergeFromUpdate(accountId, mediaBuyId, patch as UpdateMediaBuyInputForStore);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(`[adcp/decisioning] mediaBuyStore.mergeFromUpdate failed: ${msg}`);
  }
}

/**
 * Backfill missing creation context and targeting on a `get_media_buys`
 * response from the persisted store. Mutates the response. Packages the
 * seller already echoed are left alone.
 *
 * Failures are logged + swallowed: a partial-echo response is strictly
 * better than a hard error wiping out the seller's correctly-returned
 * media-buy data.
 */
async function backfillMediaBuyState(
  store: MediaBuyStore | undefined,
  accountId: string | undefined,
  result: unknown,
  logger: AdcpLogger
): Promise<void> {
  if (!store || !accountId) return;
  if (result == null || typeof result !== 'object') return;
  try {
    await store.backfill(accountId, result as GetMediaBuysResultForStore);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(`[adcp/decisioning] mediaBuyStore.backfill failed: ${msg}`);
  }
}

/**
 * Auto-hydrate helper. Before invoking a publisher's mutating handler,
 * walk the request's resource references and attach the full wire
 * resource (including `ctx_metadata`) to each. Mutates the request in
 * place — adds an extra typed field alongside the original id.
 *
 * For `createMediaBuy`: walks `req.packages`, hydrates each with
 * `pkg.product = { ...resource, ctx_metadata }` keyed by `pkg.product_id`.
 *
 * Failures are logged + swallowed; the publisher still receives the
 * un-hydrated request and can fall back to its own DB.
 */
async function hydratePackagesWithProducts(
  store: CtxMetadataStore | undefined,
  accountId: string | undefined,
  packages: unknown[] | undefined,
  logger: AdcpLogger,
  legacyFormatConverter: LegacyFormatConverter | undefined
): Promise<void> {
  if (!store || !accountId || !packages || packages.length === 0) return;
  const refs: Array<{ kind: 'product'; id: string }> = [];
  for (const pkg of packages) {
    if (pkg == null || typeof pkg !== 'object') continue;
    const productId = (pkg as Record<string, unknown>)['product_id'];
    if (typeof productId === 'string' && productId.length > 0) {
      refs.push({ kind: 'product', id: productId });
    }
  }
  if (refs.length === 0) return;
  let entries: ReadonlyMap<string, { value: unknown; resource?: unknown }>;
  try {
    entries = await store.bulkGetEntries(accountId, refs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(`[adcp/decisioning] auto-hydrate bulkGet failed: ${msg}`);
    return;
  }
  for (const pkg of packages) {
    if (pkg == null || typeof pkg !== 'object') continue;
    const productId = (pkg as Record<string, unknown>)['product_id'];
    if (typeof productId !== 'string') continue;
    const entry = entries.get(`product:${productId}`);
    if (!entry?.resource || typeof entry.resource !== 'object') continue;
    let hydrated: Record<string, unknown>;
    try {
      const storedResource = entry.resource as Record<string, unknown>;
      const { [STORED_LEGACY_FORMAT_ROUTES]: storedLegacyFormatRoutes, ...resource } = storedResource;
      hydrated = asCanonicalSemanticServerRequest(resource, 'hydrate_product', legacyFormatConverter) as Record<
        string,
        unknown
      >;
      restoreStoredLegacyFormatRoutes(hydrated, storedLegacyFormatRoutes);
    } catch {
      logger.warn(
        `[adcp/decisioning] auto-hydrate product:${productId} skipped: stored creative format has no canonical representation`
      );
      continue;
    }
    if (entry.value !== null && entry.value !== undefined) {
      hydrated['ctx_metadata'] = entry.value;
    }
    Object.defineProperty(hydrated, '__adcp_hydrated__', {
      value: true,
      enumerable: false,
      writable: false,
      configurable: false,
    });
    // Non-enumerable: see hydrateSingleResource for rationale (no leak via
    // JSON.stringify / spread / Object.entries; direct access works).
    Object.defineProperty(pkg, 'product', {
      value: hydrated,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }
}

/**
 * Auto-hydrate one resource referenced by id at the top level of a request.
 *
 * Generalization of {@link hydratePackagesWithProducts} for verbs whose
 * primary resource lives directly on the request body (`update_media_buy`,
 * `provide_performance_feedback`, `activate_signal`, `acquire_rights`).
 * Walks the store for `(kind, id)`, attaches `target[attachField] =
 * { ...resource, ctx_metadata }` when the entry has a wire resource.
 *
 * ## Error contract on missing references
 *
 * **Misses are silent. The handler runs anyway with `target[attachField]`
 * undefined.** This is deliberate — the framework cache is a *hint*, not
 * the source of truth. A miss can mean any of:
 *
 *   1. The buyer never called the discovery verb in this session (cold
 *      start, fresh tenant). Hydration is purely additive context; the
 *      publisher's own DB is authoritative for whether the id exists.
 *   2. The cache evicted (TTL, LRU). Same: publisher's DB stays the
 *      source of truth.
 *   3. The buyer truly referenced an unknown id. The publisher SHOULD
 *      reject this — see the handler-side guard pattern below.
 *
 * Adopters who want strict existence checks (option 1: framework throws
 * `PRODUCT_NOT_FOUND` / `MEDIA_BUY_NOT_FOUND` and the handler never runs)
 * implement that check inside the handler:
 *
 * ```ts
 * updateMediaBuy: async (id, patch, ctx) => {
 *   // Hydration miss + DB miss = unknown to this seller.
 *   if (!patch.media_buy && !(await db.findMediaBuy(id))) {
 *     throw new MediaBuyNotFoundError({ message: `media_buy ${id} not found` });
 *   }
 *   // ...
 * }
 * ```
 *
 * The framework cannot distinguish (1)/(2) from (3) without consulting the
 * publisher's DB, which is exactly what the handler does. Erroring at the
 * framework layer would force every adopter to manage cache warmth or
 * pre-load every media_buy into the cache before serving traffic — wrong
 * default for a hint-based cache.
 *
 * ## Field semantics on the hydrated value
 *
 * The attached field is **non-enumerable** so accidental serialization
 * (`JSON.stringify(req)`, spread `{...req}`, `Object.entries(req)`)
 * doesn't leak the publisher's `ctx_metadata` blob into request-side audit
 * sinks. Direct property access (`req.media_buy.ctx_metadata`) still
 * works; the field is invisible only to enumeration-based serializers.
 *
 * Hydrated fields carry a `__adcp_hydrated__: true` non-enumerable marker
 * so handler authors and middleware can disambiguate "publisher passed it"
 * from "framework attached it" — the field is **advisory context only**;
 * the wire contract is defined by the spec request fields, not by what
 * the SDK happens to attach.
 *
 * Store-fetch failures (Postgres unavailable, etc.) are logged + swallowed.
 * Hydration must NEVER break a successful dispatch — same posture as a
 * cache miss.
 */
async function hydrateSingleResource(
  store: CtxMetadataStore | undefined,
  accountId: string | undefined,
  kind: ResourceKind,
  id: string | undefined,
  attachField: string,
  target: unknown,
  logger: AdcpLogger,
  legacyFormatConverter?: LegacyFormatConverter
): Promise<void> {
  if (!store || !accountId || !id || target == null || typeof target !== 'object') return;
  let entry: { value: unknown; resource?: unknown } | undefined;
  try {
    entry = await store.getEntry(accountId, kind, id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(`[adcp/decisioning] auto-hydrate ${kind}:${id} failed: ${msg}`);
    return;
  }
  if (!entry?.resource || typeof entry.resource !== 'object') return;
  let hydrated: Record<string, unknown>;
  if (legacyFormatConverter !== undefined || kind === 'media_buy' || kind === 'package' || kind === 'creative') {
    try {
      hydrated = asCanonicalSemanticServerRequest(entry.resource, `hydrate_${kind}`, legacyFormatConverter) as Record<
        string,
        unknown
      >;
    } catch {
      logger.warn(
        `[adcp/decisioning] auto-hydrate ${kind}:${id} skipped: stored creative format has no canonical representation`
      );
      return;
    }
  } else {
    hydrated = { ...(entry.resource as Record<string, unknown>) };
  }
  if (entry.value !== null && entry.value !== undefined) {
    hydrated['ctx_metadata'] = entry.value;
  }
  Object.defineProperty(hydrated, '__adcp_hydrated__', {
    value: true,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  // Attach as non-enumerable so JSON.stringify(req), spread {...req}, and
  // Object.entries(req) do NOT carry the publisher's ctx_metadata blob into
  // log lines, audit sinks, or replay payloads. Direct access (req.foo)
  // still works.
  Object.defineProperty(target, attachField, {
    value: hydrated,
    enumerable: false,
    writable: true,
    configurable: true,
  });
}

/**
 * Spec `x-entity` annotation → SDK `ResourceKind`. The SDK only hydrates
 * resource kinds it has a backing store for; unmapped entities (e.g.
 * `vendor_pricing_option`, `governance_plan`) are gracefully skipped.
 *
 * The annotation acts as a renaming-firewall: if the spec renames
 * `media_buy_id` → `mediabuy_id`, the `x-entity: "media_buy"` tag travels
 * with the field and the codegen step in `scripts/generate-entity-hydration.ts`
 * picks up the new field name automatically — no SDK code change required.
 *
 * Adding a new `ResourceKind` for hydration is a coordinated change: add
 * it to `ResourceKind` (in `ctx-metadata/store.ts`) and to this map.
 */
/** @internal Exported for the coverage test in `test/lib/x-entity-hydration.test.js`. */
export const ENTITY_TO_RESOURCE_KIND: Readonly<Record<string, ResourceKind>> = {
  media_buy: 'media_buy',
  package: 'package',
  creative: 'creative',
  audience: 'audience',
  // Spec quirk: `signal_activation_id` is a SEPARATE entity from `signal`
  // (per AdCP `core/x-entity-types.json` — the activation handle is
  // scoped to the issuing signals agent, not interchangeable with the
  // catalog's `signal_id`). The SDK collapses them onto the existing
  // `signal` ResourceKind for backward-compat: adopters already seed
  // the cache keyed by `signal_agent_segment_id` under `kind: 'signal'`.
  // Splitting `signal_activation` to its own ResourceKind would orphan
  // those entries. Tracked upstream — file an `adcp` issue if/when this
  // collapse causes confusion.
  signal_activation_id: 'signal',
  rights_grant: 'rights_grant',
  property_list: 'property_list',
  collection_list: 'collection_list',
  account: 'account',
  product: 'product',
  // SI session lifecycle, hydrated on `si_send_message` /
  // `si_terminate_session` from the entry the framework auto-stores after
  // `si_initiate_session`. See `buildSponsoredIntelligenceHandlers`.
  si_session: 'si_session',
};

/**
 * `x-entity` values the SDK does NOT hydrate today — graceful skip rather
 * than failure. Entries here are documented intentional skips so a future
 * code reader can distinguish "we forgot to map this" from "the SDK
 * doesn't model this kind."
 *
 * The codegen-derived `TOOL_ENTITY_FIELDS` map carries every `x-entity`
 * the spec emits on dispatchable tools (webhook-only payloads like
 * `creative_approval` are filtered out at codegen time); this allowlist
 * + `ENTITY_TO_RESOURCE_KIND` together must cover the full set,
 * enforced by a test (`test/lib/x-entity-hydration.test.js`) that
 * imports both.
 *
 * @internal Exported for the coverage test; not part of the public API.
 */
export const INTENTIONALLY_UNHYDRATED_ENTITIES: ReadonlySet<string> = new Set([
  // Governance budget periods have no ResourceKind or standalone hydration operation.
  'governance_budget_period',
  'vendor_pricing_option', // Scoped to issuing vendor agent; adopters seed pricing context themselves.
  'governance_plan', // No SDK ResourceKind yet; campaign-governance follow-up.
  'governance_check', // Transient request envelope; not stored.
  'event_source', // No SDK ResourceKind yet.
  'offering', // SI offering catalog; correlation handled by brand-side `offering_token`, not framework hydration.
  'rights_holder_brand', // Read-through `get_brand_identity`; not separately stored.
  'advertiser_brand', // Same as above.
  'transformer', // Creative build capability catalog entry; no ctx-metadata ResourceKind yet.
  'build_variant', // Build lineage/refinement handle; no ctx-metadata ResourceKind yet.
  'served_variant', // Agent-scoped delivery execution; creative delivery/preview owns its lookup semantics.
  'task', // Protocol task reconciliation id; task registry handles lookup, not ctx_metadata hydration.
  'proposal', // ProposalStore owns proposal lifecycle/CAS; ctx-metadata hydration would bypass those controls.
  'governance_adjustment', // Durable governance receipt identifier; no SDK ResourceKind/store yet.
  'governance_outcome', // Durable governance receipt identifier; no SDK ResourceKind/store yet.
  'seller_adjustment', // Seller-authored adjustment reference; resolved by governance workflows, not ctx metadata.
  'reporting_revision', // Reporting status/receipt handlers own revision lookup; no ctx-metadata ResourceKind yet.
  'media_buy_issue', // AdCP 3.3 get_media_buy_issue id; seller-owned issue state, no ctx-metadata ResourceKind yet.
]);

/**
 * Per-tool, per-field destination property name for hydrated resources.
 *
 * The hydrator's default is to derive the destination from the field name
 * by stripping the `_id` suffix (e.g. `media_buy_id` → attach as
 * `params.media_buy`). Three cases need explicit overrides because their
 * historical attach-fields don't match that convention — adopters already
 * read these in handler code and a rename would be wire-visible behavior:
 *
 *   - `acquire_rights.rights_id` → `params.rights` (NOT `rights_grant`).
 *     Predates the entity-driven hydrator. Kept for backward-compat.
 *   - `activate_signal.signal_agent_segment_id` → `params.signal`
 *     (NOT `signal_agent_segment` — `_id` suffix isn't on the boundary
 *     the convention strips).
 *   - `update_rights.rights_id` → `params.rights_grant` (NOT `rights`).
 *     Diverges from `acquire_rights`'s historical `params.rights` because
 *     the wire payloads model different things — acquire takes an
 *     offering selection, update modifies an existing grant.
 *
 * Other tools either follow the convention (`update_media_buy`,
 * `provide_performance_feedback`) or don't currently have hydration
 * registered (the unmapped `x-entity` skips above).
 */
const HYDRATION_ATTACH_FIELD_OVERRIDES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  acquire_rights: { rights_id: 'rights' },
  activate_signal: { signal_agent_segment_id: 'signal' },
  update_rights: { rights_id: 'rights_grant' },
};

function deriveAttachField(toolName: string, field: string): string {
  const override = HYDRATION_ATTACH_FIELD_OVERRIDES[toolName]?.[field];
  if (override) return override;
  // Default: strip the `_id` suffix so `media_buy_id` → `media_buy`,
  // `creative_id` → `creative`, etc. This is the convention every existing
  // hydration call site followed before the schema-driven refactor.
  return field.endsWith('_id') ? field.slice(0, -3) : field;
}

/**
 * Schema-driven auto-hydration for a tool's request payload.
 *
 * Walks the codegen-derived `TOOL_ENTITY_FIELDS` table for the named tool,
 * looks up each spec-tagged identifier on `params`, maps the `x-entity`
 * annotation to a `ResourceKind`, and attaches the resolved record at the
 * conventional destination field. Replaces the four hand-rolled
 * `hydrateSingleResource` call sites that hardcoded `(field_name, kind)`
 * pairs and were vulnerable to a silent break under a future spec rename
 * (protocol-expert review of #1086 → tracked as #1109).
 */
async function hydrateForTool(
  store: CtxMetadataStore | undefined,
  accountId: string | undefined,
  toolName: string,
  params: unknown,
  logger: AdcpLogger,
  legacyFormatConverter?: LegacyFormatConverter
): Promise<void> {
  if (!store || !accountId || params == null || typeof params !== 'object') return;
  const fields = TOOL_ENTITY_FIELDS[toolName];
  if (!fields || fields.length === 0) return;
  const paramsRecord = params as Record<string, unknown>;
  for (const { field, xEntity } of fields) {
    const id = paramsRecord[field];
    if (typeof id !== 'string' || id.length === 0) continue;
    const kind = ENTITY_TO_RESOURCE_KIND[xEntity];
    if (!kind) continue; // Unknown entity — graceful skip; don't break unknown verbs.
    const attachField = deriveAttachField(toolName, field);
    await hydrateSingleResource(store, accountId, kind, id, attachField, params, logger, legacyFormatConverter);
  }
}

/**
 * Extract the buyer's push-notification webhook config from a request body
 * and validate the URL + token against SSRF / replay primitives.
 *
 * AdCP wire requests for HITL tools carry `push_notification_config: { url,
 * token? }`. The buyer-supplied URL is attacker-controllable — without
 * validation, a buyer with `create_media_buy` access can force the agent
 * process to POST signed payloads to internal admin endpoints, AWS metadata
 * (`http://169.254.169.254/`), or RFC 1918 private ranges. Validation
 * gates here:
 *
 * 1. **Scheme**: `https://` only in production; `http://` allowed when
 *    `NODE_ENV` ∈ {test, development} OR the operator opts in via
 *    `ADCP_DECISIONING_ALLOW_HTTP_WEBHOOKS=1`. Same allowlist pattern as
 *    the in-memory task registry.
 * 2. **Host**: rejects IP-literals targeting RFC 1918 private ranges
 *    (10/8, 172.16/12, 192.168/16), link-local (169.254/16, fe80::/10),
 *    loopback (127/8, ::1), CGNAT (100.64/10), and unspecified addresses
 *    (0.0.0.0, ::). Rejects bare hostnames `localhost` / `0`.
 * 3. **Token shape**: enforces the protocol's 16–4096 character bounds and
 *    rejects control characters. Oversized tokens combined with a malicious
 *    URL would inflate webhook payload size; control characters break log
 *    redaction.
 *
 * Adopters who need stricter rules (host allowlist) can re-validate
 * inside their `taskWebhookEmitter` impl. Adopters needing to relax for
 * legitimate internal-network test setups use the env-var ack.
 *
 * **DNS rebinding caveat.** This validator only inspects the literal
 * hostname/IP in the URL. A buyer registers `https://rebind.attacker.com/`
 * whose A-record returns `8.8.8.8` at validate time and `127.0.0.1` /
 * `169.254.169.254` at fetch time bypasses this layer. The framework's
 * own `serve({ webhooks })`-wired emitter (RFC 9421-signed delivery via
 * `WebhookManager`) re-resolves the host at fetch time and DOES NOT
 * pin-and-bind to the validate-time IP. Adopters wiring a custom
 * `taskWebhookEmitter` SHOULD pin the resolved IP at validate time and
 * connect to that specific IP, OR run all webhook delivery through a
 * forward proxy with an egress allowlist. Tracking issue:
 * `adcp-client#TBD` for framework-side pin-and-bind.
 *
 * On rejection, throws `AdcpError('INVALID_REQUEST', { field })` so the
 * buyer sees the bad config at the request boundary. Previous silent-skip
 * posture lost buyer visibility.
 */
function extractPushConfig(
  params: unknown,
  _logger: AdcpLogger,
  opts: { allowPrivateWebhookUrls?: boolean } = {}
): { url?: string; token?: string; operationId?: string; signingProfile?: 'adcp/webhook-signing/v1' | 'web-bot-auth' } {
  if (!params || typeof params !== 'object') return {};
  const cfg = (params as { push_notification_config?: unknown }).push_notification_config;
  // `undefined` is the one supplied value that preserves the absent-config
  // polling semantics. Every other supplied shape is an attempt to opt into
  // terminal delivery and must fail visibly instead of being silently
  // reinterpreted as polling-only when request validation is disabled.
  if (cfg === undefined) return {};
  if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new AdcpError('INVALID_REQUEST', {
      message: 'push_notification_config must be an object',
      field: 'push_notification_config',
    });
  }
  const cfgObj = cfg as { url?: unknown; token?: unknown; operation_id?: unknown; signing_profile?: unknown };
  if (
    cfgObj.signing_profile !== undefined &&
    !['adcp/webhook-signing/v1', 'web-bot-auth'].includes(cfgObj.signing_profile as string)
  )
    throw new AdcpError('INVALID_REQUEST', {
      message: 'Unsupported webhook signing profile',
      field: 'push_notification_config.signing_profile',
    });
  const rawUrl = cfgObj.url;
  const rawToken = cfgObj.token;
  const rawOperationId = cfgObj.operation_id;

  if (typeof rawUrl !== 'string') {
    throw new AdcpError('INVALID_REQUEST', {
      message: 'push_notification_config.url rejected: url must be a string',
      field: 'push_notification_config.url',
    });
  }
  const validation = validatePushNotificationUrl(rawUrl, { allowPrivate: opts.allowPrivateWebhookUrls === true });
  if (!validation.ok) {
    // Fail fast: buyers thought they wired push and never saw it under
    // the previous silent-skip posture. Rejecting upfront with
    // `INVALID_REQUEST` and `field: 'push_notification_config.url'`
    // surfaces the problem at the request boundary so buyers can fix
    // their config before relying on webhooks. Buyers can still poll
    // via `tasks_get` if they need a fallback path.
    throw new AdcpError('INVALID_REQUEST', {
      message: `push_notification_config.url rejected: ${validation.reason}`,
      field: 'push_notification_config.url',
    });
  }
  const url = rawUrl;

  let token: string | undefined;
  if (Object.prototype.hasOwnProperty.call(cfgObj, 'token')) {
    if (typeof rawToken !== 'string') {
      throw new AdcpError('INVALID_REQUEST', {
        message: 'push_notification_config.token rejected: token must be a string',
        field: 'push_notification_config.token',
      });
    }
    const validation = validatePushNotificationToken(rawToken);
    if (!validation.ok) {
      throw new AdcpError('INVALID_REQUEST', {
        message: `push_notification_config.token rejected: ${validation.reason}`,
        field: 'push_notification_config.token',
      });
    }
    token = rawToken;
  }

  let operationId: string | undefined;
  if (Object.prototype.hasOwnProperty.call(cfgObj, 'operation_id')) {
    if (typeof rawOperationId !== 'string') {
      throw new AdcpError('INVALID_REQUEST', {
        message: 'push_notification_config.operation_id rejected: operation_id must be a string',
        field: 'push_notification_config.operation_id',
      });
    }
    const validation = validatePushNotificationOperationId(rawOperationId);
    if (!validation.ok) {
      throw new AdcpError('INVALID_REQUEST', {
        message: `push_notification_config.operation_id rejected: ${validation.reason}`,
        field: 'push_notification_config.operation_id',
      });
    }
    operationId = rawOperationId;
  }

  return {
    ...(cfgObj.signing_profile !== undefined && {
      signingProfile: cfgObj.signing_profile as 'adcp/webhook-signing/v1' | 'web-bot-auth',
    }),
    ...(url !== undefined && { url }),
    ...(token !== undefined && { token }),
    ...(operationId !== undefined && { operationId }),
  };
}

interface UrlValidationResult {
  ok: boolean;
  reason?: string;
}

function validatePushNotificationUrl(rawUrl: string, opts: { allowPrivate?: boolean } = {}): UrlValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'malformed URL' };
  }

  const allowHttp =
    process.env.NODE_ENV === 'test' ||
    process.env.NODE_ENV === 'development' ||
    process.env.ADCP_DECISIONING_ALLOW_HTTP_WEBHOOKS === '1';

  if (parsed.protocol === 'http:' && !allowHttp) {
    return {
      ok: false,
      reason: 'http:// scheme not allowed (use https:// or set ADCP_DECISIONING_ALLOW_HTTP_WEBHOOKS=1)',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `unsupported scheme "${parsed.protocol}" (only http: / https:)` };
  }

  // Adopter-set flag bypasses ONLY the private-IP / loopback rejection.
  // Malformed-URL and scheme checks above always fire — the relaxation
  // is scoped to "let sandbox webhook receivers bind to loopback" not
  // "trust everything." See CreateAdcpServerFromPlatformOptions.
  if (opts.allowPrivate === true) {
    return { ok: true };
  }

  // Node's `URL.hostname` returns IPv6 literals WITH brackets — so
  // `https://[::1]/` yields `[::1]`. Strip them so our IPv6 checks below
  // can match the unbracketed form. (`URL.host` includes the port, which
  // we don't want here.)
  let host = parsed.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (host === '' || host === 'localhost' || host === '0') {
    return { ok: false, reason: `host "${host}" rejected (loopback / unspecified)` };
  }

  // Note on IPv4 alternate forms (integer `2130706433`, hex `0x7f000001`,
  // octal `0177.0.0.1`): Node's WHATWG URL parser canonicalizes all of
  // these to dotted-decimal before we see `parsed.hostname`. So
  // `https://2130706433/` arrives here with host `127.0.0.1` and falls
  // through to the dotted-decimal range check below. Defense-in-depth
  // alternate-form regex rejectors are not needed at this layer.

  // IPv4 dotted-decimal check
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10) return { ok: false, reason: 'RFC 1918 private range 10/8 rejected' };
    if (a === 127) return { ok: false, reason: 'loopback range 127/8 rejected' };
    if (a === 0) return { ok: false, reason: 'unspecified range 0/8 rejected' };
    if (a === 169 && b === 254) return { ok: false, reason: 'link-local 169.254/16 rejected (cloud metadata)' };
    if (a === 172 && b >= 16 && b <= 31) return { ok: false, reason: 'RFC 1918 private range 172.16/12 rejected' };
    if (a === 192 && b === 168) return { ok: false, reason: 'RFC 1918 private range 192.168/16 rejected' };
    if (a === 100 && b >= 64 && b <= 127) return { ok: false, reason: 'CGNAT range 100.64/10 rejected' };
    if (a >= 224) return { ok: false, reason: 'multicast / reserved range rejected' };
  }

  // IPv6 literal check — Node strips brackets so we match unbracketed forms.
  // A hostname containing `:` is an IPv6 literal (DNS hostnames disallow `:`).
  if (host.includes(':')) {
    // Loopback + unspecified — exact match
    if (host === '::1') return { ok: false, reason: 'IPv6 loopback ::1 rejected' };
    if (host === '::') return { ok: false, reason: 'IPv6 unspecified :: rejected' };
    // Link-local fe80::/10 — match strict prefix `fe80:` (not just `fe80`)
    if (host.startsWith('fe80:')) {
      return { ok: false, reason: 'IPv6 link-local fe80::/10 rejected' };
    }
    // Unique-local fc00::/7 — match strict prefix `fc` or `fd` followed
    // by exactly one more hex char (so fc00:, fcab:, fd00:, fdef:) and
    // then `:`. Old check `host.startsWith('fc')` would match the
    // hostname-not-IP `fc-cdn.example.com`; since IPv6 hostnames always
    // contain `:`, restrict to literals where char[2] is hex + `:`.
    if (/^f[cd][0-9a-f]{2}:/.test(host)) {
      return { ok: false, reason: 'IPv6 unique-local fc00::/7 rejected' };
    }
    // IPv4-mapped IPv6 — `::ffff:127.0.0.1` or `::ffff:7f00:0001`. Either
    // form: extract the embedded IPv4 (if dotted) or the last 32 bits and
    // re-run the IPv4 range checks. Simpler: reject any `::ffff:` prefix
    // pointing to a private IPv4 by recursive validation.
    const v4MappedMatch = host.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
    if (v4MappedMatch) {
      const inner = v4MappedMatch[1];
      const innerCheck = validatePushNotificationUrl(`http://${inner}/`);
      if (!innerCheck.ok) {
        return { ok: false, reason: `IPv4-mapped IPv6 ${host}: ${innerCheck.reason}` };
      }
    }
    // Hex IPv4-mapped form (`::ffff:7f00:0001`): match the 32-bit
    // suffix and convert to dotted form for re-check.
    const v4MappedHexMatch = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (v4MappedHexMatch) {
      const high = parseInt(v4MappedHexMatch[1]!, 16);
      const low = parseInt(v4MappedHexMatch[2]!, 16);
      const dotted = `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
      const innerCheck = validatePushNotificationUrl(`http://${dotted}/`);
      if (!innerCheck.ok) {
        return { ok: false, reason: `IPv4-mapped IPv6 ${host}: ${innerCheck.reason}` };
      }
    }
  }

  return { ok: true };
}

const TOKEN_MIN_LENGTH = 16;
const TOKEN_MAX_LENGTH = 4096;
const TOKEN_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PUSH_OPERATION_ID_RE = /^[A-Za-z0-9_.:-]{1,255}$/;

function validatePushNotificationToken(token: string): UrlValidationResult {
  if (token.length < TOKEN_MIN_LENGTH) {
    return { ok: false, reason: `token shorter than ${TOKEN_MIN_LENGTH} chars` };
  }
  if (token.length > TOKEN_MAX_LENGTH) {
    return { ok: false, reason: `token longer than ${TOKEN_MAX_LENGTH} chars` };
  }
  if (TOKEN_CONTROL_CHAR_RE.test(token)) {
    return { ok: false, reason: 'token contains control characters' };
  }
  return { ok: true };
}

function validatePushNotificationOperationId(operationId: string): UrlValidationResult {
  if (!PUSH_OPERATION_ID_RE.test(operationId)) {
    return { ok: false, reason: `operation_id must match ${PUSH_OPERATION_ID_RE.source}` };
  }
  return { ok: true };
}

function buildProposalNegotiationHandlers<P extends DecisioningPlatform<any, any>>(
  platform: P,
  taskRegistry: TaskRegistry,
  taskWebhookEmit: NonNullable<HandlerContext<Account>['emitWebhook']> | undefined,
  observability: DecisioningObservabilityHooks | undefined,
  logger: AdcpLogger,
  pushOpts: {
    allowPrivateWebhookUrls: boolean;
    autoEmitCompletionWebhooks: boolean;
    serverAdcpVersion: string;
    externalPushSettlement?: TaskPushBindingSupport;
  },
  ctxFor: CtxForFn
): ProposalNegotiationHandlers<Account> | undefined {
  const lifecycle = platform.mediaBuyLifecycle;
  if (!lifecycle?.refineProposals) return undefined;
  if (!lifecycle.proposalRefinement) {
    throw new PlatformConfigError(
      'mediaBuyLifecycle.refineProposals requires mediaBuyLifecycle.proposalRefinement capability metadata'
    );
  }

  return {
    capabilities: lifecycle.proposalRefinement,
    resolveScope: ctx => {
      const accountId = ctx.account?.id;
      if (!accountId) {
        throw missingAccountError('refine_proposals', platform.accounts.resolution);
      }
      const principalId = authenticatedPrincipalFor(ctx);
      if (!principalId) {
        throw new AdcpError('AUTH_REQUIRED', {
          message: 'refine_proposals requires an authenticated buyer principal',
          recovery: 'correctable',
        });
      }
      return { tenant_id: accountId, account_id: accountId, principal_id: principalId };
    },
    refineProposals: async (params, ctx) => {
      const request = params as unknown as Readonly<Record<string, unknown>>;
      const reqCtx = ctxFor(ctx, request);
      if (!reqCtx.account?.id) {
        throw missingAccountError('refine_proposals', platform.accounts.resolution);
      }
      return projectSync(
        async () => {
          const push = extractPushConfig(request, logger, {
            allowPrivateWebhookUrls: pushOpts.allowPrivateWebhookUrls,
          });
          const hitlOpts: DispatchHitlOpts = {
            tool: 'refine_proposals',
            accountId: reqCtx.account.id,
            ownerScope: taskOwnerScopeFor(ctx, reqCtx.account.id),
            pushNotificationUrl: push.url,
            pushNotificationSigningProfile: push.signingProfile,
            pushNotificationToken: push.token,
            pushNotificationOperationId: push.operationId,
            servedAdcpVersion: ctx.servedAdcpVersion,
            emitWebhook: taskWebhookEmit ?? ctx.emitWebhook,
            autoEmitCompletion: pushOpts.autoEmitCompletionWebhooks,
            serverAdcpVersion: pushOpts.serverAdcpVersion,
            externalPushSettlement: pushOpts.externalPushSettlement,
            observability,
            logger,
          };
          armTaskHandoffPreflight(reqCtx, taskRegistry, hitlOpts);
          const result = await lifecycle.refineProposals!(params, reqCtx);
          return routeIfHandoff(taskRegistry, hitlOpts, result, value => value);
        },
        value => value
      );
    },
  };
}

function buildMediaBuyHandlers<P extends DecisioningPlatform<any, any>>(
  platform: P,
  taskRegistry: TaskRegistry,
  taskWebhookEmit: NonNullable<HandlerContext<Account>['emitWebhook']> | undefined,
  observability: DecisioningObservabilityHooks | undefined,
  logger: AdcpLogger,
  pushOpts: {
    allowPrivateWebhookUrls: boolean;
    autoEmitCompletionWebhooks: boolean;
    serverAdcpVersion: string;
    externalPushSettlement?: TaskPushBindingSupport;
  },
  ctxFor: CtxForFn,
  ctxMetadataStore: CtxMetadataStore | undefined,
  mediaBuyStore: MediaBuyStore | undefined,
  proposalStore: import('../proposal').ProposalStore | undefined,
  legacyFormatConverter: LegacyFormatConverter | undefined,
  legacyFormatResolver: LegacyFormatResolver | undefined,
  legacyFormatResolverOptions: { timeoutMs: number; concurrency: number },
  canonicalFormatLegacyResolver: CanonicalFormatLegacyResolver | undefined,
  creativeWireMode: 'canonical' | 'legacy'
): MediaBuyHandlers<Account> | undefined {
  const sales = platform.sales;
  const lifecycle = platform.mediaBuyLifecycle;
  const reporting = platform.reporting;
  const liveMediaBuyDelivery = lifecycle?.getMediaBuyDelivery ?? sales?.getMediaBuyDelivery;
  const getMediaBuyDelivery = liveMediaBuyDelivery ?? reporting?.getMediaBuyDelivery;
  const getMediaBuys = lifecycle?.getMediaBuys ?? sales?.getMediaBuys;
  const proposalManager = (platform as { proposalManager?: import('../proposal').ProposalManager }).proposalManager;
  // Without a legacy sales surface, compact lifecycle, or proposal manager,
  // there's nothing to dispatch.
  if (!sales && !lifecycle && !proposalManager && !reporting) return undefined;

  const dispatchCompactMutation = async <TResult>(
    tool: string,
    params: Readonly<Record<string, unknown>>,
    ctx: HandlerContext<Account>,
    invoke: (reqCtx: RequestContext<Account>) => Promise<TResult | TaskHandoff<TResult>>
  ) => {
    return projectSync(
      async () => {
        if (ctx.authInfo === undefined && ctx.agent === undefined) {
          throw new AdcpError('AUTH_MISSING', {
            message: `${tool} requires an authenticated buyer principal`,
            recovery: 'correctable',
          });
        }
        const accountId = ctx.account?.id;
        if (!accountId) {
          throw missingAccountError(tool, platform.accounts.resolution);
        }
        const principalId = authenticatedPrincipalFor(ctx);
        if (!principalId) {
          throw new AdcpError('AUTH_MISSING', {
            message: `${tool} requires an authenticated buyer principal`,
            recovery: 'correctable',
          });
        }
        const callerMutationScope = Object.freeze({
          tenant_id: accountId,
          account_id: accountId,
          principal_id: principalId,
        });
        const reqCtx = ctxFor({ ...ctx, callerMutationScope }, params);
        const push = extractPushConfig(params, logger, {
          allowPrivateWebhookUrls: pushOpts.allowPrivateWebhookUrls,
        });
        const hitlOpts: DispatchHitlOpts = {
          tool,
          accountId,
          ownerScope: taskOwnerScopeFor(ctx, accountId),
          pushNotificationUrl: push.url,
          pushNotificationSigningProfile: push.signingProfile,
          pushNotificationToken: push.token,
          pushNotificationOperationId: push.operationId,
          servedAdcpVersion: ctx.servedAdcpVersion,
          emitWebhook: taskWebhookEmit ?? ctx.emitWebhook,
          autoEmitCompletion: pushOpts.autoEmitCompletionWebhooks,
          serverAdcpVersion: pushOpts.serverAdcpVersion,
          externalPushSettlement: pushOpts.externalPushSettlement,
          observability,
          logger,
        };
        armTaskHandoffPreflight(reqCtx, taskRegistry, hitlOpts);
        const result = await invoke(reqCtx);
        return routeIfHandoff(taskRegistry, hitlOpts, result, value => value);
      },
      value => value
    );
  };

  const reportingContext = (
    tool: 'get_media_buy_delivery' | 'get_reporting_status' | 'sync_reporting_status' | 'sync_reporting_receipts',
    params: Readonly<Record<string, unknown>>,
    ctx: HandlerContext<Account>
  ): RequestContext<Account> => {
    if (ctx.authInfo === undefined && ctx.agent === undefined) {
      throw new AdcpError('AUTH_MISSING', {
        message: `${tool} requires an authenticated buyer principal`,
        recovery: 'correctable',
      });
    }
    if (!ctx.account?.id) throw missingAccountError(tool, platform.accounts.resolution);
    const context = ctxFor(ctx, params);
    if (tool === 'get_reporting_status' || tool === 'sync_reporting_status') {
      Object.assign(context, { signal: ctx.signal });
    }
    return context;
  };

  // Core lifecycle methods are optional on the SalesPlatform interface
  // (#1341) — the per-specialism mapping in `RequiredPlatformsFor<S>`
  // enforces "you claimed `sales-non-guaranteed`, therefore you must
  // implement getProducts" at the type level, while specialisms whose
  // upstream owns bidding (`sales-social`) skip them entirely. The
  // dispatcher mirrors that with conditional spreads — we don't register
  // a wire handler when the platform method is absent, so the merge seam
  // (`opts.legacyHandlers.mediaBuy.X`) can supply it OR the framework returns
  // `METHOD_NOT_FOUND` from `tools/list` for the unsupported tool.
  return {
    ...(lifecycle?.listProducts && {
      listProducts: async (...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['listProducts']>>) => {
        const reqCtx = ctxFor(ctx, params);
        return projectSync(
          () => lifecycle.listProducts!(params, reqCtx),
          value => value
        );
      },
    }),
    ...(lifecycle?.listCollections && {
      listCollections: async (
        ...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['listCollections']>>
      ) =>
        projectSync(
          () => lifecycle.listCollections!(params, ctxFor(ctx, params)),
          value => value
        ),
    }),
    ...(lifecycle?.listProposals && {
      listProposals: async (...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['listProposals']>>) =>
        projectSync(
          () => lifecycle.listProposals!(params, ctxFor(ctx, params)),
          value => value
        ),
    }),
    ...(lifecycle?.requestProposals && {
      requestProposals: async (
        ...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['requestProposals']>>
      ) =>
        dispatchCompactMutation('request_proposals', params, ctx, reqCtx =>
          lifecycle.requestProposals!(params, reqCtx)
        ),
    }),
    ...(lifecycle?.declineProposals && {
      declineProposals: async (
        ...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['declineProposals']>>
      ) =>
        dispatchCompactMutation('decline_proposals', params, ctx, reqCtx =>
          lifecycle.declineProposals!(params, reqCtx)
        ),
    }),
    ...(lifecycle?.buyProducts && {
      buyProducts: async (...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['buyProducts']>>) =>
        dispatchCompactMutation('buy_products', params, ctx, reqCtx => lifecycle.buyProducts!(params, reqCtx)),
    }),
    ...(lifecycle?.acceptProposal && {
      acceptProposal: async (...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['acceptProposal']>>) =>
        dispatchCompactMutation('accept_proposal', params, ctx, reqCtx => lifecycle.acceptProposal!(params, reqCtx)),
    }),
    ...(lifecycle?.controlMediaBuy && {
      controlMediaBuy: async (
        ...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['controlMediaBuy']>>
      ) =>
        dispatchCompactMutation('control_media_buy', params, ctx, reqCtx => lifecycle.controlMediaBuy!(params, reqCtx)),
    }),
    ...((sales?.getProducts || proposalManager) && {
      getProducts: async (...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['getProducts']>>) => {
        const responseWireMode = creativeWireModeForRequest(
          ctx,
          creativeWireMode,
          params as Readonly<Record<string, unknown>>
        );
        const canonicalParams = asCanonicalGetProductsRequest(params as unknown as Record<string, unknown>);
        const reqCtx = ctxFor(ctx, params as Readonly<Record<string, unknown>>);
        // Validate once before either proposal-finalize interception or normal
        // getProducts dispatch. Finalization is adopter-controlled and can
        // commit side effects, so malformed/unsafe buyer delivery config must
        // not reach it.
        const pushOrError = await projectSync<
          ReturnType<typeof extractPushConfig>,
          ReturnType<typeof extractPushConfig>
        >(
          async () =>
            extractPushConfig(params, logger, {
              allowPrivateWebhookUrls: pushOpts.allowPrivateWebhookUrls,
            }),
          value => value
        );
        // The interception branch is outside its normal projectSync wrapper;
        // preserve the extractor's structured request error there too.
        if ('isError' in pushOrError && pushOrError.isError === true) return pushOrError;
        // `AdcpErrorResponse` carries an open wire shape, so TypeScript cannot
        // narrow the successful extractor result from the property check even
        // though projectSync returns it only on the error path.
        const push = pushOrError as ReturnType<typeof extractPushConfig>;
        // Account scope is attached at dispatch: the synchronous no-push path
        // stays available to requests that resolve no account.
        const productsDelivery = {
          tool: 'get_products',
          pushNotificationUrl: push.url,
          pushNotificationSigningProfile: push.signingProfile,
          pushNotificationToken: push.token,
          pushNotificationOperationId: push.operationId,
          servedAdcpVersion: ctx.servedAdcpVersion,
          emitWebhook: taskWebhookEmit ?? ctx.emitWebhook,
          autoEmitCompletion: pushOpts.autoEmitCompletionWebhooks,
          serverAdcpVersion: pushOpts.serverAdcpVersion,
          externalPushSettlement: pushOpts.externalPushSettlement,
          observability,
          logger,
        } satisfies Omit<DispatchHitlOpts, 'accountId' | 'ownerScope'>;
        armTaskHandoffPreflight(reqCtx, taskRegistry, productsDelivery, () => {
          // Dispatch refuses these after the method returns; refuse at the call.
          if ((params as { buying_mode?: string }).buying_mode === 'wholesale') {
            throw wholesaleHandoffError('get_products');
          }
          if (reqCtx.account?.id === undefined) {
            throw missingAccountError('get_products', platform.accounts.resolution);
          }
        });
        // v1.5 seam: intercept refine[i].action='finalize' before
        // dispatching to the manager / sales. When the framework
        // commits the proposal inline, project the response directly.
        if (proposalManager && proposalStore) {
          const intercept = await maybeInterceptFinalize({
            request: canonicalParams,
            manager: proposalManager,
            store: proposalStore,
            ctx: reqCtx as unknown as { account: { id: string } },
          });
          if (intercept.kind === 'intercepted') {
            // Unified sync-or-HITL dispatch. routeIfHandoff runs
            // `intercept.project` inline for sync `FinalizeProposalSuccess`
            // returns and inside the background task for HITL handoffs.
            // Same machinery createMediaBuy / syncCreatives use — finalize
            // inherits the framework's task-lifecycle guarantees.
            //
            // **Known gap (HITL only)**: if the buyer calls tasks/cancel
            // while the adopter's handoff fn is still mid-run, the
            // framework marks the task cancelled but `intercept.project`
            // (which fires when the handoff fn resolves) still runs
            // store.commit. The committed proposal then sits in the
            // store with no buyer-facing task to retrieve it. Same gap
            // exists for createMediaBuy HITL today (see comment in
            // `sales.createMediaBuy` body re: CONSUMING reservation
            // cleanup). Mitigations: the proposal expires via the
            // 7-day eviction window in `InMemoryProposalStore`, and
            // production durable stores can implement a sweep against
            // the task registry to release stale committed-but-
            // unretrievable proposals. Closing the gap end-to-end
            // requires propagating an AbortSignal into the projection
            // — framework-level work tracked separately, not finalize-
            // specific.
            const out = await routeIfHandoff(
              taskRegistry,
              {
                ...productsDelivery,
                accountId: reqCtx.account.id,
                ownerScope: taskOwnerScopeFor(ctx, reqCtx.account.id),
              },
              intercept.result,
              intercept.project
            );
            return out as never;
          }
        }
        return projectSync(
          async () => {
            const buyingMode = (params as { buying_mode?: string }).buying_mode;
            if (buyingMode === 'wholesale' && hasPushNotificationConfig(params)) {
              throw new AdcpError('INVALID_REQUEST', {
                message:
                  'get_products buying_mode=wholesale is synchronous and does not support push_notification_config; use incomplete[] for partial feed results.',
                field: 'push_notification_config',
                recovery: 'correctable',
              });
            }
            // Pick dispatch target: ProposalManager (when wired) takes
            // ownership of get_products; sales is the v1 fallback.
            // Refine routing per Python's _select_proposal_method:
            // refine_products iff buying_mode='refine' AND
            // capabilities.refine AND the manager implements it.
            type GetProductsPayload = import('../specialisms/sales').GetProductsPayload;
            type GetProductsHandlerResult = import('../specialisms/sales').GetProductsHandlerResult;
            let result: GetProductsHandlerResult;
            if (proposalManager) {
              const useRefine =
                buyingMode === 'refine' &&
                proposalManager.capabilities.refine === true &&
                typeof proposalManager.refineProducts === 'function';
              result = useRefine
                ? await proposalManager.refineProducts!(canonicalParams, reqCtx as never)
                : await proposalManager.getProducts(canonicalParams, reqCtx as never);
            } else {
              result = (await sales!.getProducts!(canonicalParams, reqCtx)) as GetProductsHandlerResult;
            }
            const summarized = _extractResponseSummaryEntry<GetProductsPayload>(result);
            if (
              summarized &&
              (isTaskHandoff(summarized.payload) || _extractResponseSummaryEntry(summarized.payload) !== undefined)
            ) {
              throw new TypeError('withResponseSummary may wrap only a synchronous getProducts payload');
            }
            const resultForRouting = summarized?.payload ?? result;
            const projectProducts = async (terminalResult: GetProductsPayload) => {
              const preparedProjection = preparePerProductProjectionCatalogs(terminalResult, legacyFormatConverter);
              const requestLegacyFormatConverter = await resolveLegacyProductFormats(
                preparedProjection.response,
                preparedProjection.converter,
                legacyFormatResolver,
                {
                  ...(ctx.servedAdcpVersion !== undefined && { servedAdcpVersion: ctx.servedAdcpVersion }),
                  ...(reqCtx.account?.id !== undefined && { accountId: reqCtx.account.id }),
                  ...(ctx.signal !== undefined && { signal: ctx.signal }),
                  ...legacyFormatResolverOptions,
                }
              );
              const canonicalResult = asCanonicalProductResponse(
                preparedProjection.response,
                requestLegacyFormatConverter
              );
              // Auto-store products: persist each Product's wire shape +
              // ctx_metadata so subsequent createMediaBuy / updateMediaBuy
              // calls referencing product_id can hydrate the full Product
              // automatically (publisher sees `req.packages[i].product`).
              await autoStoreResources(
                ctxMetadataStore,
                reqCtx.account?.id,
                'product',
                (canonicalResult as { products?: readonly unknown[] })?.products,
                'product_id',
                logger
              );
              // v1.5 seam: persist proposals[] as DRAFT records (with
              // typed recipes pulled from Product.implementation_config)
              // so subsequent finalize / create_media_buy can hydrate.
              // Read recipes from the adopter's original semantic result,
              // before wire sanitization turns Set-backed capability overlap
              // into transport-safe data. Recipes are internal state and never
              // cross the buyer-facing response boundary.
              if (proposalStore) {
                await maybePersistDraftAfterGetProducts({
                  response: terminalResult as unknown as import('../proposal').ProposalGetProductsPayload,
                  store: proposalStore,
                  ctx: reqCtx as unknown as { account: { id: string } },
                });
              }
              const wireResponse = asProductResponseForWire(
                canonicalResult,
                responseWireMode,
                canonicalFormatLegacyResolver,
                shouldEmitTransitionalDualCreativeWire(ctx.servedAdcpVersion, params)
              ) as unknown as import('../../../types/tools.generated').GetProductsResponse;
              return summarized
                ? productsResponse(
                    wireResponse as unknown as Parameters<typeof productsResponse>[0],
                    summarized.summary
                  )
                : wireResponse;
            };
            const isHandoff = isTaskHandoff<GetProductsPayload>(resultForRouting);
            if (buyingMode === 'wholesale' && isHandoff) throw wholesaleHandoffError('get_products');
            if (!isHandoff && push.url === undefined) {
              rejectHandRolledSubmitted(resultForRouting);
              return projectProducts(resultForRouting as GetProductsPayload);
            }
            const accountId = reqCtx.account?.id;
            if (accountId === undefined) {
              throw missingAccountError('get_products', platform.accounts.resolution);
            }
            return routeIfHandoff(
              taskRegistry,
              { ...productsDelivery, accountId, ownerScope: taskOwnerScopeFor(ctx, accountId) },
              resultForRouting as GetProductsPayload | TaskHandoff<GetProductsPayload>,
              projectProducts
            );
          },
          r => r
        );
      },
    }),

    ...(sales?.createMediaBuy && {
      createMediaBuy: async (
        ...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['createMediaBuy']>>
      ) => {
        const responseWireMode = creativeWireModeForRequest(
          ctx,
          creativeWireMode,
          params as Readonly<Record<string, unknown>>
        );
        params = asCanonicalSemanticServerRequest(params, 'create_media_buy', legacyFormatConverter);
        const reqCtx = ctxFor(ctx, params as Readonly<Record<string, unknown>>);
        // Auto-hydrate: walk `params.packages`, attach the full Product object
        // (including `ctx_metadata`) at `pkg.product`. Publisher reads
        // `pkg.product.format_ids`, `pkg.product.ctx_metadata?.gam?.ad_unit_ids`
        // directly — no separate lookup, no boilerplate.
        await hydratePackagesWithProducts(
          ctxMetadataStore,
          reqCtx.account?.id,
          (params as { packages?: unknown[] })?.packages,
          logger,
          legacyFormatConverter
        );
        const push = extractPushConfig(params, logger, {
          allowPrivateWebhookUrls: pushOpts.allowPrivateWebhookUrls,
        });
        // Account scope is attached at dispatch, after the platform method has
        // had its chance to refuse a request that resolved no account.
        const delivery = {
          tool: 'create_media_buy',
          pushNotificationUrl: push.url,
          pushNotificationSigningProfile: push.signingProfile,
          pushNotificationToken: push.token,
          pushNotificationOperationId: push.operationId,
          servedAdcpVersion: ctx.servedAdcpVersion,
          emitWebhook: taskWebhookEmit ?? ctx.emitWebhook,
          autoEmitCompletion: pushOpts.autoEmitCompletionWebhooks,
          serverAdcpVersion: pushOpts.serverAdcpVersion,
          externalPushSettlement: pushOpts.externalPushSettlement,
          observability,
          logger,
        } satisfies Omit<DispatchHitlOpts, 'accountId' | 'ownerScope'>;
        // v1.5 seam: when the request carries a proposal_id, reserve
        // the proposal (atomic CAS COMMITTED → CONSUMING), validate
        // expiry + capability overlap, hydrate ctx.recipes. The
        // adapter runs against the reservation; finalize_consumption
        // (success) or release_consumption (failure) closes it out.
        let reservation: ReservedProposal<ProposalRecipe> | null = null;
        if (proposalStore) {
          reservation = await maybeReserveProposalForCreateMediaBuy({
            request: params as { proposal_id?: string; packages?: ReadonlyArray<unknown> } & Record<string, unknown>,
            manager: proposalManager,
            store: proposalStore,
            ctx: reqCtx as unknown as { account: { id: string } },
          });
          if (reservation) {
            (reqCtx as unknown as { recipes?: ReadonlyMap<string, ProposalRecipe> }).recipes = reservation.recipes;
          }
        }
        // Armed after the reservation so a proposal-backed external handoff is
        // refused at the call; the method's throw releases the reservation.
        armTaskHandoffPreflight(reqCtx, taskRegistry, delivery, settlement => {
          if (settlement === 'external' && reservation && proposalStore) throw proposalExternalSettlementError();
        });
        return projectSync(
          async () => {
            let result: Awaited<ReturnType<NonNullable<typeof sales.createMediaBuy>>>;
            try {
              result = await sales!.createMediaBuy!(params as unknown as CanonicalCreateMediaBuyRequest, reqCtx);
            } catch (err) {
              // Adapter rejected — roll back the reservation so the buyer
              // can retry without PROPOSAL_NOT_COMMITTED blocking them.
              if (reservation && proposalStore) {
                await releaseProposalReservation({
                  store: proposalStore,
                  record: reservation,
                  logger,
                });
              }
              throw err;
            }
            if (isReturnedErrorArm(result)) {
              // A returned domain Error arm is a failed create, not a
              // successful proposal consumption or sync-completion webhook.
              // Restore the proposal so the corrected request can retry.
              if (reservation && proposalStore) {
                await releaseProposalReservation({
                  store: proposalStore,
                  record: reservation,
                  logger,
                });
              }
              return asSemanticServerResponseForWire(
                result,
                'create_media_buy',
                legacyFormatConverter,
                canonicalFormatLegacyResolver,
                responseWireMode
              );
            }
            // Inline-success path: promote CONSUMING → CONSUMED with the
            // adapter's media_buy_id. Framework-settled handoffs finalize in
            // routeIfHandoff's lifecycle hook after the task produces its
            // terminal success value.
            if (reservation && proposalStore && !isTaskHandoff(result)) {
              const mediaBuyId = (result as { media_buy_id?: string }).media_buy_id;
              if (mediaBuyId) {
                await finalizeProposalConsumption({
                  store: proposalStore,
                  record: reservation,
                  mediaBuyId,
                });
              }
            }
            const handoffEntry = isTaskHandoff(result) ? _extractHandoffEntry(result) : undefined;
            if (
              reservation &&
              proposalStore &&
              handoffEntry?.options &&
              'settlement' in handoffEntry.options &&
              handoffEntry.options.settlement === 'external'
            ) {
              await releaseProposalReservation({ store: proposalStore, record: reservation, logger });
              throw proposalExternalSettlementError();
            }
            return routeIfHandoff(
              taskRegistry,
              { ...delivery, accountId: reqCtx.account.id, ownerScope: taskOwnerScopeFor(ctx, reqCtx.account.id) },
              result,
              async r => {
                await persistMediaBuyFromCreate(mediaBuyStore, reqCtx.account?.id, params, r, logger);
                return asSemanticServerResponseForWire(
                  r,
                  'create_media_buy',
                  legacyFormatConverter,
                  canonicalFormatLegacyResolver,
                  responseWireMode
                );
              },
              reservation && proposalStore
                ? {
                    onHandoffSuccess: async r => {
                      const mediaBuyId = (r as { media_buy_id?: string }).media_buy_id;
                      if (!mediaBuyId) {
                        throw new Error('Proposal-backed create_media_buy handoff completed without media_buy_id.');
                      }
                      await finalizeProposalConsumption({
                        store: proposalStore,
                        record: reservation,
                        mediaBuyId,
                      });
                    },
                    onHandoffFailure: async () => {
                      await releaseProposalReservation({ store: proposalStore, record: reservation, logger });
                    },
                  }
                : undefined
            );
          },
          r => r
        );
      },
    }),

    ...(sales?.updateMediaBuy && {
      updateMediaBuy: async (
        ...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['updateMediaBuy']>>
      ) => {
        const responseWireMode = creativeWireModeForRequest(ctx, creativeWireMode, params);
        params = asCanonicalSemanticServerRequest(params, 'update_media_buy', legacyFormatConverter);
        const reqCtx = ctxFor(ctx, params);
        // `media_buy_id` is required on the wire schema, but `validation: 'off'`
        // mode skips the schema parse — guard at the seam so platform code can
        // trust the value rather than re-checking. Also catches buyers calling
        // with the param missing under an off-spec server config.
        const { media_buy_id } = params;
        if (!media_buy_id) {
          return adcpError('INVALID_REQUEST', {
            message: 'update_media_buy requires media_buy_id',
            field: 'media_buy_id',
          });
        }
        // Auto-hydrate: attach the full MediaBuy (wire shape + ctx_metadata)
        // at `req.media_buy`. Publisher reads `req.media_buy.ctx_metadata?.gam`
        // directly — no separate lookup. Misses are silent; publisher falls
        // back to its own DB. Schema-driven via `x-entity` (#1109).
        await hydrateForTool(
          ctxMetadataStore,
          reqCtx.account?.id,
          'update_media_buy',
          params,
          logger,
          legacyFormatConverter
        );
        await hydratePackagesWithProducts(
          ctxMetadataStore,
          reqCtx.account?.id,
          (params as { packages?: unknown[] }).packages,
          logger,
          legacyFormatConverter
        );
        await hydratePackagesWithProducts(
          ctxMetadataStore,
          reqCtx.account?.id,
          (params as { new_packages?: unknown[] }).new_packages,
          logger,
          legacyFormatConverter
        );
        // v1.5 seam: hydrate ctx.recipes via reverse-index so the adapter's
        // updateMediaBuy can apply the same recipe that drove createMediaBuy.
        // Re-validates capability overlap on any packages-shaped patch
        // (Resolutions §5).
        if (proposalStore) {
          const record = await maybeHydrateRecipesForMediaBuyId({
            mediaBuyId: media_buy_id,
            store: proposalStore,
            ctx: reqCtx as unknown as { account: { id: string } },
            packages: (params as { packages?: ReadonlyArray<unknown> }).packages,
          });
          if (record) {
            (reqCtx as unknown as { recipes?: ReadonlyMap<string, ProposalRecipe> }).recipes = record.recipes;
          }
        }
        return projectSync(
          async () => {
            const push = extractPushConfig(params, logger, {
              allowPrivateWebhookUrls: pushOpts.allowPrivateWebhookUrls,
            });
            // Account scope is attached at dispatch, after the platform method has
            // had its chance to refuse a request that resolved no account.
            const delivery = {
              tool: 'update_media_buy',
              pushNotificationUrl: push.url,
              pushNotificationSigningProfile: push.signingProfile,
              pushNotificationToken: push.token,
              pushNotificationOperationId: push.operationId,
              servedAdcpVersion: ctx.servedAdcpVersion,
              emitWebhook: taskWebhookEmit ?? ctx.emitWebhook,
              autoEmitCompletion: pushOpts.autoEmitCompletionWebhooks,
              serverAdcpVersion: pushOpts.serverAdcpVersion,
              externalPushSettlement: pushOpts.externalPushSettlement,
              observability,
              logger,
            } satisfies Omit<DispatchHitlOpts, 'accountId' | 'ownerScope'>;
            armTaskHandoffPreflight(reqCtx, taskRegistry, delivery);
            const result = await sales!.updateMediaBuy!(
              media_buy_id,
              params as unknown as CanonicalUpdateMediaBuyRequest,
              reqCtx
            );
            return routeIfHandoff(
              taskRegistry,
              { ...delivery, accountId: reqCtx.account.id, ownerScope: taskOwnerScopeFor(ctx, reqCtx.account.id) },
              result,
              async r => {
                // A TaskHandoff marker is not acceptance of the patch. Apply
                // the local overlay only when the sync call or background
                // task completes and the result is projected to the wire.
                await persistTargetingOverlayFromUpdate(
                  mediaBuyStore,
                  reqCtx.account?.id,
                  media_buy_id,
                  params,
                  logger
                );
                return asSemanticServerResponseForWire(
                  r,
                  'update_media_buy',
                  legacyFormatConverter,
                  canonicalFormatLegacyResolver,
                  responseWireMode
                );
              }
            );
          },
          r => r
        );
      },
    }),

    ...(sales?.syncCreatives && {
      syncCreatives: async (...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['syncCreatives']>>) => {
        const responseWireMode = creativeWireModeForRequest(ctx, creativeWireMode, params);
        params = asCanonicalSemanticServerRequest(params, 'sync_creatives', legacyFormatConverter);
        const reqCtx = ctxFor(ctx, params);
        const creatives = (params.creatives ?? []) as CanonicalSyncCreativeAsset[];
        return projectSync(
          async () => {
            const push = extractPushConfig(params, logger, {
              allowPrivateWebhookUrls: pushOpts.allowPrivateWebhookUrls,
            });
            // Account scope is attached at dispatch, after the platform method has
            // had its chance to refuse a request that resolved no account.
            const delivery = {
              tool: 'sync_creatives',
              pushNotificationUrl: push.url,
              pushNotificationSigningProfile: push.signingProfile,
              pushNotificationToken: push.token,
              pushNotificationOperationId: push.operationId,
              servedAdcpVersion: ctx.servedAdcpVersion,
              emitWebhook: taskWebhookEmit ?? ctx.emitWebhook,
              autoEmitCompletion: pushOpts.autoEmitCompletionWebhooks,
              serverAdcpVersion: pushOpts.serverAdcpVersion,
              externalPushSettlement: pushOpts.externalPushSettlement,
              observability,
              logger,
            } satisfies Omit<DispatchHitlOpts, 'accountId' | 'ownerScope'>;
            armTaskHandoffPreflight(reqCtx, taskRegistry, delivery);
            const result = await sales.syncCreatives!(creatives, reqCtx);
            return routeIfHandoff(
              taskRegistry,
              { ...delivery, accountId: reqCtx.account.id, ownerScope: taskOwnerScopeFor(ctx, reqCtx.account.id) },
              result,
              rows =>
                asSemanticServerResponseForWire(
                  { creatives: rows.map(normalizeRowErrors) },
                  'sync_creatives',
                  legacyFormatConverter,
                  canonicalFormatLegacyResolver,
                  responseWireMode
                )
            );
          },
          r => r
        );
      },
    }),

    ...(getMediaBuyDelivery && {
      getMediaBuyDelivery: async (
        ...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['getMediaBuyDelivery']>>
      ) => {
        const responseWireMode = creativeWireModeForRequest(ctx, creativeWireMode, params);
        const requestedRevisionId = (params as { reporting_revision_id?: unknown }).reporting_revision_id;
        // One predicate decides routing, auth scope, and the raw-passthrough
        // gate. Routing on mere presence sent `reporting_revision_id: null` to
        // the ledger as if it were an exact read — where it is not one — so a
        // cumulative request answered SERVICE_UNAVAILABLE wherever request
        // validation is off. It also must not rest on handler identity alone:
        // an adopter may wire one function into both the sales and reporting
        // slots, and an unbound read would inherit the exact-revision bypass.
        const exactRevisionRead = typeof requestedRevisionId === 'string' && requestedRevisionId.length > 0;
        const exactRevisionRequested = exactRevisionRead;
        const reportingRevisionRequested = exactRevisionRequested && reporting !== undefined;
        const reqCtx = reportingRevisionRequested
          ? reportingContext('get_media_buy_delivery', params, ctx)
          : ctxFor(ctx, params);
        // v1.5 seam: hydrate ctx.recipes for delivery reads. Per
        // Resolutions §5, recipe-driven delivery aggregation needs the
        // same recipe view the originating createMediaBuy used.
        if (proposalStore) {
          const ids = (params as { media_buy_ids?: readonly string[] }).media_buy_ids;
          // The wire shape uses `media_buy_ids[]`; hydrate from the first id
          // when present (per-buy recipe lookup; if buyer queries multiple
          // ids, the adapter is responsible for per-id recipe routing).
          const firstId = Array.isArray(ids) && ids.length > 0 ? ids[0] : undefined;
          if (firstId) {
            const record = await maybeHydrateRecipesForMediaBuyId({
              mediaBuyId: firstId,
              store: proposalStore,
              ctx: reqCtx as unknown as { account: { id: string } },
            });
            if (record) {
              (reqCtx as unknown as { recipes?: ReadonlyMap<string, ProposalRecipe> }).recipes = record.recipes;
            }
          }
        }
        return projectSync(
          async () => {
            const selectedDelivery = exactRevisionRequested
              ? (reporting?.getMediaBuyDelivery ?? liveMediaBuyDelivery)
              : liveMediaBuyDelivery;
            if (!selectedDelivery) {
              throw new AdcpError('UNSUPPORTED_FEATURE', {
                message: 'This reporting-only platform does not provide cumulative delivery reads',
                recovery: 'correctable',
              });
            }
            const servedByReportingLedger =
              exactRevisionRead &&
              reporting?.getMediaBuyDelivery !== undefined &&
              selectedDelivery === reporting.getMediaBuyDelivery;
            const result = await selectedDelivery(asValidatedDomainRequest(params), reqCtx);
            if (servedByReportingLedger) {
              // An exact reporting revision is hash-bound: its rows are an
              // opaque payload carried under the revision's RFC 8785 JCS
              // SHA-256 digest, not creative-bearing media-buy delivery.
              // Creative-format projection would rewrite row content without
              // updating that digest, and it rejects a perfectly legitimate
              // row whose columns happen to be named `creative_id` and
              // `format_kind` with INVALID_REQUEST. Return the bytes the
              // ledger bound. `projectSync` still applies the ctx_metadata /
              // implementation_config leak strip around this.
              return result;
            }
            warnIfTruncatedMultiIdResponse(
              'getMediaBuyDelivery',
              'media_buy_ids',
              (params as { media_buy_ids?: readonly string[] }).media_buy_ids,
              (result as { media_buy_deliveries?: readonly unknown[] })?.media_buy_deliveries,
              logger
            );
            return asSemanticServerResponseForWire(
              result,
              'get_media_buy_delivery',
              legacyFormatConverter,
              canonicalFormatLegacyResolver,
              responseWireMode
            );
          },
          actuals => actuals
        );
      },
    }),

    ...(reporting?.getReportingStatus && {
      getReportingStatus: async (
        ...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['getReportingStatus']>>
      ) =>
        projectSync(
          () => reporting.getReportingStatus(params, reportingContext('get_reporting_status', params, ctx)),
          value => value
        ),
    }),

    ...(reporting?.syncReportingStatus && {
      syncReportingStatus: async (
        ...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['syncReportingStatus']>>
      ) =>
        projectSync(
          () => reporting.syncReportingStatus!(params, reportingContext('sync_reporting_status', params, ctx)),
          value => value
        ),
    }),

    ...(reporting?.syncReportingReceipts && {
      syncReportingReceipts: async (
        ...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['syncReportingReceipts']>>
      ) =>
        projectSync(
          () => reporting.syncReportingReceipts!(params, reportingContext('sync_reporting_receipts', params, ctx)),
          value => value
        ),
    }),

    // Optional methods — return UNSUPPORTED_FEATURE when the platform omits
    // them. Adopters that haven't migrated to the v6 platform interface for
    // these specific tools can still pass raw handlers via opts.legacyHandlers.mediaBuy
    // (merge seam) — the merge runs AFTER buildMediaBuyHandlers, so opts
    // handlers fill in for the methods this platform omits.
    // `getMediaBuys` is REQUIRED at the type level, but we keep a runtime
    // guard for the merge-seam migration path: legacy adopters wire it via
    // `opts.legacyHandlers.mediaBuy.getMediaBuys` rather than on the platform interface.
    // Once the migration completes (every adopter implements it natively),
    // this conditional spreads can collapse — but for now, omitting the
    // platform-derived handler when absent lets `mergeHandlers` pick up the
    // adopter's custom handler from `opts.legacyHandlers.mediaBuy` instead of throwing
    // `sales.getMediaBuys is not a function`.
    ...(getMediaBuys && {
      getMediaBuys: async (...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['getMediaBuys']>>) => {
        const responseWireMode = creativeWireModeForRequest(ctx, creativeWireMode, params);
        const reqCtx = ctxFor(ctx, params);
        return projectSync(
          async () => {
            const result = await getMediaBuys(asValidatedDomainRequest(params), reqCtx);
            warnIfTruncatedMultiIdResponse(
              'getMediaBuys',
              'media_buy_ids',
              (params as { media_buy_ids?: readonly string[] }).media_buy_ids,
              (result as { media_buys?: readonly unknown[] })?.media_buys,
              logger
            );
            const canonicalResult = asCanonicalSemanticServerResponse(
              result,
              'get_media_buys',
              legacyFormatConverter,
              canonicalFormatLegacyResolver
            );
            await autoStoreResources(
              ctxMetadataStore,
              reqCtx.account?.id,
              'media_buy',
              (canonicalResult as { media_buys?: readonly unknown[] })?.media_buys,
              'media_buy_id',
              logger
            );
            const wireResult =
              responseWireMode === 'canonical'
                ? attachCanonicalFormatWireRefs(canonicalResult, canonicalFormatLegacyResolver, 'get_media_buys')
                : asSemanticServerResponseForWire(
                    result,
                    'get_media_buys',
                    legacyFormatConverter,
                    canonicalFormatLegacyResolver,
                    responseWireMode
                  );
            await backfillMediaBuyState(mediaBuyStore, reqCtx.account?.id, wireResult, logger);
            return wireResult;
          },
          r => r
        );
      },
    }),
    ...(sales?.providePerformanceFeedback && {
      providePerformanceFeedback: async (
        ...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['providePerformanceFeedback']>>
      ) => {
        const responseWireMode = creativeWireModeForRequest(ctx, creativeWireMode, params);
        params = asCanonicalSemanticServerRequest(params, 'provide_performance_feedback', legacyFormatConverter);
        const reqCtx = ctxFor(ctx, params);
        // Auto-hydrate `req.media_buy` from the prior createMediaBuy /
        // getMediaBuys store entry, plus `req.creative` when the buyer
        // scoped feedback to a specific creative, plus `req.package`
        // when scoped to a package. All three are optional hydration
        // targets — adopters who only care about the feedback payload
        // itself can ignore them. Schema-driven via `x-entity` (#1109);
        // package hydration is additive vs the prior hardcoded version
        // (silent no-op when packages aren't seeded).
        await hydrateForTool(
          ctxMetadataStore,
          reqCtx.account?.id,
          'provide_performance_feedback',
          params,
          logger,
          legacyFormatConverter
        );
        return projectSync(
          () => sales!.providePerformanceFeedback!(asValidatedDomainRequest(params), reqCtx),
          result =>
            asSemanticServerResponseForWire(
              result,
              'provide_performance_feedback',
              legacyFormatConverter,
              canonicalFormatLegacyResolver,
              responseWireMode
            )
        );
      },
    }),
    ...(sales?.listCreativeFormatsLegacy && {
      listCreativeFormats: async (
        ...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['listCreativeFormats']>>
      ) => {
        const reqCtx = ctxFor(ctx, params);
        return projectSync(
          () => sales!.listCreativeFormatsLegacy!(asValidatedDomainRequest(params), reqCtx),
          r => r
        );
      },
    }),
    ...(sales?.listCreatives && {
      listCreatives: async (...[params, ctx]: Parameters<NonNullable<MediaBuyHandlers<Account>['listCreatives']>>) => {
        const responseWireMode = creativeWireModeForRequest(ctx, creativeWireMode, params);
        const canonicalParams = asCanonicalListCreativesRequest(
          params as unknown as Record<string, unknown>,
          legacyFormatConverter,
          responseWireMode
        );
        const reqCtx = ctxFor(ctx, canonicalParams);
        return projectSync(
          async () => {
            const result = await sales!.listCreatives!(canonicalParams, reqCtx);
            const canonicalResult = asSemanticServerResponseForWire(
              result,
              'list_creatives',
              legacyFormatConverter,
              canonicalFormatLegacyResolver,
              responseWireMode
            );
            warnIfTruncatedMultiIdResponse(
              'listCreatives',
              'creative_ids',
              (params as { creative_ids?: readonly string[] }).creative_ids,
              (canonicalResult as { creatives?: readonly unknown[] })?.creatives,
              logger
            );
            return canonicalResult as unknown as import('../../../types/tools.generated').ListCreativesResponse;
          },
          r => r
        );
      },
    }),
  } as unknown as MediaBuyHandlers<Account>;
}

/**
 * Project an adopter `buildCreative` return value into the wire response
 * shape. Handles the five legal adopter shapes per `BuildCreativeReturn`:
 *
 *   - Already-shaped Single envelope (`creative_manifest` field present) →
 *     passthrough. Adopter set `sandbox` / `expires_at` / `preview` themselves.
 *   - Already-shaped Multi envelope (`creative_manifests` field present) →
 *     passthrough. Same metadata-controlled case for multi-format requests.
 *   - Already-shaped multiplicity envelope (`creatives` field present) →
 *     passthrough. Used for best-of-N, variant-axis, and catalog fan-out.
 *   - Bare array → wrap as `{ creative_manifests: <array> }` (multi, no metadata).
 *   - Plain `CreativeManifest` → wrap as `{ creative_manifest: <obj> }`
 *     (single, no metadata).
 *
 * The discriminator order matters: check shaped envelopes first so an
 * adopter that returned `{ creative_manifest, sandbox: true }` (a Single
 * envelope) doesn't get re-wrapped into
 * `{ creative_manifest: { creative_manifest, sandbox: true } }`. Same
 * concern applies symmetrically for Multi.
 */
function projectBuildCreativeReturn(
  ret: unknown
): BuildCreativeSuccess | BuildCreativeMultiSuccess | BuildCreativeVariantSuccess {
  if (ret != null && typeof ret === 'object' && !Array.isArray(ret)) {
    if ('creatives' in ret) return ret as BuildCreativeVariantSuccess;
    if ('creative_manifest' in ret) return ret as BuildCreativeSuccess;
    if ('creative_manifests' in ret) return ret as BuildCreativeMultiSuccess;
  }
  if (Array.isArray(ret)) {
    return { creative_manifests: ret as CreativeManifest[] };
  }
  return { creative_manifest: ret as CreativeManifest };
}

function buildCreativeHandlers<P extends DecisioningPlatform<any, any>>(
  platform: P,
  taskRegistry: TaskRegistry,
  taskWebhookEmit: NonNullable<HandlerContext<Account>['emitWebhook']> | undefined,
  observability: DecisioningObservabilityHooks | undefined,
  logger: AdcpLogger,
  pushOpts: {
    allowPrivateWebhookUrls: boolean;
    autoEmitCompletionWebhooks: boolean;
    serverAdcpVersion: string;
    externalPushSettlement?: TaskPushBindingSupport;
  },
  ctxFor: CtxForFn,
  legacyFormatConverter: LegacyFormatConverter | undefined,
  canonicalFormatLegacyResolver: CanonicalFormatLegacyResolver | undefined,
  creativeWireMode: 'canonical' | 'legacy'
): CreativeHandlers<Account> | undefined {
  const creative = platform.creative;
  if (!creative) return undefined;

  return {
    buildCreative: async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => creative.buildCreativeLegacy(asValidatedDomainRequest(params), reqCtx),
        ret => projectBuildCreativeReturn(ret)
      );
    },

    previewCreative: async (params, ctx) => {
      const canonicalHandler =
        'previewCreative' in creative ? (creative as CreativeBuilderPlatform).previewCreative : undefined;
      const legacyHandler =
        'previewCreativeLegacy' in creative ? (creative as CreativeBuilderPlatform).previewCreativeLegacy : undefined;
      const usesLegacyFormatId =
        params.format_id != null ||
        (Array.isArray(params.requests) && params.requests.some(request => request.format_id != null));

      if (usesLegacyFormatId && legacyHandler == null) {
        return adcpError('UNSUPPORTED_FEATURE', {
          message:
            'preview_creative: this creative platform does not support legacy format_id preview requests. ' +
            'Use target_capability_id, creative_id, or creative_manifest with the canonical previewCreative handler.',
        });
      }
      if (canonicalHandler == null && legacyHandler == null) {
        return adcpError('UNSUPPORTED_FEATURE', {
          message:
            'preview_creative: this creative platform did not implement previewCreative. ' +
            'Add `previewCreative(req, ctx)` to your CreativeBuilderPlatform / CreativeAdServerPlatform literal.',
        });
      }
      const reqCtx = ctxFor(ctx, params);
      if (usesLegacyFormatId || canonicalHandler == null) {
        return projectSync(
          () => legacyHandler!(params, reqCtx),
          preview => preview
        );
      }
      return projectSync(
        () => canonicalHandler(params as CanonicalPreviewCreativeRequest, reqCtx),
        preview => preview
      );
    },

    // Optional-account tool — `list_creative_formats` may carry `account`
    // in rc.7. With no account, `resolveAccountFromAuth` accepts a null
    // return; the platform method receives `ctx.account` possibly
    // undefined per `NoAccountCtx`. Wired identically on both
    // `CreativeBuilderPlatform` and `CreativeAdServerPlatform`.
    listCreativeFormats: async (params, ctx) => {
      if (!('listCreativeFormatsLegacy' in creative) || creative.listCreativeFormatsLegacy == null) {
        return adcpError('UNSUPPORTED_FEATURE', {
          message:
            'list_creative_formats: this creative platform did not implement listCreativeFormatsLegacy. ' +
            'Add `listCreativeFormatsLegacy(req, ctx)` to your CreativeBuilderPlatform / CreativeAdServerPlatform literal, ' +
            'or delegate via `capabilities.creative_agents`.',
        });
      }
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () =>
          (creative as CreativeBuilderPlatform).listCreativeFormatsLegacy!(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    },

    // Only register sync_creatives when the platform actually implements it.
    // Unconditionally returning UNSUPPORTED_FEATURE would advertise the tool in
    // tools/list and trigger the buyer retry-policy (two wasted round-trips) for
    // platforms that never supported it. Mirrors the conditional pattern used by
    // buildAccountHandlers — see comment at line 4544.
    ...(creative.syncCreatives != null && {
      syncCreatives: async (params, ctx) => {
        const responseWireMode = creativeWireModeForRequest(ctx, creativeWireMode, params);
        params = asCanonicalSemanticServerRequest(params, 'sync_creatives', legacyFormatConverter);
        const reqCtx = ctxFor(ctx, params);
        const creatives = (params.creatives ?? []) as CanonicalSyncCreativeAsset[];
        return projectSync(
          async () => {
            const push = extractPushConfig(params, logger, {
              allowPrivateWebhookUrls: pushOpts.allowPrivateWebhookUrls,
            });
            // Account scope is attached at dispatch, after the platform method has
            // had its chance to refuse a request that resolved no account.
            const delivery = {
              tool: 'sync_creatives',
              pushNotificationUrl: push.url,
              pushNotificationSigningProfile: push.signingProfile,
              pushNotificationToken: push.token,
              pushNotificationOperationId: push.operationId,
              servedAdcpVersion: ctx.servedAdcpVersion,
              emitWebhook: taskWebhookEmit ?? ctx.emitWebhook,
              autoEmitCompletion: pushOpts.autoEmitCompletionWebhooks,
              serverAdcpVersion: pushOpts.serverAdcpVersion,
              externalPushSettlement: pushOpts.externalPushSettlement,
              observability,
              logger,
            } satisfies Omit<DispatchHitlOpts, 'accountId' | 'ownerScope'>;
            armTaskHandoffPreflight(reqCtx, taskRegistry, delivery);
            const result = await creative.syncCreatives!(creatives, reqCtx);
            return routeIfHandoff(
              taskRegistry,
              { ...delivery, accountId: reqCtx.account.id, ownerScope: taskOwnerScopeFor(ctx, reqCtx.account.id) },
              result,
              rows =>
                asSemanticServerResponseForWire(
                  { creatives: rows.map(normalizeRowErrors) },
                  'sync_creatives',
                  legacyFormatConverter,
                  canonicalFormatLegacyResolver,
                  responseWireMode
                )
            );
          },
          r => r
        );
      },
    }),

    // Ad-server-specialism methods. Only CreativeAdServerPlatform declares
    // listCreatives and getCreativeDelivery. Registering unconditional stubs
    // would advertise these tools in tools/list for CreativeBuilderPlatform
    // adopters, misleading buyer agents and triggering UNSUPPORTED_FEATURE on
    // every call. Only emit handlers when the platform method is present.
    ...('listCreatives' in creative &&
      (creative as CreativeAdServerPlatform).listCreatives != null && {
        listCreatives: async (params, ctx) => {
          const responseWireMode = creativeWireModeForRequest(ctx, creativeWireMode, params);
          const canonicalParams = asCanonicalListCreativesRequest(
            params as unknown as Record<string, unknown>,
            legacyFormatConverter,
            responseWireMode
          );
          const reqCtx = ctxFor(ctx, canonicalParams);
          return projectSync(
            async () => {
              const result = await (creative as CreativeAdServerPlatform).listCreatives(canonicalParams, reqCtx);
              const canonicalResult = asSemanticServerResponseForWire(
                result,
                'list_creatives',
                legacyFormatConverter,
                canonicalFormatLegacyResolver,
                responseWireMode
              );
              warnIfTruncatedMultiIdResponse(
                'listCreatives',
                'creative_ids',
                (params as { creative_ids?: readonly string[] }).creative_ids,
                (canonicalResult as { creatives?: readonly unknown[] })?.creatives,
                logger
              );
              return canonicalResult as unknown as import('../../../types/tools.generated').ListCreativesResponse;
            },
            r => r
          );
        },
      }),

    ...('getCreativeDelivery' in creative &&
      (creative as CreativeAdServerPlatform).getCreativeDelivery != null && {
        getCreativeDelivery: async (params, ctx) => {
          const responseWireMode = creativeWireModeForRequest(ctx, creativeWireMode, params);
          const reqCtx = ctxFor(ctx, params);
          return projectSync(
            async () => {
              const result = await (creative as CreativeAdServerPlatform).getCreativeDelivery(
                asValidatedDomainRequest(params),
                reqCtx
              );
              warnIfTruncatedMultiIdResponse(
                'getCreativeDelivery',
                'creative_ids',
                (params as { creative_ids?: readonly string[] }).creative_ids,
                (result as { creative_deliveries?: readonly unknown[] })?.creative_deliveries,
                logger
              );
              return asSemanticServerResponseForWire(
                result,
                'get_creative_delivery',
                legacyFormatConverter,
                canonicalFormatLegacyResolver,
                responseWireMode
              ) as unknown as import('../../../types/tools.generated').GetCreativeDeliveryResponse;
            },
            r => r
          );
        },
      }),
  };
}

function buildEventTrackingHandlers<P extends DecisioningPlatform<any, any>>(
  platform: P,
  ctxFor: CtxForFn
): EventTrackingHandlers<Account> | undefined {
  const audiences = platform.audiences;
  const sales = platform.sales;
  // Retail-media adopters (sales-catalog-driven) implement sync_catalogs /
  // log_event / sync_event_sources on `SalesPlatform`. The wire spec routes
  // these through the `event-tracking` framework category so the handlers
  // land on `EventTrackingHandlers` regardless of which specialism owns
  // them on the platform side.
  if (!audiences && !sales) return undefined;

  const handlers: EventTrackingHandlers<Account> = {};

  if (audiences) {
    handlers.syncAudiences = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      const audienceList = (params.audiences ?? []) as Audience[];
      return projectSync(
        () => audiences.syncAudiences(audienceList, reqCtx),
        rows => ({ audiences: rows })
      );
    };
  }

  if (sales?.syncCatalogs) {
    handlers.syncCatalogs = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => sales.syncCatalogs!(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
  }

  if (sales?.logEvent) {
    handlers.logEvent = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => sales.logEvent!(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
  }

  if (sales?.syncEventSources) {
    handlers.syncEventSources = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => sales.syncEventSources!(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
  }

  return Object.keys(handlers).length > 0 ? handlers : undefined;
}

function buildSignalsHandlers<P extends DecisioningPlatform<any, any>>(
  platform: P,
  taskRegistry: TaskRegistry,
  taskWebhookEmit: NonNullable<HandlerContext<Account>['emitWebhook']> | undefined,
  observability: DecisioningObservabilityHooks | undefined,
  logger: AdcpLogger,
  pushOpts: {
    allowPrivateWebhookUrls: boolean;
    autoEmitCompletionWebhooks: boolean;
    serverAdcpVersion: string;
    externalPushSettlement?: TaskPushBindingSupport;
  },
  ctxFor: CtxForFn,
  ctxMetadataStore: CtxMetadataStore | undefined
): SignalsHandlers<Account> | undefined {
  const signals = platform.signals;
  if (!signals) return undefined;
  return {
    getSignals: async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        async () => {
          const discoveryMode = (params as { discovery_mode?: string }).discovery_mode;
          if (discoveryMode === 'wholesale' && hasPushNotificationConfig(params)) {
            throw new AdcpError('INVALID_REQUEST', {
              message:
                'get_signals discovery_mode=wholesale is synchronous and does not support push_notification_config; use incomplete[] for partial feed results.',
              field: 'push_notification_config',
              recovery: 'correctable',
            });
          }
          const push = extractPushConfig(params, logger, {
            allowPrivateWebhookUrls: pushOpts.allowPrivateWebhookUrls,
          });
          // Account scope is attached at dispatch: the synchronous no-push
          // path stays available to requests that resolve no account.
          const signalsDelivery = {
            tool: 'get_signals',
            pushNotificationUrl: push.url,
            pushNotificationSigningProfile: push.signingProfile,
            pushNotificationToken: push.token,
            pushNotificationOperationId: push.operationId,
            servedAdcpVersion: ctx.servedAdcpVersion,
            emitWebhook: taskWebhookEmit ?? ctx.emitWebhook,
            autoEmitCompletion: pushOpts.autoEmitCompletionWebhooks,
            serverAdcpVersion: pushOpts.serverAdcpVersion,
            externalPushSettlement: pushOpts.externalPushSettlement,
            observability,
            logger,
          } satisfies Omit<DispatchHitlOpts, 'accountId' | 'ownerScope'>;
          armTaskHandoffPreflight(reqCtx, taskRegistry, signalsDelivery, () => {
            // Dispatch refuses these after the method returns; refuse at the call.
            if (discoveryMode === 'wholesale') throw wholesaleHandoffError('get_signals');
            if (reqCtx.account?.id === undefined) {
              throw missingAccountError('get_signals', platform.accounts.resolution);
            }
          });
          const result = await signals.getSignals(asValidatedDomainRequest(params), reqCtx);
          const projectSignals = async (terminalResult: import('../specialisms/signals').GetSignalsPayload) => {
            // signal_ids is `SignalID[]` (`{source, data_provider_domain, id}`
            // objects), not bare strings — but the helper's truncation-detection
            // is purely length-based, so the object element type is irrelevant.
            warnIfTruncatedMultiIdResponse(
              'getSignals',
              'signal_ids',
              (params as { signal_ids?: readonly unknown[] }).signal_ids,
              (terminalResult as { signals?: readonly unknown[] })?.signals,
              logger
            );
            // Auto-store signals so subsequent activate_signal can hydrate
            // `req.signal` from the publisher's prior catalog entry.
            await autoStoreResources(
              ctxMetadataStore,
              reqCtx.account?.id,
              'signal',
              (terminalResult as { signals?: readonly unknown[] })?.signals,
              'signal_agent_segment_id',
              logger
            );
            return terminalResult;
          };
          const isHandoff = isTaskHandoff<import('../specialisms/signals').GetSignalsPayload>(result);
          if (discoveryMode === 'wholesale' && isHandoff) throw wholesaleHandoffError('get_signals');
          if (!isHandoff && push.url === undefined) {
            rejectHandRolledSubmitted(result);
            return projectSignals(result as import('../specialisms/signals').GetSignalsPayload);
          }
          const accountId = reqCtx.account?.id;
          if (accountId === undefined) {
            throw missingAccountError('get_signals', platform.accounts.resolution);
          }
          return routeIfHandoff(
            taskRegistry,
            { ...signalsDelivery, accountId, ownerScope: taskOwnerScopeFor(ctx, accountId) },
            result,
            projectSignals
          );
        },
        r => r
      );
    },
    activateSignal: async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      // Auto-hydrate `req.signal` from the prior getSignals store entry —
      // publisher reads pricing options, agent segment id, ctx_metadata
      // directly without the buyer round-tripping the full signal object.
      // Schema-driven via `x-entity` (#1109): `signal_agent_segment_id`
      // carries `x-entity: "signal_activation_id"`, mapped to ResourceKind
      // `signal`; attached at `params.signal` per the override table.
      await hydrateForTool(ctxMetadataStore, reqCtx.account?.id, 'activate_signal', params, logger);
      return projectSync(
        () => signals.activateSignal(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    },
  };
}

/**
 * Adapt `SponsoredIntelligencePlatform` (v6 platform-specialism shape) onto the v5
 * `SponsoredIntelligenceHandlers` handler-bag the dispatcher consumes.
 *
 * Auto-store on `initiateSession`: stash a session record keyed by
 * `session_id` under `ResourceKind: 'si_session'`. The framework's
 * schema-driven hydrator (TOOL_ENTITY_FIELDS for `si_send_message` /
 * `si_terminate_session`) attaches that record at `params.session` on
 * subsequent calls so the platform reads transcript context from
 * `req.session` without manual `ctx.store.get`.
 *
 * Hydrate on `sendMessage` / `terminateSession`: schema-driven
 * `hydrateForTool` reads `params.session_id`, looks up the stored
 * session, and attaches at `params.session`.
 */
function buildSponsoredIntelligenceHandlers<P extends DecisioningPlatform<any, any>>(
  platform: P,
  ctxFor: CtxForFn,
  ctxMetadataStore: CtxMetadataStore | undefined,
  logger: AdcpLogger
): SponsoredIntelligenceHandlers<Account> | undefined {
  const si = platform.sponsoredIntelligence;
  if (!si) return undefined;
  return {
    getOffering: async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => si.getOffering(params, reqCtx),
        r => r
      );
    },
    initiateSession: async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        async () => {
          const result = await si.initiateSession(asValidatedDomainRequest(params), reqCtx);
          // Auto-store the session record so subsequent `sendMessage` /
          // `terminateSession` calls hydrate `req.session` without a
          // manual lookup. Stored payload preserves the bits the brand
          // engine needs to resume context across turns: identity
          // consent, offering scoping, negotiated capabilities,
          // placement provenance, and any media-buy linkage. The full
          // request intent is stored alongside so brand handlers can
          // re-read what the user originally asked for. Production
          // brand engines that own transcript state in their own
          // backend can ignore this and read from their own store —
          // see SponsoredIntelligencePlatform JSDoc.
          if (ctxMetadataStore && reqCtx.account?.id) {
            const sessionId = (result as { session_id?: unknown })?.session_id;
            if (typeof sessionId === 'string' && sessionId.length > 0) {
              const reqRec = params as unknown as Record<string, unknown>;
              const resRec = result as unknown as Record<string, unknown>;
              const sessionRecord = {
                session_id: sessionId,
                // Request-side scoping the brand engine needs across turns.
                intent: reqRec.intent,
                offering_id: reqRec.offering_id,
                offering_token: reqRec.offering_token,
                placement: reqRec.placement,
                media_buy_id: reqRec.media_buy_id,
                identity: reqRec.identity,
                supported_capabilities: reqRec.supported_capabilities,
                // Response-side state.
                negotiated_capabilities: resRec.negotiated_capabilities,
                session_status: resRec.session_status,
                session_ttl_seconds: resRec.session_ttl_seconds,
              };
              try {
                await ctxMetadataStore.setResource(reqCtx.account.id, 'si_session', sessionId, sessionRecord);
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                logger.warn(`[adcp/decisioning] auto-store si_session ${sessionId} failed: ${msg}`);
              }
            }
          }
          return result;
        },
        r => r
      );
    },
    sendMessage: async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      // Auto-hydrate `req.session` from the stored si_session record. The
      // schema-driven hydrator reads `params.session_id` and attaches the
      // stored session at `params.session` (via the `_id` → strip
      // convention; `session_id` → `session`).
      await hydrateForTool(ctxMetadataStore, reqCtx.account?.id, 'si_send_message', params, logger);
      return projectSync(
        () => si.sendMessage(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    },
    terminateSession: async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      await hydrateForTool(ctxMetadataStore, reqCtx.account?.id, 'si_terminate_session', params, logger);
      return projectSync(
        async () => {
          const result = await si.terminateSession(params, reqCtx);
          // Persist `acp_handoff` and terminal `session_status` onto the
          // stored session record so a re-terminate replay (which is
          // naturally idempotent on `session_id` per the spec) hydrates
          // the same handoff payload via `req.session` without the
          // adopter having to remember to write through. Honors the
          // platform interface JSDoc contract:
          //   "Re-terminating a closed session MUST return the same
          //    payload, including any acp_handoff block."
          if (ctxMetadataStore && reqCtx.account?.id) {
            const sessionId = (params as { session_id?: unknown })?.session_id;
            if (typeof sessionId === 'string' && sessionId.length > 0) {
              const resRec = result as unknown as Record<string, unknown>;
              try {
                const existing = await ctxMetadataStore.getEntry(reqCtx.account.id, 'si_session', sessionId);
                const merged = {
                  ...((existing?.resource as Record<string, unknown>) ?? { session_id: sessionId }),
                  session_status: resRec.session_status,
                  acp_handoff: resRec.acp_handoff,
                  follow_up: resRec.follow_up,
                  terminated: resRec.terminated,
                };
                await ctxMetadataStore.setResource(reqCtx.account.id, 'si_session', sessionId, merged);
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                logger.warn(`[adcp/decisioning] auto-store si_session ${sessionId} on terminate failed: ${msg}`);
              }
            }
          }
          return result;
        },
        r => r
      );
    },
  };
}

function buildBrandRightsHandlers<P extends DecisioningPlatform<any, any>>(
  platform: P,
  ctxFor: CtxForFn,
  ctxMetadataStore: CtxMetadataStore | undefined,
  logger: AdcpLogger
): BrandRightsHandlers<Account> | undefined {
  const br = platform.brandRights;
  if (!br) return undefined;
  return {
    getBrandIdentity: async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => br.getBrandIdentity(params, reqCtx),
        r => r
      );
    },
    getRights: async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        async () => {
          const result = await br.getRightsLegacy(asValidatedDomainRequest(params), reqCtx);
          // Auto-store rights offerings so subsequent acquire_rights can
          // hydrate `req.rights` (pricing_options + ctx_metadata) without
          // a separate publisher lookup.
          await autoStoreResources(
            ctxMetadataStore,
            reqCtx.account?.id,
            'rights_grant',
            (result as { rights?: readonly unknown[] })?.rights,
            'rights_id',
            logger
          );
          return result;
        },
        r => r
      );
    },
    // `acquire_rights` has 3 native wire-spec arms (Acquired / PendingApproval /
    // Rejected) handled by the platform directly. No framework task envelope —
    // adopters return the spec-defined arm. Async delivery for the
    // PendingApproval arm rides the buyer's `push_notification_config` webhook
    // (the spec doesn't define a polling tool for `acquire_rights`).
    acquireRights: async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      // Auto-hydrate `req.rights` from the prior getRights catalog entry.
      // Publisher reads selected pricing option + ctx_metadata directly.
      // Schema-driven via `x-entity` (#1109); destination field stays at
      // `params.rights` per the override table — historical, predates
      // the entity-driven hydrator and `updateRights`'s convention of
      // `params.rights_grant`. Adopters already read this field, so a
      // rename would be wire-visible behavior.
      await hydrateForTool(ctxMetadataStore, reqCtx.account?.id, 'acquire_rights', params, logger);
      return projectSync(
        () => br.acquireRightsLegacy(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    },
    // `update_rights` modifies an existing grant. The framework hydrates
    // the grant record from `req.rights_id` so the implementation reads
    // the resolved state from `ctx.store` (or as `params.rights_grant`
    // — see field-name divergence note on `acquireRights` above; this
    // tool attaches under `rights_grant` because the wire payload has
    // no `rights` field). Schema-driven via `x-entity` (#1109). Async
    // delivery — when the change requires rights-holder counter-
    // signature — rides the buyer's `push_notification_config` webhook;
    // the immediate response carries `implementation_date: null` to
    // signal pending state.
    updateRights: async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      await hydrateForTool(ctxMetadataStore, reqCtx.account?.id, 'update_rights', params, logger);
      return projectSync(
        () => br.updateRightsLegacy(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    },
  };
}

function buildGovernanceHandlers<P extends DecisioningPlatform<any, any>>(
  platform: P,
  ctxFor: CtxForFn
): GovernanceHandlers<Account> | undefined {
  const cg = platform.campaignGovernance;
  const pl = platform.propertyLists;
  const cl = platform.collectionLists;
  const cs = platform.contentStandards;
  if (!cg && !pl && !cl && !cs) return undefined;

  const handlers: GovernanceHandlers<Account> = {};

  if (cg) {
    handlers.checkGovernance = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cg.checkGovernance(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    handlers.syncPlans = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cg.syncPlans(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    handlers.reportPlanOutcome = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cg.reportPlanOutcome(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    handlers.getPlanAuditLogs = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cg.getPlanAuditLogs(params, reqCtx),
        r => r
      );
    };
  }

  if (pl) {
    handlers.createPropertyList = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => pl.createPropertyList(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    handlers.updatePropertyList = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => pl.updatePropertyList(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    handlers.getPropertyList = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => pl.getPropertyList(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    handlers.listPropertyLists = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => pl.listPropertyLists(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    handlers.deletePropertyList = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => pl.deletePropertyList(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
  }

  if (cl) {
    handlers.createCollectionList = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cl.createCollectionList(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    handlers.updateCollectionList = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cl.updateCollectionList(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    handlers.getCollectionList = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cl.getCollectionList(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    handlers.listCollectionLists = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cl.listCollectionLists(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    handlers.deleteCollectionList = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cl.deleteCollectionList(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
  }

  if (cs) {
    handlers.listContentStandards = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cs.listContentStandardsLegacy(params, reqCtx),
        r => r
      );
    };
    handlers.getContentStandards = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cs.getContentStandardsLegacy(params, reqCtx),
        r => r
      );
    };
    handlers.createContentStandards = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cs.createContentStandardsLegacy(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    handlers.updateContentStandards = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cs.updateContentStandardsLegacy(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    handlers.calibrateContent = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cs.calibrateContentLegacy(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    handlers.validateContentDelivery = async (params, ctx) => {
      const reqCtx = ctxFor(ctx, params);
      return projectSync(
        () => cs.validateContentDeliveryLegacy(asValidatedDomainRequest(params), reqCtx),
        r => r
      );
    };
    if (cs.getMediaBuyArtifactsLegacy) {
      handlers.getMediaBuyArtifacts = async (params, ctx) => {
        const reqCtx = ctxFor(ctx, params);
        return projectSync(
          () => cs.getMediaBuyArtifactsLegacy!(asValidatedDomainRequest(params), reqCtx),
          r => r
        );
      };
    }
    if (cs.getCreativeFeaturesLegacy) {
      handlers.getCreativeFeatures = async (params, ctx) => {
        const reqCtx = ctxFor(ctx, params);
        return projectSync(
          () => cs.getCreativeFeaturesLegacy!(asValidatedDomainRequest(params), reqCtx),
          r => r
        );
      };
    }
  }

  return handlers;
}

type SyncAccountsEntry = AccountReference & {
  account?: AccountReference;
  brand?: BrandReference;
  operator?: string;
  billing?: BillingParty;
  payment_terms?: PaymentTerms;
  billing_entity?: unknown;
};

type SyncAccountsPolicyResult = {
  acceptedEntries: SyncAccountsEntry[];
  acceptedParams: Record<string, unknown>;
  failedRows: Map<number, SyncAccountsResultRow>;
};

const BILLING_VALUES: readonly BillingParty[] = ['operator', 'agent', 'advertiser'];

function isBillingParty(value: unknown): value is BillingParty {
  return typeof value === 'string' && (BILLING_VALUES as readonly string[]).includes(value);
}

function isPaymentTerms(value: unknown): value is PaymentTerms {
  return typeof value === 'string';
}

function supportedBillingsFor(platform: DecisioningPlatform<any, any>): readonly BillingParty[] {
  const configured = platform.capabilities.supportedBillings;
  return configured?.length ? configured : ['agent'];
}

function entryBrandOperator(entry: SyncAccountsEntry): { brand: BrandReference; operator: string } | undefined {
  if (entry.brand !== undefined && typeof entry.operator === 'string') {
    return { brand: entry.brand, operator: entry.operator };
  }
  const account = entry.account;
  if (
    account !== undefined &&
    'brand' in account &&
    account.brand !== undefined &&
    'operator' in account &&
    typeof account.operator === 'string'
  ) {
    return { brand: account.brand as BrandReference, operator: account.operator };
  }
  return undefined;
}

function entryHasAccountId(entry: SyncAccountsEntry): boolean {
  if (refAccountId(entry) !== undefined) return true;
  return entry.account !== undefined && refAccountId(entry.account) !== undefined;
}

/**
 * Per-entry refusal for `sync_accounts` against an upstream-managed
 * account-id namespace (`resolution: 'derived'`), per adcp#5062.
 *
 * Natural-key provisioning — `{ brand, operator, billing }` at the entry
 * root, or a settings-update entry whose `account` ref is the natural key —
 * is out of scope for a namespace this agent doesn't own: there is nothing
 * for the seller to provision and `(brand, operator)` doesn't address an
 * upstream row. The spec's per-entry code for "the seller does not support
 * the mode this entry requested" is `UNSUPPORTED_PROVISIONING`.
 *
 * Settings-update entries keyed by `account: { account_id }` are NOT
 * refused: #5062 keeps that mode available when the seller exposes it, so
 * an adopter who wires `accounts.upsert` still receives them. This is the
 * narrower rule that replaced "derived forbids sync_accounts outright".
 */
/**
 * Per-entry `UNSUPPORTED_PROVISIONING` for natural-key provisioning against
 * an upstream-managed account namespace. Spec code for "the seller does not
 * support the `sync_accounts` mode this entry requested" (adcp#5062).
 */
function buildUnsupportedProvisioningError(index: number): AdcpStructuredError {
  return new AdcpError('UNSUPPORTED_PROVISIONING', {
    message:
      'This agent fronts an upstream-managed account namespace: sync_accounts cannot provision ' +
      'accounts by the brand + operator natural key. Accounts are created on the upstream platform and ' +
      'discovered through list_accounts.',
    recovery: 'correctable',
    field: `accounts[${index}].brand`,
    suggestion:
      'Call list_accounts to discover the account_id, then re-issue settings-update entries as ' +
      'account: { account_id } — or drop the entry if you only meant to provision.',
  }).toStructuredError();
}

/**
 * Normalize a `sync_accounts` entry to the single account reference it
 * carries — or report that it carries none, or more than one.
 *
 * The schema models entry keys as a per-entry `oneOf` (provisioning trio at
 * the root XOR an `account` ref), but request validation is relaxable, and a
 * gate that reads one location while a later step reads another is a
 * bypass: an entry carrying a root `account_id` *and* a nested
 * `account: { brand, operator }` would be accepted on the id it never uses
 * and then written against the natural key nobody verified. So the
 * reference location is resolved exactly once, here, and anything
 * ambiguous is refused rather than disambiguated by precedence.
 */
function normalizeSyncAccountsReference(
  entry: SyncAccountsEntry
):
  | { kind: 'account_id'; accountId: string }
  | { kind: 'natural_key_provisioning' }
  | { kind: 'natural_key_reference' }
  | { kind: 'ambiguous' }
  | { kind: 'none' } {
  const rootAccountId = refAccountId(entry);
  const rootNaturalKey = entry.brand !== undefined || entry.operator !== undefined;
  const nested = entry.account;
  const nestedAccountId = refAccountId(nested);
  const nestedNaturalKey = refHasNaturalKey(nested);

  const locations = [rootAccountId !== undefined, rootNaturalKey, nested !== undefined].filter(Boolean).length;
  if (locations > 1) return { kind: 'ambiguous' };
  if (nestedAccountId !== undefined && nestedNaturalKey) return { kind: 'ambiguous' };

  if (rootAccountId !== undefined) return { kind: 'account_id', accountId: rootAccountId };
  if (rootNaturalKey) return { kind: 'natural_key_provisioning' };
  if (nestedAccountId !== undefined) return { kind: 'account_id', accountId: nestedAccountId };
  if (nestedNaturalKey) return { kind: 'natural_key_reference' };
  return { kind: 'none' };
}

/**
 * Classify one `sync_accounts` entry against the upstream-managed
 * (`resolution: 'derived'`) account model, per adcp#5062.
 *
 * - exactly one `account_id` (root or under `account`) — settings-update
 *   mode. Accepted; the seller's own `upsert` decides whether it supports
 *   the write. The resolved id is returned so the reachability check reads
 *   the same reference this classification accepted.
 * - flat `{ brand, operator, billing }` — natural-key provisioning. Refused
 *   with the spec's per-entry `UNSUPPORTED_PROVISIONING`: there is nothing
 *   to provision in a namespace the agent doesn't own.
 * - `account: { brand, operator }` — a natural-key *reference* into an
 *   account-id namespace. Refused as `INVALID_REQUEST` (not
 *   `UNSUPPORTED_PROVISIONING`, which is about the mode, not the ref shape)
 *   with the same field pointer discipline as the task-level refusal.
 * - more than one reference, or none — malformed against the request
 *   schema's per-entry `oneOf`. `INVALID_REQUEST`, raised at operation level
 *   when no response row can be built for it (`sync-accounts-response.json`
 *   requires `brand` + `operator` on every row).
 */
function classifyUpstreamManagedSyncEntry(
  entry: SyncAccountsEntry,
  index: number
): { accepted: true; accountId: string } | { accepted: false; error: AdcpStructuredError } {
  const reference = normalizeSyncAccountsReference(entry);

  switch (reference.kind) {
    case 'account_id':
      return { accepted: true, accountId: reference.accountId };

    case 'natural_key_reference':
      return {
        accepted: false,
        error: new AdcpError('INVALID_REQUEST', {
          message:
            'This agent fronts an upstream-managed account namespace: accounts are addressed by ' +
            'account.account_id, not by the brand + operator natural key.',
          recovery: 'correctable',
          field: `accounts[${index}].account.brand`,
          suggestion: 'Call list_accounts to discover the account_id, then send account: { account_id }.',
        }).toStructuredError(),
      };

    case 'natural_key_provisioning':
      if (entryBrandOperator(entry) === undefined) {
        // Half a natural key (brand without operator, or vice versa). That's
        // a malformed entry, not an unsupported mode — and no response row
        // can be built for it, so it's operation-level.
        throw new AdcpError('INVALID_REQUEST', {
          message: `sync_accounts entry ${index} carries an incomplete natural key: brand and operator are both required.`,
          recovery: 'correctable',
          field: `accounts[${index}]`,
          suggestion: 'Send account: { account_id } — this agent addresses accounts by id.',
        });
      }
      return { accepted: false, error: buildUnsupportedProvisioningError(index) };

    case 'ambiguous':
      // Never disambiguate by precedence — the entry claims two account
      // references and we cannot know which one the buyer meant to write to.
      throw new AdcpError('INVALID_REQUEST', {
        message:
          `sync_accounts entry ${index} carries more than one account reference. Send exactly one: either ` +
          `a brand + operator natural key at the entry root, or account: { account_id }.`,
        recovery: 'correctable',
        field: `accounts[${index}]`,
        suggestion: 'Drop the extra reference — this agent addresses accounts by account.account_id.',
      });

    default:
      throw new AdcpError('INVALID_REQUEST', {
        message: `sync_accounts entry ${index} carries neither a brand + operator natural key nor an account reference.`,
        recovery: 'correctable',
        field: `accounts[${index}]`,
        suggestion: 'Send account: { account_id } — this agent addresses accounts by id.',
      });
  }
}

/**
 * Verify every accepted (`account_id`-keyed) `sync_accounts` entry against
 * what the caller's credential can actually reach, before any write runs.
 *
 * `sync_accounts` and `sync_governance` are the two account-scoped surfaces
 * that never called `accounts.resolve` — the account reference travels
 * inside the batch rather than as the request's `account`. On an
 * upstream-managed namespace `account_id` is now the *only* accepted entry
 * shape, so without this every accepted entry would be an unverified,
 * buyer-chosen write target (settings, payment terms, notification webhook
 * destinations) on someone else's account.
 *
 * Operation-level `ACCOUNT_NOT_FOUND` rather than a per-entry row: the
 * response row schema requires `brand` + `operator`, which by definition we
 * don't have for an account we just refused to resolve. Failing the batch
 * also means no partial writes ran before the refusal.
 */
async function assertDerivedSyncAccountEntriesReachable(
  accounts: DecisioningPlatform<any, any>['accounts'],
  entries: readonly SyncAccountsEntry[],
  resolveCtx: ResolveContext,
  logger: AdcpLogger
): Promise<void> {
  for (const [index, entry] of entries.entries()) {
    // Re-normalize rather than trusting a caller-passed id: this and the
    // classification above must read the same reference, or the gate can
    // accept on one claim and write against another.
    const verdict = classifyUpstreamManagedSyncEntry(entry, index);
    if (!verdict.accepted) {
      // Unreachable via the two call sites (both filter refusals out first);
      // fail closed rather than silently skipping an unverified entry.
      throw new AdcpError(verdict.error.code, {
        message: verdict.error.message,
        recovery: verdict.error.recovery,
        ...(verdict.error.field !== undefined && { field: verdict.error.field }),
        ...(verdict.error.suggestion !== undefined && { suggestion: verdict.error.suggestion }),
      });
    }
    let resolved: Account | null = null;
    try {
      resolved = assertResolvedAccountMatchesRef(
        accounts.resolution,
        { account_id: verdict.accountId },
        await accounts.resolve({ account_id: verdict.accountId }, resolveCtx),
        logger
      );
    } catch (err) {
      if (!(err instanceof AccountNotFoundError)) throw err;
      resolved = null;
    }
    if (resolved == null) {
      // Unindexed pointer on purpose: this helper sees the post-refusal
      // subset, so an index here would not be the buyer's request index.
      throw new AdcpError('ACCOUNT_NOT_FOUND', {
        message: 'The specified account does not exist',
        recovery: 'terminal',
        field: 'accounts[].account.account_id',
        suggestion: 'Call list_accounts to discover the accounts your credential can reach.',
      });
    }
  }
}

/**
 * Apply the upstream-managed account gate to an **adopter-supplied**
 * `sync_accounts` handler (`opts.accounts.syncAccounts` at the merge seam).
 *
 * The platform-derived handler applies the same rules inside
 * `enforceSyncAccountsCommercialPolicy`, where it can keep per-entry error
 * indices aligned with the buyer's request. This wrapper exists because the
 * merge seam is a documented wiring: gating only the platform path left an
 * adopter handler receiving natural-key provisioning entries the contract
 * says it never sees.
 *
 * Refused entries never reach the inner handler — the refusal is a key-shape
 * verdict, so no provisioning side effects may run for them. Their rows are
 * spliced back at their original request indices so the response stays
 * positionally aligned with `accounts[]`. The inner handler sees a filtered
 * array, so any index it reports in its own per-entry errors is relative to
 * that array; adopters who need request-aligned indices should key errors
 * off the entry's account reference instead.
 */
function guardAdopterSyncAccounts<TAccount>(
  handlers: AccountHandlers<TAccount> | undefined,
  platform: DecisioningPlatform<any, any>,
  platformDerived: AccountHandlers<Account>,
  logger: AdcpLogger
): AccountHandlers<TAccount> | undefined {
  const inner = handlers?.syncAccounts;
  if (handlers === undefined || inner === undefined) return handlers;
  if (normalizeAccountResolution(platform.accounts.resolution) !== 'derived') return handlers;
  // Platform-derived handler won the merge — its own policy pass already
  // applies the gate with request-aligned indices. Don't double-wrap.
  if ((inner as unknown) === (platformDerived.syncAccounts as unknown)) return handlers;

  return {
    ...handlers,
    syncAccounts: async (params, ctx) => {
      const entries = (Array.isArray(params.accounts) ? params.accounts : []) as SyncAccountsEntry[];
      const refusedRows = new Map<number, WireSyncAccountRow>();
      const accepted: SyncAccountsEntry[] = [];
      entries.forEach((entry, index) => {
        const verdict = classifyUpstreamManagedSyncEntry(entry, index);
        if (verdict.accepted) {
          accepted.push(entry);
          return;
        }
        refusedRows.set(index, toWireSyncAccountRow(failedSyncAccountRow(entry, verdict.error)));
      });

      const resolveCtx = toResolveCtx(ctx, 'sync_accounts', params as Record<string, unknown>);
      await assertDerivedSyncAccountEntriesReachable(platform.accounts, accepted, resolveCtx, logger);

      if (refusedRows.size === 0) return inner(params, ctx);

      const dryRun = (params as { dry_run?: unknown }).dry_run === true;
      if (accepted.length === 0) {
        return {
          ...(dryRun && { dry_run: true }),
          accounts: entries.map((_entry, index) => refusedRows.get(index)!),
        } as Awaited<ReturnType<NonNullable<AccountHandlers<TAccount>['syncAccounts']>>>;
      }

      const result = await inner({ ...params, accounts: accepted } as typeof params, ctx);
      const rows = readSyncAccountRows(result);
      if (rows === undefined) {
        // The inner handler already failed the operation (error envelope) —
        // there is nothing to splice into and the whole batch failed anyway;
        // surface its verdict unchanged.
        if (isErrorShapedResult(result)) return result;
        throw new Error(
          'sync_accounts: cannot apply the upstream-managed account gate — the handler returned no accounts[] ' +
            'array to merge the per-entry refusal rows into.'
        );
      }
      if (rows.length !== accepted.length) {
        throw new Error(
          `sync_accounts: handler returned ${rows.length} row(s) for ${accepted.length} accepted entry/entries; ` +
            'cannot realign the per-entry refusal rows with the request.'
        );
      }
      let acceptedIndex = 0;
      const combined = entries.map((_entry, index) => refusedRows.get(index) ?? rows[acceptedIndex++]!);
      // New objects throughout: adopter handlers legitimately return cached
      // or frozen results (the standard idempotency-replay shape), and
      // splicing into their array would corrupt the cache.
      return withSyncAccountRows(result, combined);
    },
  };
}

/**
 * Apply the upstream-managed account gate to the merged `sync_governance`
 * handler (`resolution: 'derived'` only).
 *
 * Same reasoning as `sync_accounts`: the account reference travels inside
 * the batch, so `accounts.resolve` never ran for it, and `sync_governance`
 * writes the governance agent that authorizes spend on the account. Every
 * entry is therefore verified against what the caller's credential can
 * reach before the seller persists anything.
 *
 * Per-entry here (unlike `sync_accounts`) because the response row echoes
 * the `account` reference — `sync-governance-response.json` needs no
 * natural key — so a refusal is expressible without inventing one. Refused
 * entries never reach the inner handler; their rows are spliced back at
 * their original request indices.
 */
function guardDerivedSyncGovernance<TAccount>(
  handlers: AccountHandlers<TAccount> | undefined,
  platform: DecisioningPlatform<any, any>,
  logger: AdcpLogger
): AccountHandlers<TAccount> | undefined {
  const inner = handlers?.syncGovernance;
  if (handlers === undefined || inner === undefined) return handlers;
  if (normalizeAccountResolution(platform.accounts.resolution) !== 'derived') return handlers;

  return {
    ...handlers,
    syncGovernance: async (params, ctx) => {
      const entries = (Array.isArray(params.accounts) ? params.accounts : []) as SyncGovernanceRequest['accounts'];
      const resolveCtx = toResolveCtx(ctx, 'sync_governance', params as Record<string, unknown>);
      const refusedRows = new Map<number, WireSyncGovernanceRow>();
      const accepted: SyncGovernanceRequest['accounts'] = [];

      for (const [index, entry] of entries.entries()) {
        const ref = entry.account as AccountReference | undefined;
        const accountId = refAccountId(ref);
        // An entry claiming both arms is refused rather than resolved by
        // precedence: we would verify the id while the adopter routes on the
        // natural key (or vice versa). Same rule as `sync_accounts`.
        if (accountId !== undefined && refHasNaturalKey(ref)) {
          refusedRows.set(index, {
            account: ref as WireSyncGovernanceRow['account'],
            status: 'failed',
            errors: [
              new AdcpError('INVALID_REQUEST', {
                message:
                  `sync_governance entry ${index} carries both an account_id and a brand + operator natural ` +
                  `key. Send exactly one — this agent addresses accounts by account_id.`,
                recovery: 'correctable',
                field: `accounts[${index}].account`,
                suggestion: 'Drop the brand + operator fields and send account: { account_id }.',
              }).toStructuredError(),
            ],
          });
          continue;
        }
        if (accountId === undefined) {
          refusedRows.set(index, {
            account: ref as WireSyncGovernanceRow['account'],
            status: 'failed',
            errors: [
              new AdcpError('INVALID_REQUEST', {
                message:
                  'This agent fronts an upstream-managed account namespace: accounts are addressed by ' +
                  'account.account_id, not by the brand + operator natural key.',
                recovery: 'correctable',
                field: `accounts[${index}].account.brand`,
                suggestion: 'Call list_accounts to discover the account_id, then send account: { account_id }.',
              }).toStructuredError(),
            ],
          });
          continue;
        }
        let resolved: Account | null = null;
        try {
          resolved = assertResolvedAccountMatchesRef(
            platform.accounts.resolution,
            { account_id: accountId },
            await platform.accounts.resolve({ account_id: accountId }, resolveCtx),
            logger
          );
        } catch (err) {
          if (!(err instanceof AccountNotFoundError)) throw err;
        }
        if (resolved == null) {
          refusedRows.set(index, {
            account: ref as WireSyncGovernanceRow['account'],
            status: 'failed',
            errors: [
              new AdcpError('ACCOUNT_NOT_FOUND', {
                message: 'The specified account does not exist',
                recovery: 'terminal',
                field: `accounts[${index}].account.account_id`,
                suggestion: 'Call list_accounts to discover the accounts your credential can reach.',
              }).toStructuredError(),
            ],
          });
          continue;
        }
        accepted.push(entry);
      }

      if (refusedRows.size === 0) return inner(params, ctx);
      if (accepted.length === 0) {
        return { accounts: entries.map((_entry, index) => refusedRows.get(index)!) } as Awaited<
          ReturnType<NonNullable<AccountHandlers<TAccount>['syncGovernance']>>
        >;
      }

      const result = await inner({ ...params, accounts: accepted } as typeof params, ctx);
      const rows = readSyncAccountRows(result);
      if (rows === undefined) {
        if (isErrorShapedResult(result)) return result;
        throw new Error(
          'sync_governance: cannot apply the upstream-managed account gate — the handler returned no accounts[] ' +
            'array to merge the per-entry refusal rows into.'
        );
      }
      if (rows.length !== accepted.length) {
        throw new Error(
          `sync_governance: handler returned ${rows.length} row(s) for ${accepted.length} accepted entry/entries; ` +
            'cannot realign the per-entry refusal rows with the request.'
        );
      }
      let acceptedIndex = 0;
      const combined = entries.map((_entry, index) => refusedRows.get(index) ?? rows[acceptedIndex++]!);
      return withSyncAccountRows(result, combined);
    },
  };
}

/**
 * Read the `accounts[]` row array off a `sync_accounts` handler result —
 * either a bare result object or an MCP tool response carrying
 * `structuredContent`.
 */
function readSyncAccountRows(result: unknown): readonly unknown[] | undefined {
  if (!isPlainObject(result)) return undefined;
  if (Array.isArray(result.accounts)) return result.accounts;
  const structured = (result as { structuredContent?: unknown }).structuredContent;
  if (isPlainObject(structured) && Array.isArray(structured.accounts)) return structured.accounts;
  return undefined;
}

/** Rebuild a handler result with a replacement `accounts[]` array. */
function withSyncAccountRows<T>(result: T, rows: readonly unknown[]): T {
  if (!isPlainObject(result)) return result;
  if (Array.isArray(result.accounts)) return { ...result, accounts: [...rows] } as T;
  const structured = (result as { structuredContent?: unknown }).structuredContent;
  if (isPlainObject(structured) && Array.isArray(structured.accounts)) {
    return { ...result, structuredContent: { ...structured, accounts: [...rows] } } as T;
  }
  return result;
}

/** True when a handler result is already an error envelope. */
function isErrorShapedResult(result: unknown): boolean {
  if (!isPlainObject(result)) return false;
  if (result.isError === true) return true;
  if (result.adcp_error !== undefined) return true;
  const structured = (result as { structuredContent?: unknown }).structuredContent;
  return isPlainObject(structured) && structured.adcp_error !== undefined;
}

function failedSyncAccountRow(entry: SyncAccountsEntry, error: AdcpStructuredError): SyncAccountsResultRow {
  const key = entryBrandOperator(entry);
  if (key === undefined) {
    throw new AdcpError(error.code, {
      message: error.message,
      recovery: error.recovery,
      ...(error.field !== undefined && { field: error.field }),
      ...(error.suggestion !== undefined && { suggestion: error.suggestion }),
      ...(error.retry_after !== undefined && { retry_after: error.retry_after }),
      ...(error.details !== undefined && { details: error.details }),
    });
  }
  return {
    brand: key.brand,
    operator: key.operator,
    action: 'failed',
    status: 'rejected',
    errors: [error],
  };
}

function buildBillingNotSupportedError(opts: {
  requestedBilling: BillingParty;
  supportedBillings?: readonly BillingParty[];
  exposeCapabilityScope: boolean;
}): AdcpStructuredError {
  return new AdcpError('BILLING_NOT_SUPPORTED', {
    message: `Billing value "${opts.requestedBilling}" is not supported for this account sync request.`,
    recovery: 'correctable',
    field: 'accounts[].billing',
    ...(opts.exposeCapabilityScope && opts.supportedBillings !== undefined
      ? { details: { scope: 'capability', supported_billing: [...opts.supportedBillings] } }
      : {}),
  }).toStructuredError();
}

function buildBillingNotPermittedError(
  agent: BuyerAgent,
  requestedBilling: BuyerAgentBillingMode
): AdcpStructuredError {
  const fallback = suggestBilling(agent.billing_capabilities, requestedBilling);
  return new AdcpError('BILLING_NOT_PERMITTED_FOR_AGENT', {
    message: `Billing value "${requestedBilling}" is not permitted for this buyer agent.`,
    recovery: 'correctable',
    field: 'accounts[].billing',
    details: {
      rejected_billing: requestedBilling,
      ...(fallback !== undefined && { suggested_billing: fallback }),
    },
  }).toStructuredError();
}

function enforceSyncAccountsCommercialPolicy<P extends DecisioningPlatform<any, any>>(
  platform: P,
  params: Record<string, unknown>,
  resolveCtx: ResolveContext
): SyncAccountsPolicyResult {
  const entries = ((params.accounts as unknown[]) ?? []) as SyncAccountsEntry[];
  const supportedBillings = supportedBillingsFor(platform);
  const supportedPaymentTerms = platform.capabilities.supportedPaymentTerms;
  const failedRows = new Map<number, SyncAccountsResultRow>();
  const acceptedEntries: SyncAccountsEntry[] = [];

  const isUpstreamManagedNamespace = normalizeAccountResolution(platform.accounts.resolution) === 'derived';
  // A caller pinned below AdCP 3.3 was never served a 1.2 report definition. Naming one fails the
  // whole request before the handler runs: dropping just that entry would shorten a delete_missing
  // roster (deleting the account), and an entry keyed by account_id has no row a 3.2 caller accepts.
  if (!acceptsReportDefinition12(resolveCtx.servedAdcpVersion)) {
    const unserved = new Map(Object.entries(platform.reporting?.adcp33OnlyOfferings ?? {}));
    for (const entry of unserved.size > 0 ? entries : []) {
      const configs = (entry as { reporting_delivery_configs?: unknown }).reporting_delivery_configs;
      for (const config of Array.isArray(configs) ? configs : []) {
        const offeringId = (config as { offering_id?: unknown } | null)?.offering_id;
        const reason = typeof offeringId === 'string' ? unserved.get(offeringId) : undefined;
        if (reason === undefined) continue;
        throw reportingOfferingRequiresAdcp33Error(offeringId as string, reason);
      }
    }
  }

  entries.forEach((entry, index) => {
    // Account-model gate first: an entry is refused on its key shape
    // regardless of whether its billing values would have passed. Per-entry
    // (not operation-level) so a mixed batch still applies the entries the
    // seller can honor, and evaluated here — inside the policy pass — so the
    // `accounts[i]` pointers stay aligned with the buyer's request array.
    if (isUpstreamManagedNamespace) {
      const verdict = classifyUpstreamManagedSyncEntry(entry, index);
      if (!verdict.accepted) {
        failedRows.set(index, failedSyncAccountRow(entry, verdict.error));
        return;
      }
    }

    const hasBillableFields =
      entry.billing !== undefined || entry.payment_terms !== undefined || entry.billing_entity !== undefined;
    if (hasBillableFields && entryBrandOperator(entry) === undefined && !entryHasAccountId(entry)) {
      throw new AdcpError('BRAND_REQUIRED', {
        message: 'Billable account sync entries require a brand reference or account_id.',
        recovery: 'correctable',
        field: `accounts[${index}].brand`,
      });
    }

    let failure: AdcpStructuredError | undefined;
    if (isBillingParty(entry.billing)) {
      if (!supportedBillings.includes(entry.billing)) {
        failure = buildBillingNotSupportedError({
          requestedBilling: entry.billing,
          supportedBillings,
          exposeCapabilityScope: true,
        });
      } else if (platform.agentRegistry !== undefined && resolveCtx.agent === undefined) {
        failure = buildBillingNotSupportedError({
          requestedBilling: entry.billing,
          exposeCapabilityScope: false,
        });
      } else if (resolveCtx.agent !== undefined && !resolveCtx.agent.billing_capabilities.has(entry.billing)) {
        failure = buildBillingNotPermittedError(resolveCtx.agent, entry.billing);
      }
    }

    if (
      failure === undefined &&
      supportedPaymentTerms !== undefined &&
      supportedPaymentTerms.length > 0 &&
      isPaymentTerms(entry.payment_terms) &&
      !supportedPaymentTerms.includes(entry.payment_terms)
    ) {
      failure = new AdcpError('PAYMENT_TERMS_NOT_SUPPORTED', {
        message: `Payment terms "${entry.payment_terms}" are not supported for this account sync request.`,
        recovery: 'correctable',
        field: `accounts[${index}].payment_terms`,
      }).toStructuredError();
    }

    if (failure !== undefined) {
      failedRows.set(index, failedSyncAccountRow(entry, failure));
    } else {
      acceptedEntries.push(entry);
    }
  });

  return {
    acceptedEntries,
    acceptedParams: { ...params, accounts: acceptedEntries },
    failedRows,
  };
}

function buildAccountHandlers<P extends DecisioningPlatform<any, any>>(
  platform: P,
  ctxFor: CtxForFn,
  logger: AdcpLogger = DEFAULT_FRAMEWORK_LOGGER,
  implicitIdentityPolicy: ImplicitIdentityPolicy = STRICT_IMPLICIT_IDENTITY_POLICY
): AccountHandlers<Account> {
  const accounts = platform.accounts;

  // Only emit framework-derived handlers for methods the platform actually
  // implements. Emitting an UNSUPPORTED_FEATURE stub for an undefined
  // method shadows adopter-supplied `opts.accounts.{syncAccounts,listAccounts}`
  // fillers under the merge seam (platform-derived wins per-key), so the
  // adopter's working handler silently never runs. This pattern matches the
  // gating already used for `reportUsage` / `getAccountFinancials` below.
  // Adopters who claim sync_accounts / list_accounts capability without
  // implementing `accounts.upsert` / `accounts.list` AND without supplying a
  // merge-seam override get framework's "tool not registered" path —
  // closer to the truth than a fabricated UNSUPPORTED_FEATURE envelope.
  const handlers: AccountHandlers<Account> = {};

  if (accounts.upsert) {
    handlers.syncAccounts = async (params, ctx) => {
      const dryRun = params.dry_run === true;
      const originalCount = ((params.accounts as unknown[]) ?? []).length;
      const resolveCtx = toResolveCtx(ctx, 'sync_accounts', params);
      const policy = enforceSyncAccountsCommercialPolicy(platform, params as Record<string, unknown>, resolveCtx);
      const requested = structuredClone(policy.acceptedEntries);
      const indices = ((params.accounts as unknown[]) ?? [])
        .map((_, index) => index)
        .filter(index => !policy.failedRows.has(index));
      if (normalizeAccountResolution(accounts.resolution) === 'derived') {
        await assertDerivedSyncAccountEntriesReachable(
          accounts,
          requested,
          toResolveCtx(ctx, 'sync_accounts', structuredClone(policy.acceptedParams)),
          logger
        );
      }
      const dispatchCtx =
        policy.failedRows.size === 0 ? resolveCtx : toResolveCtx(ctx, 'sync_accounts', policy.acceptedParams);
      return projectSync(
        async () => {
          const existing = await existingSyncAccounts(accounts, requested, dispatchCtx, logger);
          const writeParams = structuredClone(policy.acceptedParams);
          const entries = writeParams.accounts as SyncAccountsEntry[];
          const rows =
            entries.length > 0
              ? await accounts.upsert!(entries as AccountReference[], {
                  ...toResolveCtx(ctx, 'sync_accounts', writeParams),
                  existing: existing.map(account =>
                    account ? { ...account, billing: account.billing && { ...account.billing } } : null
                  ),
                })
              : [];
          if (rows.length !== requested.length) {
            throw new Error(
              `sync_accounts accounts.upsert returned ${rows.length} ${
                rows.length === 1 ? 'row' : 'rows'
              } for ${requested.length} accepted account ${requested.length === 1 ? 'entry' : 'entries'}`
            );
          }
          return checkSyncAccountRows(accounts, requested, existing, rows, indices, dispatchCtx, logger);
        },
        rows => {
          if (policy.failedRows.size === 0) {
            return {
              ...(dryRun && { dry_run: true }),
              accounts: rows.map(toWireSyncAccountRow),
            };
          }
          const combined: SyncAccountsResultRow[] = [];
          let acceptedIndex = 0;
          for (let index = 0; index < originalCount; index += 1) {
            const failed = policy.failedRows.get(index);
            if (failed !== undefined) {
              combined.push(failed);
            } else {
              combined.push(rows[acceptedIndex] as SyncAccountsResultRow);
              acceptedIndex += 1;
            }
          }
          return {
            ...(dryRun && { dry_run: true }),
            accounts: combined.map(toWireSyncAccountRow),
          };
        }
      );
    };
  }

  if (accounts.syncGovernance) {
    handlers.syncGovernance = async (params, ctx) => {
      const entries = params.accounts as SyncGovernanceRequest['accounts'];
      const resolveCtx = toResolveCtx(ctx, 'sync_governance', params);
      return projectSync(
        () => accounts.syncGovernance!(entries, resolveCtx),
        rows => ({ accounts: rows.map(toWireSyncGovernanceRow) })
      );
    };
  }

  if (accounts.list) {
    handlers.listAccounts = async (params, ctx) => {
      const filter = params as Parameters<NonNullable<typeof accounts.list>>[0];
      const resolveCtx = toResolveCtx(ctx, 'list_accounts', params);
      // Wrap in projectSync so adopter `throw new AdcpError('PERMISSION_DENIED', ...)`
      // from the list impl projects to the structured wire envelope rather
      // than falling through to the framework's `SERVICE_UNAVAILABLE` mapping.
      //
      // Wire shape: 3.0 + 3.1 `list-accounts-response` model pagination via a
      // `pagination` block referencing `core/pagination-response.json`
      // (`has_more` required, `cursor` present only when `has_more=true`).
      // Emitting top-level `next_cursor` — the shape shipped before this fix —
      // was schema-invisible (`additionalProperties: true` on the response) but
      // silently failed the `pagination_integrity_list_accounts` storyboard's
      // `field_value pagination.has_more: true` + `field_present pagination.cursor`
      // assertions for every adopter, regardless of `CursorPage` output.
      // See adcontextprotocol/adcp#5723 for the reproduction from a 3.1 seller.
      return projectSync(
        async () => {
          const page = await accounts.list!(filter, resolveCtx);
          // AdCP 3.3 account.requests: the caller's requests ride on list_accounts when asked for, and
          // only on releases that define them (capabilities hide account.requests below 3.3 too).
          const served = ctx.servedAdcpVersion;
          const requests =
            accounts.listRequests &&
            isAdcpVersionAtLeast(served, '3.3.0-beta.0') &&
            (filter.include_requests === true ||
              filter.request_ids !== undefined ||
              filter.requests_pagination !== undefined)
              ? await accounts.listRequests(filter, resolveCtx)
              : undefined;
          const listed = await projectAccountList(accounts, page.items, resolveCtx, logger);
          // Account.revision is an AdCP 3.2 field: not served to an earlier release.
          if (served !== undefined && !isAdcpVersionAtLeast(served, '3.2.0-beta.0')) {
            for (const row of listed) delete row.revision;
          }
          const response = {
            status: 'completed' as const,
            accounts: listed,
            pagination: {
              has_more: page.nextCursor != null,
              ...(page.nextCursor != null && { cursor: page.nextCursor }),
              ...(page.totalCount !== undefined && { total_count: page.totalCount }),
            },
            ...(requests && {
              account_requests: requests.items,
              account_requests_pagination: {
                has_more: requests.nextCursor != null,
                ...(requests.nextCursor != null && { cursor: requests.nextCursor }),
                ...(requests.totalCount !== undefined && { total_count: requests.totalCount }),
              },
            }),
          };
          return platform.reporting?.projectListAccounts
            ? platform.reporting.projectListAccounts(filter, response, resolveCtx)
            : response;
        },
        response => response
      );
    };
  }

  if (accounts.listChanges) {
    handlers.listAccountChanges = async (params, ctx) => {
      const request = params as ListAccountChangesRequest;
      const resolveCtx = toResolveCtx(ctx, 'list_account_changes', params);
      const accountRef = asValidatedDomainRequest<AccountReference>(params.account);
      enforceAccountRefShapeForResolution(accounts.resolution, accountRef);
      const resolved = assertResolvedAccountMatchesRef(
        accounts.resolution,
        accountRef,
        await accounts.resolve(accountRef, resolveCtx),
        logger,
        implicitIdentityPolicy,
        ctx.servedAdcpVersion
      );
      if (!resolved) {
        const suggestion = accountNotFoundSuggestion(accounts.resolution);
        throw new AdcpError('ACCOUNT_NOT_FOUND', {
          message: 'Account not found',
          recovery: 'terminal',
          ...(suggestion !== undefined && { suggestion }),
        });
      }
      const account = cloneAccountForRequest(resolved);
      const toolCtx = { ...resolveCtx, account };
      return projectSync(
        () => accounts.listChanges!(request, toolCtx),
        page => page,
        accounts.refreshToken ? { account, fn: accounts.refreshToken.bind(accounts) } : undefined
      );
    };
  }

  if (accounts.reportUsage) {
    handlers.reportUsage = async (params, ctx) => {
      const resolveCtx = toResolveCtx(ctx, 'report_usage', params);
      return projectSync(
        () => accounts.reportUsage!(asValidatedDomainRequest(params), resolveCtx),
        r => r
      );
    };
  }

  if (accounts.getAccountFinancials) {
    handlers.getAccountFinancials = async (params, ctx) => {
      // Resolve the account first so `ctx.account` is populated when the
      // platform method runs. Adopters fronting an upstream platform read
      // tokens / upstream IDs off `ctx.account.ctx_metadata` without
      // having to re-resolve from `params.account`.
      const resolveCtx = toResolveCtx(ctx, 'get_account_financials', params);
      const accountRef = asValidatedDomainRequest<AccountReference | undefined>(params.account);
      enforceAccountRefShapeForResolution(accounts.resolution, accountRef);
      const resolved = assertResolvedAccountMatchesRef(
        accounts.resolution,
        accountRef,
        await accounts.resolve(accountRef, resolveCtx),
        logger,
        implicitIdentityPolicy,
        ctx.servedAdcpVersion
      );
      if (!resolved) {
        const suggestion = accountNotFoundSuggestion(accounts.resolution);
        throw new AdcpError('ACCOUNT_NOT_FOUND', {
          message: 'Account not found',
          recovery: 'terminal',
          ...(suggestion !== undefined && { suggestion }),
        });
      }
      // Request-local clone: refreshToken mutates account.authInfo before the
      // retry. Never write refreshed credentials onto a resolver-owned object;
      // adopters sometimes cache Account rows between requests.
      const account = cloneAccountForRequest(resolved);
      const toolCtx = { ...resolveCtx, account };
      return projectSync(
        () => accounts.getAccountFinancials!(asValidatedDomainRequest(params), toolCtx),
        r => r,
        accounts.refreshToken ? { account, fn: accounts.refreshToken.bind(accounts) } : undefined
      );
    };
  }

  return handlers;
}

// ────────────────────────────────────────────────────────────
// Auto-seed helpers (catalog-backed comply sandbox; issue #1091)
// ────────────────────────────────────────────────────────────

// Auto-seed namespace key extractor. Used by both the write side (the
// `seed.product` / `seed.pricing_option` adapter closures injected
// inline in the auto-seed wiring) and the read side (`makeAutoSeedBridge`
// when `ctx.account?.id` is absent — i.e., the framework didn't
// pre-resolve the account on a custom dispatcher path).
//
// Framework-managed writes and reads prefer `ctx.account.id`. This extractor
// remains only for custom controller paths that cannot supply resolved
// authority and therefore must stay in the caller-provided namespace.
function readAutoSeedAccountId(input: Record<string, unknown>): string | undefined {
  const account = input.account;
  if (account == null || typeof account !== 'object') return undefined;
  const id = (account as { account_id?: unknown }).account_id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

function autoSeedStoreFor(store: Map<string, Map<string, unknown>>, accountId: string): Map<string, unknown> {
  let inner = store.get(accountId);
  if (inner == null) {
    inner = new Map<string, unknown>();
    store.set(accountId, inner);
  }
  return inner;
}

// Build a `TestControllerBridge` over the per-account auto-seed store. The
// bridge filters seeded products by the resolved account so multi-tenant
// servers (TenantRegistry-fronted, or single-tenant with multiple sandbox
// accounts) never leak fixtures across tenants. Reads
// `ctx.account?.id` first (set by `resolveAccount` at request time) and
// falls back to `ctx.input.account.account_id` when no resolver is wired.
function makeAutoSeedBridge(store: Map<string, Map<string, unknown>>): TestControllerBridge<unknown> {
  return {
    getSeededProducts: ctx => {
      const resolved = (ctx.account as { id?: unknown } | undefined)?.id;
      const accountId =
        typeof resolved === 'string' && resolved.length > 0 ? resolved : readAutoSeedAccountId(ctx.input);
      if (accountId == null) return [];
      const inner = store.get(accountId);
      if (inner == null || inner.size === 0) return [];
      const products: Product[] = [];
      for (const [productId, fixture] of inner.entries()) {
        const merged = mergeSeedProduct(
          {},
          {
            ...(fixture && typeof fixture === 'object' ? (fixture as Partial<Product>) : {}),
            product_id: productId,
          }
        );
        products.push(merged as Product);
      }
      return products;
    },
  };
}
