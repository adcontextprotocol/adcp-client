import { assertMCPConnectionPolicy, withMCPConnectionPolicy } from './mcp-connection-policy';
import { VersionUnsupportedError } from '../errors';
// Unified Protocol Interface for AdCP
export {
  callMCPTool,
  callMCPToolWithOAuth,
  connectMCP,
  closeMCPConnections,
  closeOAuthConnections,
  UnauthorizedError,
} from './mcp';

import { closeMCPConnections } from './mcp';
import { closeCurrentMCPConnectionScope, withMCPConnectionScope } from './mcp-scope';
import { closeA2AConnections } from './a2a';
import { randomUUID } from 'node:crypto';

/**
 * Close protocol connections for the given protocol.
 * MCP closes persistent HTTP transports; A2A clears the agent-card client cache.
 */
export async function closeConnections(protocol: 'mcp' | 'a2a' = 'mcp'): Promise<void> {
  if (protocol === 'mcp') {
    await closeMCPConnections();
  } else {
    closeA2AConnections();
  }
}

/** Close the current MCP scope. Without an active MCP scope, leave other callers' sessions open. */
export async function closeScopedConnections(protocol: 'mcp' | 'a2a' = 'mcp'): Promise<void> {
  if (protocol === 'mcp') {
    await closeCurrentMCPConnectionScope();
  } else {
    closeA2AConnections();
  }
}

export { withMCPConnectionScope };
export type { MCPCallOptions, MCPConnectionResult } from './mcp';
export type { MCPTaskConnectionOptions } from './mcp-tasks';
export { callA2ATool, createA2AClientFromCardUrl } from './a2a';
export { DEFAULT_REQUEST_TIMEOUT_MS } from './abort';
export { DEFAULT_MAX_RESPONSE_BYTES, SSE_CUMULATIVE_BUDGET_MULTIPLIER } from './responseSizeLimit';
export {
  callMCPToolWithTasks,
  getMCPTaskStatus,
  getMCPTaskResult,
  listMCPTasks,
  cancelMCPTask,
  mapMCPTaskStatus,
  serverSupportsTasks,
} from './mcp-tasks';

import { callMCPToolWithTasksInContext as callMCPToolWithTasks, callMCPToolWithClient } from './mcp-tasks';
import { callMCPToolWithOAuthInContext as callMCPToolWithOAuth } from './mcp';
import { callA2ATool } from './a2a';
import type { AgentConfig, DebugLogEntry } from '../types';
import type { PushNotificationConfig } from '../types/tools.generated';
import { getAuthToken } from '../auth';
import {
  discoverAuthorizationRequirements,
  NeedsAuthorizationError,
  getAgentStorage,
  ensureClientCredentialsTokens,
} from '../auth/oauth';
import { hasValidatedMcpAuthorizationRequirements } from '../auth/oauth/authorization-required';
import { getNonInteractiveOAuthProvider } from '../auth/oauth/provider-cache';
import { AuthenticationCredentialsRejectedError, is401Error } from '../errors';
import { getSignedRequestRejection } from './signedRequestRejection';
import { isLikelyPrivateUrl } from '../net';
import { validateAgentUrl } from '../validation';
import { withSpan } from '../observability/tracing';
import { LATEST_STABLE_ADCP_VERSION, parseAdcpMajorVersion } from '../version';
import { ConfigurationError } from '../errors';
import { resolveBundleKey, toReleasePrecisionWire, validateAdcpVersionWire } from '../validation/schema-loader';
import { buildAgentSigningContext, CAPABILITY_OP, ensureCapabilityLoaded } from '../signing/client';
import { withResponseSizeLimit } from './responseSizeLimit';
import { preparedProtocolToolCallFor } from './prepared-call-context';
import { isAdcpVersionAtLeast } from '../utils/adcp-version-config';
import {
  isAdcp4OrLater,
  listingVocabularyForRelease,
  renameListingVocabulary,
  toArrayAssetSlots,
} from '../adapters/version/listing-renames-4-0';
import {
  withTransportDiagnostics,
  type TransportActivityHandler as TransportActivityHandlerFn,
} from './transportDiagnostics';

export {
  BODY_SNIPPET_TIMEOUT_MS,
  OBSERVER_FLUSH_TIMEOUT_MS,
  sanitizeTransportHeaders,
  sanitizeTransportUrl,
  withTransportDiagnostics,
  wrapFetchWithTransportDiagnostics,
} from './transportDiagnostics';
export type {
  TransportActivity,
  TransportActivityContext,
  TransportActivityHandler,
  TransportActivityType,
  TransportResponseOutcome,
} from './transportDiagnostics';

export type VersionEnvelopeMode = 'auto' | 'none' | 'major-only';

type AuthorizationRecoveryMode = 'discover' | 'oauth' | 'static' | 'legacy-a2a';

function hasStaticAgentCredentials(agent: AgentConfig, authToken: string | undefined): boolean {
  if (authToken) return true;
  return Object.keys(agent.headers ?? {}).some(key => {
    const normalized = key.toLowerCase();
    return normalized === 'authorization' || normalized === 'x-adcp-auth';
  });
}

/**
 * Derive the wire-level `adcp_major_version` integer from a caller-supplied
 * pin. Returns the newest stable release's major when no pin is provided; throws on a pin
 * that doesn't parse so misuse surfaces at the factory boundary instead
 * of silently emitting the SDK's major.
 *
 * Throws `ConfigurationError` (not a plain `Error`) so a typo'd pin
 * surfaces with the same error class as the construction-time gate in
 * `resolveAdcpVersion` — one shape for all pin-misuse paths.
 */
function resolveWireMajor(adcpVersion: string | undefined): number {
  if (adcpVersion === undefined) return parseAdcpMajorVersion(LATEST_STABLE_ADCP_VERSION);
  const parsed = parseAdcpMajorVersion(adcpVersion);
  if (!Number.isFinite(parsed)) {
    throw new ConfigurationError(
      `adcpVersion ${JSON.stringify(adcpVersion)} is not a valid AdCP version. ` +
        `Expected a semver string (e.g. '3.0.1', '3.1.0-beta.1') or a legacy alias (e.g. 'v3').`,
      'adcpVersion'
    );
  }
  return parsed;
}

/**
 * Returns true when the AdCP release that `bundleKey` identifies declares the
 * top-level `adcp_version` envelope field. The field landed in AdCP 3.1 per
 * spec PR `adcontextprotocol/adcp#3493` — 3.0 (any patch / prerelease) does
 * not carry it; 3.1+ does. Used to gate dual-emit on the wire so a 3.0-pinned
 * client doesn't emit a field its target schema doesn't define.
 */
export function bundleSupportsAdcpVersionField(bundleKey: string): boolean {
  const major = parseAdcpMajorVersion(bundleKey);
  if (!Number.isFinite(major)) return false;
  if (major < 3) return false;
  if (major > 3) return true;
  // Major 3 — only 3.1+ has the field. Bundle key shape is normalized by
  // `resolveBundleKey`: `'3.0'` / `'3.1'` for stable; `'3.0.0-beta.1'` /
  // `'3.1.0-beta.1'` for prereleases. Match the minor.
  const minorMatch = bundleKey.match(/^\d+\.(\d+)/);
  if (!minorMatch) return false;
  return parseInt(minorMatch[1]!, 10) >= 1;
}

/**
 * Build the wire-level version envelope to merge into outgoing request args.
 *
 * Per AdCP 3.1 (spec PR `adcontextprotocol/adcp#3493`), 3.1+ requests carry
 * BOTH the integer `adcp_major_version` (deprecated through 3.x, removed in
 * 4.0) AND the release-precision string `adcp_version`. 3.0 schemas don't
 * define the string field, so a 3.0-pinned client emits the integer only —
 * matches the 3.0 spec exactly.
 *
 * Wire string is release-precision (MAJOR.MINOR with optional prerelease tag),
 * per `core/version-envelope.json`'s pattern `^\d+\.\d+(-[a-zA-Z0-9.-]+)?$`.
 * Full-semver bundle keys (`'3.1.0-beta.1'`) are collapsed via
 * `toReleasePrecisionWire` to `'3.1-beta.1'` before emit — meta-field shapes
 * are explicitly NOT valid wire values per the envelope schema's own
 * normalization rule.
 *
 * Rejects retired AdCP 2 dispatch requests.
 */
function buildVersionEnvelope(
  adcpVersion: string | undefined,
  serverVersion: 'v2' | 'v3' | undefined
): Record<string, unknown> {
  if (serverVersion === 'v2') throw new VersionUnsupportedError('request', 'version', 'v2');
  const wireMajor = resolveWireMajor(adcpVersion);
  const bundleKey = resolveBundleKey(adcpVersion ?? LATEST_STABLE_ADCP_VERSION);
  if (!bundleSupportsAdcpVersionField(bundleKey)) {
    return { adcp_major_version: wireMajor };
  }
  const wireValue = toReleasePrecisionWire(bundleKey);
  // Defensive postcondition — should never throw in well-formed code, but
  // if a future refactor breaks the normalization the error message tells
  // the developer to call `toReleasePrecisionWire` instead of silently
  // emitting a non-spec wire string.
  validateAdcpVersionWire(wireValue);
  // AdCP 4.0 removes `adcp_major_version`, and its request schemas are closed.
  if (isAdcp4OrLater(wireValue)) return { adcp_version: wireValue };
  return { adcp_major_version: wireMajor, adcp_version: wireValue };
}

function buildVersionEnvelopeForMode(
  mode: VersionEnvelopeMode,
  adcpVersion: string | undefined,
  serverVersion: 'v2' | 'v3' | undefined
): Record<string, unknown> {
  if (serverVersion === 'v2') throw new VersionUnsupportedError('request', 'version', 'v2');
  if (mode === 'none') return {};
  if (mode === 'major-only') return { adcp_major_version: resolveWireMajor(adcpVersion) };
  return buildVersionEnvelope(adcpVersion, serverVersion);
}

/**
 * Bridge a request to the AdCP release it declares on the wire (see
 * `adapters/version/listing-renames-4-0.ts`). The release is the request's
 * `adcp_version`, else the wire pin. Two separate decisions follow from it:
 *
 * - Listing names: the 4.0 names from the first release that defines them
 *   (`LISTED_VOCABULARY_SINCE`), the 3.x names before it, 4.0.0-beta.1
 *   included. A caller may write either.
 * - Wire shapes: every AdCP 4 request gets array asset slots and no
 *   `adcp_major_version` (4.0 removes the field and closes its request
 *   schemas).
 *
 * A `'none'` envelope sends the caller's own version fields untouched.
 */
function bridgeToWireRelease(
  args: Record<string, unknown>,
  mode: VersionEnvelopeMode,
  fallbackRelease: string | undefined
): Record<string, unknown> {
  const release =
    typeof args.adcp_version === 'string' ? args.adcp_version : (fallbackRelease ?? LATEST_STABLE_ADCP_VERSION);
  let bridged = renameListingVocabulary(args, listingVocabularyForRelease(release));
  if (isAdcp4OrLater(release)) {
    bridged = toArrayAssetSlots(bridged);
    if (mode !== 'none' && Object.prototype.hasOwnProperty.call(bridged, 'adcp_major_version')) {
      bridged = { ...bridged };
      delete bridged.adcp_major_version;
    }
  }
  return bridged;
}

/**
 * Merge the wire-level version envelope into a caller-supplied args object.
 * Caller args win: an explicit `adcp_major_version` / `adcp_version` in
 * `args` (e.g. a conformance harness probing `VERSION_UNSUPPORTED`) passes
 * through unchanged. The envelope only fills fields the caller didn't set.
 *
 * Single chokepoint for all four wire-injection sites so a future refactor
 * can't silently flip the spread order on one branch and leave the others
 * intact. Stale dual-field drift is caught at the server boundary by
 * `createAdcpServer`'s field-disagreement check (spec PR
 * `adcontextprotocol/adcp#3493`).
 *
 * @internal
 */
export function applyVersionEnvelope(
  args: Record<string, unknown>,
  envelope: Record<string, unknown>
): Record<string, unknown> {
  return { ...envelope, ...args };
}

/**
 * Transport-level safeguards applied to a call.
 *
 * Wired into the SDK's internal fetch chain via AsyncLocalStorage, so the
 * cap takes effect even when the underlying transport's connection cache
 * reuses a fetch that was created on an earlier call with different limits.
 */
export interface TransportOptions {
  /** Caller-owned principal partition for MCP sessions. Never sent in headers or bodies.
   * A nonempty partition opts into process-wide reuse for that partition outside a scope.
   * Per-call transport replaces the constructor transport; repeat the partition when overriding it.
   */
  connectionPartition?: string;
  /** Explicitly reuse unpartitioned MCP sessions across calls outside a connection scope.
   * Only use when all callers with the same endpoint and credentials represent one principal.
   * Without this opt-in or a partition, unscoped calls close their session after the operation.
   */
  connectionReuse?: 'process';
  /**
   * Maximum response body size (in octets) the SDK will read before aborting
   * with `ResponseTooLargeError`.
   *
   * **Defaults to 4 MiB** (`DEFAULT_MAX_RESPONSE_BYTES`). Agent responses are
   * untrusted input, so the cap is on by default on every MCP and A2A call
   * path — tool calls, endpoint discovery, `tools/list`, and A2A agent-card
   * lookup (`/.well-known/agent.json`). Counted across response chunks as
   * they arrive; pre-cancels when `Content-Length` already exceeds the cap.
   *
   * Raise it for an agent that legitimately publishes a large catalog; lower
   * it when crawling **untrusted** agents (registries, federated discovery
   * layers, monitoring tools). Set it to exactly `0` to opt out of
   * enforcement entirely — an explicit opt-out, never the default. `Infinity`
   * and negative values are *not* opt-outs: they fall back to the 4 MiB
   * default, because they almost always arrive from a misparsed env var or a
   * budget subtraction rather than an intention. Use `0`.
   *
   * Per-call `transport` **replaces** the client constructor's `transport`
   * object rather than merging field by field
   * (`TaskOptions.transport` ?? `SingleAgentClientConfig.transport`), so a
   * per-call object that omits `maxResponseBytes` gets the default back, not
   * the constructor's value. Repeat the field when you override the object.
   *
   * Cached MCP connections are keyed on the cap, so varying it per call opens
   * a separate connection (and MCP session) per distinct value against the
   * same agent. That is deliberate — a connection established under one
   * policy must not serve a call that configured another — but it means
   * raising the cap for one tool is not free. Prefer a single client-level
   * value where you can, or pin the session explicitly with
   * `withMCPConnectionScope` when continuity matters.
   *
   * @remarks
   * **SSE is covered too.** `text/event-stream` responses used to be exempt,
   * which let any peer opt itself out of the cap by changing one response
   * header. They now carry two bounds: no single event frame may exceed
   * `maxResponseBytes` (the memory bound — an SSE consumer buffers one frame
   * at a time), and the cumulative event-stream octets read during one call
   * may not exceed `maxResponseBytes * 2`
   * (`SSE_CUMULATIVE_BUDGET_MULTIPLIER`, the liveness bound that stops an
   * endless drip of individually legal frames). Both failures raise the same
   * `ResponseTooLargeError`; nothing is silently truncated.
   *
   * A long-lived `GET` event-stream — MCP's standalone notification listener,
   * the legacy SSE transport — outlives the call that opened it, so it meters
   * its cumulative allowance per *connection* instead of per call. That makes
   * the cumulative number a memory bound there, not a liveness bound: a peer
   * that keeps tripping it gets a reconnect cycle at a bounded cost per
   * cycle. Cached connections are keyed on the cap in effect, so a listener
   * is only ever reused by calls that configured the same policy as the call
   * that opened it.
   *
   * @remarks
   * **Compression and streaming failures.** The byte counter runs downstream
   * of the runtime's content-decoder, so it measures decompressed octets: a
   * small gzip blob that inflates to gigabytes still trips the cap after
   * `maxResponseBytes` of output. The `Content-Length` pre-check, by
   * contrast, sees the compressed length and is therefore only a fast path,
   * not the guarantee.
   *
   * On a streaming transport the cap errors the response body. Some
   * transports classify that as a stream disconnect and retry rather than
   * propagating it, so the call would otherwise run out its deadline: the SDK
   * records the violation and, if the call then fails, raises
   * `ResponseTooLargeError` with the transport's own error as `cause` instead
   * of the timeout. A buyer never gets a timeout for what is really an
   * over-cap response.
   *
   * @remarks
   * Future hardening knobs (DNS-rebind defense, scheme allow-list, request
   * timeout overrides) will land here as additional fields. When `trustedFetchFn`
   * is supplied, the SDK composes it inside its signing, capture, size-limit,
   * timeout, and diagnostics wrappers so callers do not have to reproduce
   * that non-obvious ordering themselves.
   */
  maxResponseBytes?: number;
  /**
   * Scoped fetch implementation for all outbound HTTP performed on behalf of
   * this client or call, including endpoint/card discovery, tool listing,
   * OAuth discovery and token refresh, and MCP/A2A tool requests.
   *
   * The function is runtime-only configuration and is never serialized into
   * agent records, storyboard artifacts, or compliance output. When unset,
   * the SDK uses the global `fetch` implementation.
   *
   * Supplying this function makes it the trusted network boundary: the SDK
   * still validates URL schemes, redirect behavior, timeouts, body limits, and
   * literal IP addresses, but delegates hostname DNS resolution and resolved
   * address policy to the implementation. It must prevent DNS rebinding and
   * unsafe private-address access itself (for example with an egress proxy or
   * its own DNS pinning).
   */
  trustedFetchFn?: typeof fetch;
  /**
   * @deprecated Rename to `trustedFetchFn`. Supplying this legacy alias is
   * treated as an explicit assertion that the implementation pins DNS.
   */
  fetchFn?: typeof fetch;
  /**
   * Permit this client to connect to private DNS answers. Localhost and an
   * initial private IP literal are allowed automatically only on their exact
   * origin; use this for private-DNS enterprise agents.
   */
  allowPrivateIp?: boolean;
  /**
   * Timeout in milliseconds for bounded one-shot transport requests such as
   * A2A agent-card discovery and MCP read-path probes. Defaults to 60 seconds
   * for A2A discovery so an unresponsive card endpoint cannot hang forever.
   * Set to `0` to disable the SDK-imposed discovery timeout.
   */
  requestTimeoutMs?: number;
  /**
   * Controls the official A2A SDK's v0.3 compatibility layer. A2A only;
   * ignored for MCP. Defaults to `{ enabled: true }` to preserve existing
   * interoperability. Set `enabled: false` for a native A2A 1.0-only path.
   */
  legacyCompat?: import('./a2a').A2ALegacyCompatOptions;
}

let warnedLegacyTransportFetch = false;

/** @internal Normalize the pre-GA fetch hook rename without silently dropping JS callers. */
export function normalizeTransportOptions(transport?: TransportOptions): TransportOptions | undefined {
  assertMCPConnectionPolicy(transport);
  if (!transport?.fetchFn) return transport;
  if (transport.trustedFetchFn && transport.trustedFetchFn !== transport.fetchFn) {
    throw new TypeError('TransportOptions cannot set different fetchFn and trustedFetchFn implementations');
  }
  if (!warnedLegacyTransportFetch) {
    warnedLegacyTransportFetch = true;
    console.warn(
      '[adcp] TransportOptions.fetchFn is deprecated; rename it to trustedFetchFn. ' +
        'Custom fetch implementations must provide connect-time DNS pinning.'
    );
  }
  return { ...transport, trustedFetchFn: transport.trustedFetchFn ?? transport.fetchFn };
}

/**
 * Options for {@link ProtocolClient.callTool}. All fields are optional.
 *
 * `webhookUrl` / `webhookSecret` / `webhookToken` are for ASYNC TASK STATUS
 * notifications (push_notification_config). For reporting webhooks
 * (reporting_webhook), include them directly in `args` — they stay in skill
 * parameters and are sent verbatim to the agent.
 */
export interface CallToolOptions {
  /** Debug log array. Mutated in place by the protocol layer. */
  debugLogs?: DebugLogEntry[];
  /** URL for async task status notifications. */
  webhookUrl?: string;
  /** HMAC-SHA256 secret for push_notification_config authentication. */
  webhookSecret?: string;
  /** Bearer token for push_notification_config validation. */
  webhookToken?: string;
  /**
   * Buyer operation identifier echoed by task-status webhooks. TaskExecutor
   * supplies its stable task ID; direct protocol callers receive a generated
   * identifier when they omit this value.
   */
  operationId?: string;
  /** Pinned protocol generation when the agent advertises both v2 and v3. */
  serverVersion?: 'v2' | 'v3';
  /** A2A session continuity (contextId carries conversation, taskId resumes a task). */
  session?: { contextId?: string; taskId?: string };
  /**
   * AdCP version pin from the calling client/server instance. Sets the
   * wire-level `adcp_major_version` field per-call instead of from the
   * SDK-pinned `ADCP_MAJOR_VERSION` constant. Default falls back to the
   * constant so call sites that don't plumb a per-instance version keep
   * their existing behavior. An explicit `adcp_major_version` /
   * `adcp_version` in `args` overrides this — conformance harnesses use
   * that path to probe seller version negotiation.
   */
  adcpVersion?: string;
  /**
   * Optional wire-only version override. Schema selection and client
   * construction can remain pinned to `adcpVersion`; the request envelope is
   * emitted for this release-precision line.
   */
  wireAdcpVersion?: string;
  /**
   * Controls whether the SDK injects AdCP version envelope fields into the
   * outgoing request. Defaults to `auto`. 3.0 pins emit only the legacy
   * `adcp_major_version`; 3.1+ pins emit both the legacy major and exact
   * `adcp_version` marker. `major-only` forces the legacy integer marker
   * without the 3.1 string marker for strict pre-3.1 peers discovered at
   * runtime.
   */
  versionEnvelope?: VersionEnvelopeMode;
  /**
   * Transport-level safeguards (size caps, etc.). Per-call override of any
   * matching field on the client constructor's `transport` option.
   */
  transport?: TransportOptions;
  /** Caller-owned cancellation signal for the in-flight protocol call. */
  signal?: AbortSignal;
  /** Transport-level diagnostics callback for outbound HTTP requests. */
  onTransportActivity?: TransportActivityHandlerFn;
  /**
   * Correlation metadata attached to transport diagnostics events emitted
   * while this protocol call is active.
   */
  transportActivityContext?: {
    operationId?: string;
    taskId?: string;
    contextId?: string;
    idempotencyKey?: string;
  };
}

// AdCP 3.2.0-beta.0's published request schemas accidentally dropped the
// deprecated integer from these otherwise release-versioned requests
// (adcontextprotocol/adcp#6649). Beta.1 restored it, so this exception must
// remain pinned to beta.0. Omit only the SDK-injected field; an explicit
// caller value must still reach the seller for conformance probes.
const COMPACT_SCHEMAS_WITHOUT_MAJOR = new Set(['buy_products', 'accept_proposal', 'control_media_buy']);

function applyPublishedSchemaCompatibility(
  toolName: string | undefined,
  argsWithVersion: Record<string, unknown>,
  callerArgs: Record<string, unknown>
): Record<string, unknown> {
  if (
    toolName &&
    COMPACT_SCHEMAS_WITHOUT_MAJOR.has(toolName) &&
    !Object.prototype.hasOwnProperty.call(callerArgs, 'adcp_major_version') &&
    argsWithVersion.adcp_version === '3.2-beta.0'
  ) {
    delete argsWithVersion.adcp_major_version;
  }
  return argsWithVersion;
}

export interface PreparedProtocolToolCall {
  /** Exact AdCP tool arguments that the target service will receive. */
  args: Record<string, unknown>;
  /** Native A2A TaskPushNotificationConfig retained independently of AdCP registration. */
  pushNotificationConfig?: PushNotificationConfig;
  /** Stable operation ID generated for an AdCP 3.1+ application webhook registration. */
  operationId?: string;
}

/**
 * Materialize protocol-owned request fields before a tool call is authorized.
 *
 * Governance binds the complete downstream AdCP argument object, including
 * version fields and `push_notification_config`. Keeping this preparation
 * step shared with {@link ProtocolClient.callTool} prevents the
 * authorized payload from drifting from the payload that reaches the service.
 */
export function prepareProtocolToolCall(
  agent: AgentConfig,
  args: Record<string, unknown>,
  options: Pick<
    CallToolOptions,
    | 'webhookUrl'
    | 'webhookSecret'
    | 'webhookToken'
    | 'operationId'
    | 'serverVersion'
    | 'adcpVersion'
    | 'wireAdcpVersion'
    | 'versionEnvelope'
  > & { toolName?: string } = {}
): PreparedProtocolToolCall {
  const envelopeMode = options.versionEnvelope ?? 'auto';
  const envelope = buildVersionEnvelopeForMode(
    envelopeMode,
    options.wireAdcpVersion ?? options.adcpVersion,
    options.serverVersion
  );
  const enveloped = applyVersionEnvelope(args, envelope);
  applyPublishedSchemaCompatibility(options.toolName, enveloped, args);
  const argsWithVersion = bridgeToWireRelease(enveloped, envelopeMode, options.wireAdcpVersion ?? options.adcpVersion);
  const effectiveBundle =
    typeof argsWithVersion.adcp_version === 'string' ? resolveBundleKey(argsWithVersion.adcp_version) : undefined;
  const usesApplicationRegistration = isAdcpVersionAtLeast(effectiveBundle, '3.1.0');

  let pushNotificationConfig: PushNotificationConfig | undefined;
  let applicationPushNotificationConfig: PushNotificationConfig | undefined;
  let operationId: string | undefined;
  if (options.webhookUrl) {
    if (options.webhookSecret) {
      pushNotificationConfig = {
        url: options.webhookUrl,
        ...(options.webhookToken && { token: options.webhookToken }),
        authentication: {
          schemes: ['HMAC-SHA256' as const],
          credentials: options.webhookSecret,
        },
      };
    } else {
      pushNotificationConfig = {
        url: options.webhookUrl,
        ...(options.webhookToken && { token: options.webhookToken }),
      };
    }
    if (usesApplicationRegistration && pushNotificationConfig) {
      operationId = options.operationId ?? randomUUID();
      applicationPushNotificationConfig = {
        ...pushNotificationConfig,
        url: options.webhookUrl,
        operation_id: operationId,
      };
    } else if (agent.protocol === 'mcp' && !agent._inProcessMcpClient) {
      // Preserve the pre-3.1 MCP wire shape for explicitly negotiated
      // older bundles. A2A used only its native configuration on those lines.
      applicationPushNotificationConfig = pushNotificationConfig;
    }
  }

  return {
    // AdCP 3.1+ task-webhook registration is application-layer data on every
    // transport. A2A's native TaskPushNotificationConfig is a distinct
    // transport feature and must not replace this argument.
    args: applicationPushNotificationConfig
      ? { ...argsWithVersion, push_notification_config: applicationPushNotificationConfig }
      : argsWithVersion,
    ...(agent.protocol === 'a2a' && pushNotificationConfig ? { pushNotificationConfig } : {}),
    ...(operationId ? { operationId } : {}),
  };
}

/**
 * Universal protocol client - automatically routes to the correct protocol implementation
 */
export class ProtocolClient {
  /**
   * Call a tool on an agent using the appropriate protocol.
   *
   * @param agent - Agent configuration
   * @param toolName - Name of the tool/skill to call
   * @param args - Tool arguments (includes reporting_webhook if needed - NOT removed)
   * @param options - Optional call-level configuration. See {@link CallToolOptions}.
   */
  static async callTool(
    agent: AgentConfig,
    toolName: string,
    args: Record<string, unknown>,
    options: CallToolOptions = {}
  ): Promise<unknown> {
    return withMCPConnectionPolicy(normalizeTransportOptions(options.transport), () =>
      ProtocolClient.callToolWithConnectionPolicy(agent, toolName, args, options)
    );
  }

  private static async callToolWithConnectionPolicy(
    agent: AgentConfig,
    toolName: string,
    args: Record<string, unknown>,
    options: CallToolOptions = {}
  ): Promise<unknown> {
    const {
      debugLogs = [],
      webhookUrl,
      webhookSecret,
      webhookToken,
      operationId,
      serverVersion,
      session,
      adcpVersion,
      wireAdcpVersion,
      versionEnvelope: versionEnvelopeMode = 'auto',
      transport: requestedTransport,
      signal,
      onTransportActivity,
      transportActivityContext,
    } = options;
    const transport = normalizeTransportOptions(requestedTransport);
    const preparedCall =
      preparedProtocolToolCallFor(agent, toolName, args) ??
      prepareProtocolToolCall(agent, args, {
        toolName,
        webhookUrl,
        webhookSecret,
        webhookToken,
        operationId,
        serverVersion,
        adcpVersion,
        wireAdcpVersion,
        versionEnvelope: versionEnvelopeMode,
      });
    // Enter the response-size-limit ALS slot once for this call. The slot is
    // read by `wrapFetchWithSizeLimit` in both protocol transports, so the
    // cap applies regardless of which path (MCP / A2A / OAuth refresh) the
    // call ends up taking. No-op when the cap is unset or non-positive.
    return withResponseSizeLimit(transport?.maxResponseBytes, () =>
      withTransportDiagnostics(
        {
          agentId: agent.id,
          protocol: agent.protocol,
          tool: toolName,
          taskType: toolName,
          // Same pin as the signing context below.
          adcpVersion: wireAdcpVersion ?? adcpVersion ?? LATEST_STABLE_ADCP_VERSION,
          ...transportActivityContext,
          onTransportActivity,
        },
        () =>
          withSpan(
            `adcp.${agent.protocol}.call_tool`,
            {
              'adcp.agent_id': agent.id,
              'adcp.protocol': agent.protocol,
              'adcp.tool': toolName,
              'http.url': agent.agent_uri,
            },
            async () => {
              // In-process MCP path: pre-connected client, no HTTP transport.
              // Idempotency injection, schema validation, and governance middleware all
              // still apply (they run in SingleAgentClient above this call). We skip
              // URL validation, OAuth refresh, and signing — none apply in-process.
              if (agent.protocol === 'mcp' && agent._inProcessMcpClient) {
                return callMCPToolWithClient(agent._inProcessMcpClient, toolName, preparedCall.args, debugLogs, {
                  ...(signal && { signal }),
                  ...(transport?.requestTimeoutMs !== undefined && { requestTimeoutMs: transport.requestTimeoutMs }),
                });
              }

              validateAgentUrl(agent.agent_uri);

              // OAuth 2.0 client credentials (RFC 6749 §4.4): re-exchange the
              // secret for a fresh access token whenever the cached one is within
              // its expiration skew. Runs before every call so mid-session expiry
              // can't leave the caller with a stale bearer. No-op if the agent
              // doesn't declare client credentials. Cheap on warm cache (single
              // `Date.now()` compare); a single POST to the token endpoint on miss.
              //
              // `allowPrivateIp` inherits the trust the caller already placed in
              // `agent.agent_uri` — if they're making a call to a private-IP agent,
              // they've authorized this process to talk to private-IP hosts, so
              // the token endpoint on the same network is reachable too. Public
              // agent URLs with private-IP token endpoints still require an
              // explicit opt-in via the library API.
              if (agent.oauth_client_credentials) {
                const ccStorage = getAgentStorage(agent);
                const allowPrivateIp = transport?.allowPrivateIp ?? isLikelyPrivateUrl(agent.agent_uri);
                await ensureClientCredentialsTokens(agent, {
                  storage: ccStorage,
                  allowPrivateIp,
                  fetch: transport?.trustedFetchFn,
                  signal,
                });
              }

              const authToken = getAuthToken(agent);

              // RFC 9421 signing context. Built once per call and passed through
              // to each protocol-layer entry (`callMCPToolWithTasks`, `callA2ATool`,
              // `callMCPToolWithOAuth`) — those entries seed `signingContextStorage`
              // (AsyncLocalStorage) so the internal transport helpers read it
              // without an explicit parameter. Keep the explicit arg here: it's the
              // ALS seed, not incidental plumbing. `get_adcp_capabilities` is
              // exempt from signing (it's the discovery call itself) and also
              // triggers cache priming for any other op on agents with
              // `request_signing` configured.
              const signingContext = buildAgentSigningContext(agent, {
                adcpVersion: wireAdcpVersion ?? adcpVersion ?? LATEST_STABLE_ADCP_VERSION,
              });
              if (signingContext && toolName !== CAPABILITY_OP) {
                await ensureCapabilityLoaded(agent, signingContext, primeArgs =>
                  ProtocolClient.callTool(agent, CAPABILITY_OP, primeArgs, {
                    debugLogs,
                    serverVersion,
                    adcpVersion,
                    wireAdcpVersion,
                    ...(versionEnvelopeMode !== 'auto' && { versionEnvelope: versionEnvelopeMode }),
                    transport,
                    signal,
                    ...(transport?.requestTimeoutMs !== undefined && {
                      requestTimeoutMs: transport.requestTimeoutMs,
                    }),
                    onTransportActivity,
                    transportActivityContext,
                  })
                );
              }

              if (agent.protocol === 'mcp') {
                // If the agent config carries authorization-code OAuth tokens,
                // route through the OAuth provider path so the MCP SDK can refresh
                // on 401 instead of hard-failing. Excludes client-credentials
                // agents: they have a cached access token but no refresh_token,
                // and their refresh path is a secret re-exchange (handled above),
                // not the SDK's refresh_token grant.
                if (agent.oauth_tokens && !agent.oauth_client_credentials) {
                  const authProvider = getNonInteractiveOAuthProvider(agent, {
                    agentHint: agent.id,
                    storage: getAgentStorage(agent),
                    allowHttp: isLikelyPrivateUrl(agent.agent_uri),
                  });
                  try {
                    return await callMCPToolWithOAuth({
                      agentUrl: agent.agent_uri,
                      toolName,
                      args: preparedCall.args,
                      authProvider,
                      debugLogs,
                      customHeaders: agent.headers,
                      signingContext,
                      signal,
                      requestTimeoutMs: transport?.requestTimeoutMs,
                      fetchFn: transport?.trustedFetchFn,
                      allowPrivateIp: transport?.allowPrivateIp,
                    });
                  } catch (err) {
                    // Refresh failed or server rejected the refreshed token — walk the
                    // discovery chain so the caller can distinguish "re-auth needed"
                    // from other failure modes.
                    await rethrowAsNeedsAuthorization(
                      err,
                      agent.agent_uri,
                      transport?.trustedFetchFn,
                      signal,
                      transport?.allowPrivateIp,
                      'oauth'
                    );
                    throw err;
                  }
                }

                // Use callMCPToolWithTasks which auto-detects server tasks capability
                // and falls back to standard callTool when tasks are not supported
                try {
                  return await callMCPToolWithTasks(
                    agent.agent_uri,
                    toolName,
                    preparedCall.args,
                    authToken,
                    debugLogs,
                    agent.headers,
                    {
                      ...(signingContext && { signingContext }),
                      ...(signal && { signal }),
                      ...(transport?.requestTimeoutMs !== undefined && {
                        requestTimeoutMs: transport.requestTimeoutMs,
                      }),
                      ...(transport?.trustedFetchFn && { fetchFn: transport.trustedFetchFn }),
                      ...(transport?.allowPrivateIp !== undefined && { allowPrivateIp: transport.allowPrivateIp }),
                    }
                  );
                } catch (err) {
                  // Client-credentials agents: on 401, the AS may have rotated
                  // something out-of-band. Force a fresh exchange and retry once
                  // before surfacing the error. Bounded (single retry) so we don't
                  // loop if the credentials are genuinely wrong.
                  // A bare 401 is ambiguous when a bearer is present. Keep
                  // the existing single refresh; explicit Signature failures
                  // cannot be repaired by exchanging an OAuth token.
                  if (
                    agent.oauth_client_credentials &&
                    is401Error(err) &&
                    getSignedRequestRejection(err)?.challenge?.scheme !== 'signature'
                  ) {
                    const ccStorage = getAgentStorage(agent);
                    const allowPrivateIp = transport?.allowPrivateIp ?? isLikelyPrivateUrl(agent.agent_uri);
                    await ensureClientCredentialsTokens(agent, {
                      storage: ccStorage,
                      force: true,
                      allowPrivateIp,
                      fetch: transport?.trustedFetchFn,
                      signal,
                    });
                    const retryAuthToken = agent.oauth_tokens?.access_token ?? authToken;
                    try {
                      return await callMCPToolWithTasks(
                        agent.agent_uri,
                        toolName,
                        preparedCall.args,
                        retryAuthToken,
                        debugLogs,
                        agent.headers,
                        {
                          ...(signingContext && { signingContext }),
                          ...(signal && { signal }),
                          ...(transport?.requestTimeoutMs !== undefined && {
                            requestTimeoutMs: transport.requestTimeoutMs,
                          }),
                          ...(transport?.trustedFetchFn && { fetchFn: transport.trustedFetchFn }),
                          ...(transport?.allowPrivateIp !== undefined && {
                            allowPrivateIp: transport.allowPrivateIp,
                          }),
                        }
                      );
                    } catch (retryErr) {
                      // Reconnecting can fail on an unsigned initialize before
                      // the signed tool retry. Keep the original seller reason
                      // when that authentication failure has no signed evidence.
                      const rejection =
                        getSignedRequestRejection(retryErr) ??
                        (is401Error(retryErr) ? getSignedRequestRejection(err) : undefined);
                      if (rejection) throw rejection;
                      await rethrowAsNeedsAuthorization(
                        retryErr,
                        agent.agent_uri,
                        transport?.trustedFetchFn,
                        signal,
                        transport?.allowPrivateIp,
                        'static'
                      );
                      throw retryErr;
                    }
                  }
                  await rethrowAsNeedsAuthorization(
                    err,
                    agent.agent_uri,
                    transport?.trustedFetchFn,
                    signal,
                    transport?.allowPrivateIp,
                    hasStaticAgentCredentials(agent, authToken) ? 'static' : 'discover'
                  );
                  throw err;
                }
              } else if (agent.protocol === 'a2a') {
                try {
                  return await callA2ATool(
                    agent.agent_uri,
                    toolName,
                    preparedCall.args,
                    authToken,
                    debugLogs,
                    preparedCall.pushNotificationConfig,
                    agent.headers,
                    signingContext,
                    session,
                    signal,
                    transport?.requestTimeoutMs,
                    transport?.trustedFetchFn,
                    transport?.allowPrivateIp,
                    transport?.legacyCompat
                  );
                } catch (err) {
                  // Same single-retry-on-401 for client-credentials agents as the
                  // MCP path above. Kept symmetric so A2A CC agents aren't a
                  // second-class experience — including the NeedsAuthorizationError
                  // rewrap on a retry that still 401s.
                  // A bare 401 is ambiguous when a bearer is present. Keep
                  // the existing single refresh; explicit Signature failures
                  // cannot be repaired by exchanging an OAuth token.
                  if (
                    agent.oauth_client_credentials &&
                    is401Error(err) &&
                    getSignedRequestRejection(err)?.challenge?.scheme !== 'signature'
                  ) {
                    const ccStorage = getAgentStorage(agent);
                    const allowPrivateIp = transport?.allowPrivateIp ?? isLikelyPrivateUrl(agent.agent_uri);
                    await ensureClientCredentialsTokens(agent, {
                      storage: ccStorage,
                      force: true,
                      allowPrivateIp,
                      fetch: transport?.trustedFetchFn,
                      signal,
                    });
                    const retryAuthToken = agent.oauth_tokens?.access_token ?? authToken;
                    try {
                      return await callA2ATool(
                        agent.agent_uri,
                        toolName,
                        preparedCall.args,
                        retryAuthToken,
                        debugLogs,
                        preparedCall.pushNotificationConfig,
                        agent.headers,
                        signingContext,
                        session,
                        signal,
                        transport?.requestTimeoutMs,
                        transport?.trustedFetchFn,
                        transport?.allowPrivateIp,
                        transport?.legacyCompat
                      );
                    } catch (retryErr) {
                      const rejection =
                        getSignedRequestRejection(retryErr) ??
                        (is401Error(retryErr) ? getSignedRequestRejection(err) : undefined);
                      if (rejection) throw rejection;
                      await rethrowAsNeedsAuthorization(
                        retryErr,
                        agent.agent_uri,
                        transport?.trustedFetchFn,
                        signal,
                        transport?.allowPrivateIp,
                        'legacy-a2a'
                      );
                      throw retryErr;
                    }
                  }
                  await rethrowAsNeedsAuthorization(
                    err,
                    agent.agent_uri,
                    transport?.trustedFetchFn,
                    signal,
                    transport?.allowPrivateIp,
                    'legacy-a2a'
                  );
                  throw err;
                }
              } else {
                throw new Error(`Unsupported protocol: ${agent.protocol}`);
              }
            }
          )
      )
    );
  }
}

/**
 * If `err` looks like a 401 from the MCP transport, probe the agent for a
 * Bearer challenge and throw a {@link NeedsAuthorizationError} carrying
 * walked discovery metadata. If the error isn't a 401 or we can't build a
 * requirements record, return silently so the caller re-throws the original.
 *
 * Keeping this off the hot path: we only probe on error, and the probe is
 * a single unauthenticated `tools/list` POST — no retries, no DNS rebind.
 */
async function rethrowAsNeedsAuthorization(
  err: unknown,
  agentUrl: string,
  fetchFn?: typeof fetch,
  signal?: AbortSignal,
  configuredAllowPrivateIp?: boolean,
  recoveryMode: AuthorizationRecoveryMode = 'discover'
): Promise<void> {
  const signedRejection = getSignedRequestRejection(err);
  if (signedRejection) throw signedRejection;
  if (err instanceof NeedsAuthorizationError) throw err;
  if (!is401Error(err)) return;
  if (recoveryMode === 'static') {
    throw new AuthenticationCredentialsRejectedError(agentUrl, err);
  }

  // If the caller has already connected to the agent URL, they've implicitly
  // trusted it — inherit that trust for the discovery probe so loopback /
  // private-IP development agents work the same way as public ones.
  const allowPrivateIp = configuredAllowPrivateIp ?? isLikelyPrivateUrl(agentUrl);

  // discoverAuthorizationRequirements internally catches network failures and
  // returns null rather than throwing — anything that escapes is a genuine
  // bug we want to surface rather than mask the 401 with.
  const requirements = await discoverAuthorizationRequirements(agentUrl, { allowPrivateIp, fetchFn, signal });
  if (
    requirements &&
    (recoveryMode === 'legacy-a2a' || hasValidatedMcpAuthorizationRequirements(requirements, agentUrl))
  ) {
    throw new NeedsAuthorizationError(requirements);
  }
  // No requirements walked; let the caller re-throw the original error.
}

/**
 * Simple factory functions for protocol-specific clients.
 *
 * Both factories accept a `transport` argument that flows through to the
 * size-cap surface so callers reaching the factory exports honor the same
 * `maxResponseBytes` contract as `ProtocolClient.callTool`. Without it,
 * the factories would silently bypass the cap, which the public API
 * (`TransportOptions`) implies they honor.
 */
export const createMCPClient = (
  agentUrl: string,
  authToken?: string,
  headers?: Record<string, string>,
  serverVersion?: 'v2' | 'v3',
  adcpVersion?: string,
  transport?: TransportOptions,
  versionEnvelopeMode: VersionEnvelopeMode = 'auto'
) => {
  transport = normalizeTransportOptions(transport);
  // Validate the pin at factory time so a typo surfaces here rather than at
  // first call. `buildVersionEnvelope` throws via `resolveWireMajor` on bad
  // input — call it once to surface, then close over the envelope.
  const versionEnvelope = buildVersionEnvelopeForMode(versionEnvelopeMode, adcpVersion, serverVersion);
  return {
    callTool: async (toolName: string, args: Record<string, unknown>, debugLogs?: DebugLogEntry[]) =>
      withMCPConnectionPolicy(transport, () =>
        withResponseSizeLimit(transport?.maxResponseBytes, () =>
          callMCPToolWithTasks(
            agentUrl,
            toolName,
            bridgeToWireRelease(
              applyPublishedSchemaCompatibility(toolName, applyVersionEnvelope(args, versionEnvelope), args),
              versionEnvelopeMode,
              adcpVersion
            ),
            authToken,
            debugLogs,
            headers,
            {
              ...(transport?.requestTimeoutMs !== undefined && { requestTimeoutMs: transport.requestTimeoutMs }),
              ...(transport?.trustedFetchFn && { fetchFn: transport.trustedFetchFn }),
              ...(transport?.allowPrivateIp !== undefined && { allowPrivateIp: transport.allowPrivateIp }),
            }
          )
        )
      ),
  };
};

export const createA2AClient = (
  agentUrl: string,
  authToken?: string,
  headers?: Record<string, string>,
  serverVersion?: 'v2' | 'v3',
  adcpVersion?: string,
  transport?: TransportOptions,
  versionEnvelopeMode: VersionEnvelopeMode = 'auto'
) => {
  transport = normalizeTransportOptions(transport);
  const versionEnvelope = buildVersionEnvelopeForMode(versionEnvelopeMode, adcpVersion, serverVersion);
  return {
    callTool: async (toolName: string, parameters: Record<string, unknown>, debugLogs?: DebugLogEntry[]) =>
      withMCPConnectionPolicy(transport, () =>
        withResponseSizeLimit(transport?.maxResponseBytes, () =>
          callA2ATool(
            agentUrl,
            toolName,
            bridgeToWireRelease(
              applyPublishedSchemaCompatibility(
                toolName,
                applyVersionEnvelope(parameters, versionEnvelope),
                parameters
              ),
              versionEnvelopeMode,
              adcpVersion
            ),
            authToken,
            debugLogs,
            undefined,
            headers,
            undefined,
            undefined,
            undefined,
            transport?.requestTimeoutMs,
            transport?.trustedFetchFn,
            transport?.allowPrivateIp,
            transport?.legacyCompat
          )
        )
      ),
  };
};

export type { A2ALegacyCompatOptions } from './a2a';
