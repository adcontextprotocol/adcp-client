import { mcpConnectionPartitionKey, shouldReuseMCPConnection } from './mcp-connection-policy';
/**
 * MCP 2026-07-28 client path.
 *
 * The v2 SDK removed the experimental 2025 Tasks interception API. During the
 * migration window we therefore negotiate with the v2 client first and use it
 * only when the peer selects the modern protocol era. Legacy peers fall back
 * to mcp-tasks.ts, which keeps the existing v1 Tasks behavior intact.
 */

import {
  Client,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
  type DiscoverResult,
  type OAuthClientProvider as ModernOAuthClientProvider,
  type PriorDiscovery,
  type Tool,
} from '@modelcontextprotocol/client';
import { createHmac } from 'node:crypto';
import { createMCPRequestHeaders } from '../auth';
import { is401Error, markTransientMCPNegotiationFailure } from '../errors';
import { withSpan, injectTraceHeaders } from '../observability/tracing';
import {
  currentMCPConnectionScopeKey,
  markMCPConnectionScopeInterrupted,
  isMCPConnectionScopeCacheKeyActive,
  registerMCPConnectionScopeCleanup,
  registerMCPConnectionScopePending,
} from './mcp-scope';
import { terminateSessionBestEffort } from './session-termination';
import { sharedModernJsonSchemaValidator } from './mcp-schema-validator';
import {
  applyMCPCallHeaders,
  isCorrelationHeader,
  withAmbientIdentityHeaders,
  closeWhenIdle,
  linkedCallSignal,
  joinPendingConnection,
  RETRY_CONNECT,
  requestTimeoutFor,
  runCallPhase,
  type MCPCallContext,
  runWithMCPCallContext,
  splitConnectionHeaders,
  trackConnectionUse,
} from './mcp-call-context';
import { buildAgentSigningFetch, signingContextStorage, type AgentSigningContext } from '../signing/client';
import type { DebugLogEntry } from '../types/adcp';
import {
  isAbortOrTimeoutError,
  resolveClientRequestTimeoutMs,
  resolveRequestTimeoutMs,
  withAbortSignal,
} from './abort';
import { wrapFetchWithCapture } from './rawResponseCapture';
import { wrapFetchWithSignedRequestRejection } from './signedRequestRejection';
import { responseSizeCapCacheKey, wrapFetchWithSizeLimit } from './responseSizeLimit';
import { wrapFetchWithTransportDiagnostics } from './transportDiagnostics';
import { createAgentTransportFetch } from '../net/agent-transport-fetch';

type CallToolResponse = {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  [key: string]: unknown;
};

export type ModernMCPAttempt = { handled: false } | { handled: true; response: CallToolResponse };
export type ModernMCPListAttempt = { handled: false } | { handled: true; tools: Tool[] };

export interface ModernMCPConnectionOptions {
  signingContext?: AgentSigningContext;
  authProvider?: object;
  signal?: AbortSignal;
  requestTimeoutMs?: number;
  fetchFn?: typeof fetch;
  allowPrivateIp?: boolean;
  /** SDK-selected AdCP release-precision version for tools/list discovery. */
  adcpVersion?: string;
  /** Use the v2 SDK's negotiated legacy client instead of handing off to v1. */
  handleLegacy?: boolean;
}

interface ModernConnectionOptions {
  agentUrl: string;
  authToken?: string;
  customHeaders?: Record<string, string>;
  debugLogs: DebugLogEntry[];
  signingContext?: AgentSigningContext;
  authProvider?: object;
  signal?: AbortSignal;
  requestTimeoutMs?: number;
  fetchFn?: typeof fetch;
  allowPrivateIp?: boolean;
  handleLegacy?: boolean;
}

const modernConnections = new Map<string, Client>();
const legacyConnectionExpiresAt = new Map<string, number>();
const pendingModernConnections = new Map<string, Promise<Client>>();
const modernTransports = new WeakMap<Client, StreamableHTTPClientTransport>();
const knownLegacyConnections = new Map<string, number>();
const modernDiscoveries = new Map<string, { discover: DiscoverResult; expiresAt: number }>();
const clientsUsingCachedDiscovery = new WeakSet<Client>();
const MAX_CACHED_CONNECTIONS = 20;
const LEGACY_CLASSIFICATION_TTL_MS = 5 * 60 * 1000;
const MODERN_DISCOVERY_TTL_MS = 5 * 60 * 1000;
const modernOAuthProviderIds = new WeakMap<object, string>();
const modernFetchFnIds = new WeakMap<typeof fetch, string>();
let nextModernOAuthProviderId = 0;
let nextModernFetchFnId = 0;
let connectionGeneration = 0;

async function closeModernClient(client: Client, terminateSession = true): Promise<void> {
  const transport = modernTransports.get(client);
  modernTransports.delete(client);
  if (terminateSession && transport?.sessionId) {
    await terminateSessionBestEffort(transport);
  }
  await client.close();
}

function cacheDisambiguator(value: string): string {
  return createHmac('sha256', '').update(value).digest('hex');
}

function buildAuthHeaders(
  authToken: string | undefined,
  customHeaders: Record<string, string> | undefined,
  authProvider?: object
): Record<string, string> {
  const filteredHeaders =
    authProvider || authToken
      ? Object.fromEntries(
          Object.entries(customHeaders ?? {}).filter(keyValue => {
            const key = keyValue[0].toLowerCase();
            return key !== 'authorization' && key !== 'x-adcp-auth';
          })
        )
      : customHeaders;
  return withAmbientIdentityHeaders(createMCPRequestHeaders(filteredHeaders, authProvider ? undefined : authToken));
}

function oauthProviderCacheKey(provider: object | undefined): string | undefined {
  if (!provider) return undefined;
  let key = modernOAuthProviderIds.get(provider);
  if (!key) {
    key = `oauth-provider:${++nextModernOAuthProviderId}`;
    modernOAuthProviderIds.set(provider, key);
  }
  return key;
}

function fetchFnCacheKey(fetchFn: typeof fetch | undefined): string | undefined {
  if (!fetchFn) return undefined;
  let key = modernFetchFnIds.get(fetchFn);
  if (!key) {
    key = `fetch:${++nextModernFetchFnId}`;
    modernFetchFnIds.set(fetchFn, key);
  }
  return key;
}

/**
 * Connection identity: endpoint, credential/tenant headers, signing identity
 * and transport policy. Correlation headers, the caller's AbortSignal and the
 * per-call timeout are deliberately absent — they bound one call, not the
 * session, and travel in the per-call context instead.
 */
function connectionCacheKey(
  agentUrl: string,
  headers: Record<string, string>,
  signingCacheKey?: string,
  authProvider?: object,
  fetchFn?: typeof fetch,
  handleLegacy?: boolean,
  allowPrivateIp?: boolean
): string {
  const normalizedHeaders = Object.entries(splitConnectionHeaders(headers).identity)
    .map(([key, value]) => [key.toLowerCase(), value] as const)
    .sort(([left], [right]) => left.localeCompare(right));
  const parts = [agentUrl, `headers:${cacheDisambiguator(JSON.stringify(normalizedHeaders))}`];
  if (signingCacheKey) parts.push(signingCacheKey);
  const providerKey = oauthProviderCacheKey(authProvider);
  if (providerKey) parts.push(providerKey);
  const fetchKey = fetchFnCacheKey(fetchFn);
  if (fetchKey) parts.push(fetchKey);
  if (handleLegacy !== undefined) parts.push(`handle-legacy:${handleLegacy}`);
  if (allowPrivateIp !== undefined) parts.push(`allow-private-ip:${allowPrivateIp}`);
  // The response-size cap belongs here even though it is a per-call option:
  // `wrapFetchWithSizeLimit` decides once per request whether to wrap, and a
  // long-lived GET/SSE listener issues exactly one request — at connect time.
  // Reusing a connection across differing caps would let a single
  // `maxResponseBytes: 0` call leave the session's listener unwrapped for
  // every later caller (adcp-client#3253).
  parts.push(responseSizeCapCacheKey());
  const partitionKey = mcpConnectionPartitionKey();
  if (partitionKey) parts.push(`partition:${partitionKey}`);
  const scopeKey = currentMCPConnectionScopeKey();
  if (scopeKey) parts.push(scopeKey);
  return parts.join('::');
}

/**
 * Era classification describes the *endpoint*, not a live session, so it is
 * keyed without the workflow-scope suffix and outlives one workflow within its
 * TTL (a later workflow skips the cold v2 negotiation that only ever ends in the
 * v1 handoff). Live connections and `server/discover` results stay scope-owned.
 */
function classificationKey(cacheKey: string): string {
  const marker = cacheKey.lastIndexOf('::scope:');
  return marker >= 0 ? cacheKey.slice(0, marker) : cacheKey;
}

function isKnownLegacy(connectionKey: string): boolean {
  const cacheKey = classificationKey(connectionKey);
  const classifiedAt = knownLegacyConnections.get(cacheKey);
  if (classifiedAt === undefined) return false;
  if (Date.now() - classifiedAt > LEGACY_CLASSIFICATION_TTL_MS) {
    knownLegacyConnections.delete(cacheKey);
    return false;
  }
  knownLegacyConnections.delete(cacheKey);
  knownLegacyConnections.set(cacheKey, classifiedAt);
  return true;
}

function markKnownLegacy(connectionKey: string): void {
  const cacheKey = classificationKey(connectionKey);
  modernDiscoveries.delete(connectionKey);
  modernDiscoveries.delete(cacheKey);
  knownLegacyConnections.delete(cacheKey);
  knownLegacyConnections.set(cacheKey, Date.now());
  while (knownLegacyConnections.size > MAX_CACHED_CONNECTIONS) {
    const oldest = knownLegacyConnections.keys().next().value;
    if (!oldest) break;
    knownLegacyConnections.delete(oldest);
  }
}

function getCachedModernDiscovery(cacheKey: string): PriorDiscovery | undefined {
  const cached = modernDiscoveries.get(cacheKey);
  if (!cached) return undefined;
  if (cached.expiresAt <= Date.now()) {
    modernDiscoveries.delete(cacheKey);
    return undefined;
  }
  modernDiscoveries.delete(cacheKey);
  modernDiscoveries.set(cacheKey, cached);
  return { kind: 'modern', discover: cached.discover };
}

function cacheModernDiscovery(cacheKey: string, discover: DiscoverResult): void {
  // Fresh modern evidence supersedes an earlier legacy verdict for this endpoint.
  knownLegacyConnections.delete(classificationKey(cacheKey));
  modernDiscoveries.delete(cacheKey);
  modernDiscoveries.set(cacheKey, {
    discover,
    expiresAt: Date.now() + MODERN_DISCOVERY_TTL_MS,
  });
  while (modernDiscoveries.size > MAX_CACHED_CONNECTIONS) {
    const oldest = modernDiscoveries.keys().next().value;
    if (!oldest) break;
    modernDiscoveries.delete(oldest);
  }
}

function httpStatusOf(error: unknown, depth = 0): number | undefined {
  if (!error || typeof error !== 'object' || depth > 4) return undefined;
  const candidate = error as { status?: unknown; code?: unknown; cause?: unknown; response?: { status?: unknown } };
  if (typeof candidate.status === 'number') return candidate.status;
  if (typeof candidate.response?.status === 'number') return candidate.response.status;
  if (typeof candidate.code === 'number' && candidate.code >= 100 && candidate.code <= 599) return candidate.code;
  return httpStatusOf(candidate.cause, depth + 1);
}

function isLegacyEraNegotiationFailure(error: unknown, status = httpStatusOf(error)): boolean {
  // Stable MCP SDK v2 uses EraNegotiationFailed for HTTP 5xx responses so
  // callers preserve infrastructure failures instead of treating them as
  // evidence of a legacy endpoint. Only status-less negotiation failures
  // (for example a malformed legacy response) retain the v1 fallback.
  return status === undefined && SdkError.isInstance(error) && error.code === SdkErrorCode.EraNegotiationFailed;
}

function withPerRequestTraceHeaders(fetchImpl: typeof fetch): typeof fetch {
  return (input, init) => {
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
    applyMCPCallHeaders(headers);
    // Ambient trace context is a default: an explicit caller header wins.
    // An explicit traceparent names the trace family; ambient tracestate/baggage
    // from a different family must not ride along with it.
    if (headers.has('traceparent')) return fetchImpl(input, { ...init, headers, ...linkedCallSignal(init) });
    for (const [key, value] of Object.entries(injectTraceHeaders())) {
      if (isCorrelationHeader(key) && !headers.has(key)) headers.set(key, value);
    }
    return fetchImpl(input, { ...init, headers, ...linkedCallSignal(init) });
  };
}

function getCachedConnection(cacheKey: string): Client | undefined {
  const client = modernConnections.get(cacheKey);
  if (client) {
    const legacyExpiry = legacyConnectionExpiresAt.get(cacheKey);
    if (legacyExpiry !== undefined && legacyExpiry <= Date.now()) {
      modernConnections.delete(cacheKey);
      legacyConnectionExpiresAt.delete(cacheKey);
      // An in-flight call on this session finishes before it is closed.
      void closeWhenIdle(client, () => closeModernClient(client)).catch(() => {});
      return undefined;
    }
    modernConnections.delete(cacheKey);
    modernConnections.set(cacheKey, client);
  }
  return client;
}

function evictLeastRecentlyUsed(): void {
  if (modernConnections.size <= MAX_CACHED_CONNECTIONS) return;
  const oldestKey = [...modernConnections.keys()].find(key => !isMCPConnectionScopeCacheKeyActive(key));
  if (!oldestKey) return;
  const client = modernConnections.get(oldestKey);
  modernConnections.delete(oldestKey);
  legacyConnectionExpiresAt.delete(oldestKey);
  if (client) void closeWhenIdle(client, () => closeModernClient(client)).catch(() => {});
}

/**
 * Did this connect fail because the era-negotiation probe was answered with
 * `401`/`403`? That is the one probe outcome the MCP client classifies as
 * terminal instead of falling back to the legacy era.
 */
function isNegotiationAuthFailure(error: unknown): boolean {
  return is401Error(error) || httpStatusOf(error) === 403;
}

/**
 * May a `401`/`403` on the `server/discover` probe fall back to legacy `initialize`?
 *
 * A refusal of the probe alone is a verdict on the modern discovery method, not
 * on the caller: sellers that gate `server/discover` still serve `initialize`
 * and `get_adcp_capabilities` with the same credential, or with none, since
 * AdCP capability discovery is meant to work anonymously. So a static
 * token/header credential and no credential at all both get one legacy
 * attempt. When that attempt is refused too, its `401` reaches
 * `discoverMCPEndpoint`, which walks the `WWW-Authenticate` / RFC 9728 chain
 * and reports how to authenticate. With an OAuth provider, a `401` is the
 * provider's cue to refresh, so it must reach the OAuth machinery untouched.
 */
function mayRetryProbeRefusalOnLegacy(authProvider?: object): boolean {
  return !authProvider;
}

/** Were we presenting a static token/header credential on the probe? */
function presentedStaticCredential(authHeaders: Record<string, string>): boolean {
  return Object.keys(authHeaders).some(key => {
    const lower = key.toLowerCase();
    return lower === 'authorization' || lower === 'x-adcp-auth';
  });
}

/**
 * Does a failed legacy attempt answer for itself? A throttle must reach the
 * caller as a rate limit, and a cancellation belongs to the caller. Anything
 * else, including a second auth refusal, says no more than the probe's own
 * challenge, which is what an uncredentialed caller has always received.
 */
function legacyFailureSupersedesProbe(error: unknown): boolean {
  if (isAbortOrTimeoutError(error)) return true;
  const status = httpStatusOf(error);
  return status === 429 || (status === 503 && retryAfterOf(error) !== undefined);
}

async function createNegotiatedClient(
  cacheKey: string,
  options: ModernConnectionOptions,
  authHeaders: Record<string, string>,
  useCachedDiscovery = true,
  /**
   * Skip the `server/discover` probe and `initialize` straight into the legacy
   * era. Set only on the retry after a negotiation-time 401/403 — see the catch
   * block below.
   */
  skipProbe = false
): Promise<Client> {
  const generation = connectionGeneration;
  const clientRequestTimeoutMs = resolveClientRequestTimeoutMs(options.requestTimeoutMs);
  const rawNetworkFetch = createAgentTransportFetch(options.agentUrl, {
    trustedFetchFn: options.fetchFn,
    allowPrivateIp: options.allowPrivateIp,
  });
  // The connection may outlive the call that created it, so the HTTP deadline
  // is read from the *current* call's context on every request rather than
  // closed over from the first caller. The request's own signal (the SDK's
  // per-request `requestSignal`) stays linked for the whole response body, so a
  // cancelled call tears down only its own stream.
  const networkFetch: typeof fetch = (input, init) =>
    // `init.signal` already carries the active call's cancellation (linked at the
    // outermost transport wrapper), including on legacy-era sessions where the
    // v2 client cancels with a notification and leaves the HTTP stream open.
    withAbortSignal<Response>([init?.signal], requestTimeoutFor(init), deadline =>
      rawNetworkFetch(input, {
        ...init,
        signal: init?.signal && deadline ? AbortSignal.any([init.signal, deadline]) : (deadline ?? init?.signal),
      })
    );
  const diagnosticFetch = wrapFetchWithTransportDiagnostics(wrapFetchWithSizeLimit(networkFetch));
  const signedFetch: typeof fetch = options.signingContext
    ? (buildAgentSigningFetch({
        upstream: wrapFetchWithSignedRequestRejection(diagnosticFetch, options.agentUrl),
        signing: options.signingContext.signing,
        getCapability: options.signingContext.getCapability,
        isCapabilityStale: options.signingContext.isCapabilityStale,
        adcpVersion: options.signingContext.adcpVersion,
      }) as typeof fetch)
    : diagnosticFetch;
  const transportFetch = wrapFetchWithCapture(withPerRequestTraceHeaders(signedFetch));
  // The SDK's HTTP errors carry the status but not the response headers. Keep
  // the last throttling response's Retry-After so a failed connect reports it.
  let throttleRetryAfter: string | undefined;
  const transport = new StreamableHTTPClientTransport(new URL(options.agentUrl), {
    requestInit: { headers: splitConnectionHeaders(authHeaders).identity, redirect: 'manual' },
    fetch: async (input, init) => {
      const response = await transportFetch(input, init);
      throttleRetryAfter =
        response.status === 429 || response.status === 503
          ? (response.headers.get('retry-after') ?? undefined)
          : undefined;
      return response;
    },
    ...(options.authProvider && {
      authProvider: options.authProvider as ModernOAuthClientProvider,
    }),
  });
  const client = new Client(
    { name: 'AdCP-Client', version: '1.0.0' },
    {
      jsonSchemaValidator: sharedModernJsonSchemaValidator,
      versionNegotiation: {
        mode: 'auto',
        ...(clientRequestTimeoutMs !== undefined && { probe: { timeoutMs: clientRequestTimeoutMs } }),
      },
    }
  );

  const prior = skipProbe
    ? ({ kind: 'legacy' } as const)
    : useCachedDiscovery
      ? getCachedModernDiscovery(cacheKey)
      : undefined;
  try {
    await client.connect(transport, {
      ...(options.signal && { signal: options.signal }),
      ...(clientRequestTimeoutMs !== undefined && { timeout: clientRequestTimeoutMs }),
      ...(prior && { prior }),
    });
    modernTransports.set(client, transport);
    if (prior && !skipProbe) clientsUsingCachedDiscovery.add(client);
    if (!prior) {
      const discover = client.getDiscoverResult();
      if (generation === connectionGeneration && useCachedDiscovery) {
        if (client.getProtocolEra() === 'modern' && discover) cacheModernDiscovery(cacheKey, discover);
        else modernDiscoveries.delete(cacheKey);
      }
    }
    return client;
  } catch (error) {
    if (prior && !skipProbe) modernDiscoveries.delete(cacheKey);
    try {
      await closeModernClient(client, false);
    } catch {
      /* ignore close errors */
    }
    // `!skipProbe` keeps the explicit-legacy retry terminal. Re-probing here is
    // only meaningful when `prior` was a *cached modern* discovery that has gone
    // stale — dropping the cache and negotiating afresh can then succeed. On the
    // `skipProbe` retry `prior` is the synthetic `{ kind: 'legacy' }`: there is
    // no stale cache to discard, and recursing would reset `skipProbe` to its
    // default and re-enter the probe→legacy retry below a second time.
    //
    // Reachability: server-driven failures on this path surface as
    // `SdkHttpError` (measured: a 5xx legacy `initialize` gives
    // `CLIENT_HTTP_NOT_IMPLEMENTED`, a malformed body
    // `CLIENT_HTTP_UNEXPECTED_CONTENT`), so no server can drive the cycle today.
    // But `EraNegotiationFailed` is not unreachable under `prior`: the client
    // raises it from `_legacyHandshake` when `supportedProtocolVersions` offers
    // no pre-2026-07-28 version, and for an unrecognized `prior` shape. Those
    // depend on client construction and the library's error taxonomy — both of
    // which moved under us in the 2.0.0-beta.4 -> 2.0.0 bump. The guard makes
    // the bound independent of them.
    if (prior && !skipProbe && SdkError.isInstance(error) && error.code === SdkErrorCode.EraNegotiationFailed) {
      return createNegotiatedClient(cacheKey, options, authHeaders, false);
    }
    // Era negotiation is meant to be automatic: `mode: 'auto'` documents that
    // "definitive legacy signals (and anything unrecognized) fall back to the
    // plain legacy `initialize` handshake". 401/403 are the sole exception in
    // the MCP client's classifier (`classifyHttpError`). That is wrong for a
    // seller that refuses only `server/discover`: the refusal is a verdict on
    // the method, not on the credential (or on its absence), and the automatic
    // fallback should have run. Do it here: skip the probe and `initialize`
    // directly, the escape hatch the SDK documents for a server known to be
    // legacy. If the seller rejects the credential the caller sent, that
    // connect fails on its own and surfaces the server's 401. Without a
    // credential, a failed legacy attempt surfaces the probe's original 401.
    if (isNegotiationAuthFailure(error) && !skipProbe && mayRetryProbeRefusalOnLegacy(options.authProvider)) {
      options.debugLogs.push({
        type: 'info',
        message: `MCP: server/discover was refused (HTTP ${httpStatusOf(error) ?? 401}); retrying with legacy initialize`,
        timestamp: new Date().toISOString(),
      });
      const legacy = createNegotiatedClient(cacheKey, options, authHeaders, useCachedDiscovery, true);
      if (presentedStaticCredential(authHeaders)) return legacy;
      // With no credential the probe's refusal was the seller's challenge. Only
      // a throttle or a cancellation on the legacy attempt replaces it.
      return legacy.catch(legacyError => {
        throw legacyFailureSupersedesProbe(legacyError) ? legacyError : withRetryAfter(error, throttleRetryAfter);
      });
    }
    throw markTransientMCPNegotiationFailure(withRetryAfter(error, throttleRetryAfter));
  }
}

/**
 * Attach a throttling response's `Retry-After` to the 429/503 error it caused,
 * as a non-enumerable `retryAfter` string. Read it with {@link retryAfterOf}.
 */
function withRetryAfter(error: unknown, retryAfter: string | undefined): unknown {
  if (retryAfter === undefined || !error || typeof error !== 'object') return error;
  const status = httpStatusOf(error);
  if (status !== 429 && status !== 503) return error;
  try {
    Object.defineProperty(error, 'retryAfter', { value: retryAfter, enumerable: false, configurable: true });
  } catch {
    // A frozen error keeps its original shape; Retry-After is best effort.
  }
  return error;
}

/** `Retry-After` recorded on an MCP connect error by {@link withRetryAfter}, if any. */
export function retryAfterOf(error: unknown): string | undefined {
  const value = error && typeof error === 'object' ? (error as { retryAfter?: unknown }).retryAfter : undefined;
  return typeof value === 'string' ? value : undefined;
}

async function getOrCreateModernConnection(
  cacheKey: string,
  options: ModernConnectionOptions,
  authHeaders: Record<string, string>
): Promise<Client> {
  for (let attempt = 0; ; attempt++) {
    const cached = getCachedConnection(cacheKey);
    if (cached) return cached;

    const pending = pendingModernConnections.get(cacheKey);
    if (pending) {
      const joined = await joinPendingConnection(pending, options, attempt);
      if (joined === RETRY_CONNECT) continue;
      return joined;
    }

    return createSharedModernConnection(cacheKey, options, authHeaders);
  }
}

function createSharedModernConnection(
  cacheKey: string,
  options: ModernConnectionOptions,
  authHeaders: Record<string, string>
): Promise<Client> {
  const generation = connectionGeneration;
  const promise = createNegotiatedClient(cacheKey, options, authHeaders)
    .then(async client => {
      if (
        (client.getProtocolEra() === 'modern' || options.handleLegacy === true) &&
        generation === connectionGeneration
      ) {
        modernConnections.set(cacheKey, client);
        registerMCPConnectionScopeCleanup('modern', cacheKey, async terminateSession => {
          if (modernConnections.get(cacheKey) !== client) return;
          modernConnections.delete(cacheKey);
          legacyConnectionExpiresAt.delete(cacheKey);
          modernDiscoveries.delete(cacheKey);
          await closeModernClient(client, terminateSession);
        });
        if (client.getProtocolEra() === 'legacy') {
          legacyConnectionExpiresAt.set(cacheKey, Date.now() + LEGACY_CLASSIFICATION_TTL_MS);
        } else {
          legacyConnectionExpiresAt.delete(cacheKey);
        }
        evictLeastRecentlyUsed();
      } else if (generation !== connectionGeneration) {
        await closeModernClient(client).catch(() => {});
        throw new Error('MCP connection completed after connection teardown');
      }
      return client;
    })
    .finally(() => {
      if (pendingModernConnections.get(cacheKey) === promise) pendingModernConnections.delete(cacheKey);
    });
  pendingModernConnections.set(cacheKey, promise);
  registerMCPConnectionScopePending(promise);
  return promise;
}

/**
 * Take a failed shared connection out of service. An abort or timeout is scoped
 * to the request that carried it (the v2 transport cancels only that request's
 * stream), so it leaves the session alone for other callers. Any other failure
 * evicts the session, and it is closed once its in-flight calls finish.
 */
async function retireFailedConnection(cacheKey: string, client: Client, error: unknown): Promise<void> {
  // An abort or timeout is scoped to the request that carried it, and that
  // request is cancelled, so the session stays available to other callers.
  if (isAbortOrTimeoutError(error)) {
    markMCPConnectionScopeInterrupted();
    return;
  }
  if (modernConnections.get(cacheKey) === client) {
    modernConnections.delete(cacheKey);
    legacyConnectionExpiresAt.delete(cacheKey);
  }
  modernDiscoveries.delete(cacheKey);
  await closeWhenIdle(client, () => closeModernClient(client, true)).catch(() => {});
}

async function callOnModernClient(
  client: Client,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  requestTimeoutMs?: number
): Promise<CallToolResponse> {
  const resolvedRequestTimeoutMs = resolveClientRequestTimeoutMs(requestTimeoutMs);
  return (await client.callTool(
    { name: toolName, arguments: args },
    {
      ...(signal && { signal }),
      ...(resolvedRequestTimeoutMs !== undefined && { timeout: resolvedRequestTimeoutMs }),
    }
  )) as CallToolResponse;
}

async function attemptModernCall(
  options: ModernConnectionOptions,
  toolName: string,
  args: Record<string, unknown>
): Promise<ModernMCPAttempt> {
  const authHeaders = buildAuthHeaders(options.authToken, options.customHeaders, options.authProvider);
  const cacheKey = connectionCacheKey(
    options.agentUrl,
    authHeaders,
    options.signingContext?.cacheKey,
    options.authProvider,
    options.fetchFn,
    options.handleLegacy,
    options.allowPrivateIp
  );
  if (isKnownLegacy(cacheKey)) return { handled: false };

  // A caller-injected fetch is a per-call network trust boundary, so outside a
  // caller-owned scope it keeps its own one-shot session. Signal, deadline and
  // correlation headers only bound the call and never force a new session.
  const oneShot = !shouldReuseMCPConnection(options.fetchFn !== undefined);
  let client: Client;
  let callSucceeded = false;
  try {
    client = oneShot
      ? await createNegotiatedClient(cacheKey, options, authHeaders, false)
      : await getOrCreateModernConnection(cacheKey, options, authHeaders);
  } catch (error) {
    const status = httpStatusOf(error);
    if (status === 404 || status === 405) {
      markKnownLegacy(cacheKey);
      options.debugLogs.push({
        type: 'info',
        message: `MCP: Modern Streamable HTTP is unavailable (HTTP ${status}); preserving the v1 transport path`,
        timestamp: new Date().toISOString(),
      });
      return { handled: false };
    }
    if (isLegacyEraNegotiationFailure(error, status)) {
      markKnownLegacy(cacheKey);
      options.debugLogs.push({
        type: 'info',
        message: `MCP: Era negotiation failed for ${toolName}; preserving the v1 transport path`,
        timestamp: new Date().toISOString(),
      });
      return { handled: false };
    }
    throw error;
  }

  if (client.getProtocolEra() !== 'modern') {
    if (options.handleLegacy === true) {
      options.debugLogs.push({
        type: 'info',
        message: `MCP: v2 client selected the legacy protocol era for ${toolName}`,
        timestamp: new Date().toISOString(),
      });
    } else {
      markKnownLegacy(cacheKey);
      try {
        await closeModernClient(client);
      } catch {
        /* ignore close errors */
      }
      options.debugLogs.push({
        type: 'info',
        message: `MCP: Server selected the legacy protocol era for ${toolName}; preserving the v1 Tasks path`,
        timestamp: new Date().toISOString(),
      });
      return { handled: false };
    }
  }

  options.debugLogs.push({
    type: 'success',
    message: `MCP: Negotiated protocol ${client.getNegotiatedProtocolVersion()} for ${toolName}`,
    timestamp: new Date().toISOString(),
  });

  try {
    const response = await trackConnectionUse(client, () =>
      runCallPhase(options.signal, () =>
        callOnModernClient(client, toolName, args, options.signal, options.requestTimeoutMs)
      )
    );
    callSucceeded = true;
    return { handled: true, response };
  } catch (error) {
    // A tool request may have reached the server even when its response was
    // lost. Never replay automatically: mutating AdCP tools depend on the
    // caller's explicit idempotency policy, not transport guesswork.
    if (oneShot) {
      await closeModernClient(client, !isAbortOrTimeoutError(error)).catch(() => {});
    } else {
      await retireFailedConnection(cacheKey, client, error);
    }
    throw error;
  } finally {
    if (oneShot && client && callSucceeded) await closeModernClient(client).catch(() => {});
  }
}

function callContextFor(options: {
  customHeaders?: Record<string, string>;
  requestTimeoutMs?: number;
}): MCPCallContext {
  const { perRequest } = splitConnectionHeaders(options.customHeaders);
  const requestTimeoutMs = resolveRequestTimeoutMs(options.requestTimeoutMs);
  return {
    ...(Object.keys(perRequest).length > 0 && { headers: perRequest }),
    ...(requestTimeoutMs !== undefined && { requestTimeoutMs }),
  };
}

/**
 * Try a tool call using the MCP 2026-07-28 protocol era.
 *
 * `handled: false` means the caller must use the existing v1 client. This is
 * deliberately a result rather than an exception because legacy negotiation
 * is normal during the transition window.
 */
export async function tryCallModernMCPTool(
  agentUrl: string,
  toolName: string,
  args: Record<string, unknown>,
  authToken?: string,
  debugLogs: DebugLogEntry[] = [],
  customHeaders?: Record<string, string>,
  options: ModernMCPConnectionOptions = {}
): Promise<ModernMCPAttempt> {
  return withSpan('adcp.mcp.negotiate', { 'adcp.tool': toolName, 'http.url': agentUrl }, () =>
    signingContextStorage.run(options.signingContext, () =>
      runWithMCPCallContext(callContextFor({ customHeaders, requestTimeoutMs: options.requestTimeoutMs }), () =>
        attemptModernCall(
          {
            agentUrl,
            authToken,
            customHeaders,
            debugLogs,
            signingContext: options.signingContext,
            authProvider: options.authProvider,
            signal: options.signal,
            requestTimeoutMs: options.requestTimeoutMs,
            fetchFn: options.fetchFn,
            allowPrivateIp: options.allowPrivateIp,
            handleLegacy: options.handleLegacy,
          },
          toolName,
          args
        )
      )
    )
  );
}

/**
 * Probe an endpoint with the official v2 client's auto negotiation.
 * `connected: false` lets endpoint discovery retain its v1 SSE fallback.
 *
 * Inside a caller-owned connection scope the negotiated session is the scope's
 * shared session, so the probe, capability discovery and the tool calls that
 * follow run over one `initialize`. Outside a scope the probe stays a fresh,
 * self-closing negotiation.
 */
export async function probeModernMCPConnection(
  agentUrl: string,
  authToken?: string,
  customHeaders?: Record<string, string>,
  options: ModernMCPConnectionOptions = {}
): Promise<{ connected: boolean; era?: 'legacy' | 'modern' }> {
  const connectionOptions: ModernConnectionOptions = {
    agentUrl,
    authToken,
    customHeaders,
    debugLogs: [],
    signingContext: options.signingContext,
    authProvider: options.authProvider,
    signal: options.signal,
    requestTimeoutMs: options.requestTimeoutMs,
    fetchFn: options.fetchFn,
    allowPrivateIp: options.allowPrivateIp,
    handleLegacy: options.handleLegacy,
  };
  const authHeaders = buildAuthHeaders(authToken, customHeaders, options.authProvider);
  const cacheKey = connectionCacheKey(
    agentUrl,
    authHeaders,
    options.signingContext?.cacheKey,
    options.authProvider,
    options.fetchFn,
    options.handleLegacy,
    options.allowPrivateIp
  );
  const scoped = shouldReuseMCPConnection(options.fetchFn !== undefined);
  // A fresh v1 connection below still verifies reachability. Repeating the v2
  // classification handshake would initialize a second legacy session solely
  // to discard it, even though this credential/policy already has a verdict.
  if (isKnownLegacy(cacheKey)) return { connected: false };
  let client: Client | undefined;
  return runWithMCPCallContext(
    callContextFor({ customHeaders, requestTimeoutMs: options.requestTimeoutMs }),
    async () => {
      try {
        client = scoped
          ? await getOrCreateModernConnection(cacheKey, connectionOptions, authHeaders)
          : await createNegotiatedClient(cacheKey, connectionOptions, authHeaders, false);
        const era = client.getProtocolEra();
        // Later calls in this scope go straight to the shared v1 session instead
        // of re-negotiating the era they were just told about.
        if (scoped && era === 'legacy' && connectionOptions.handleLegacy !== true) markKnownLegacy(cacheKey);
        return { connected: true, era };
      } catch (error) {
        modernDiscoveries.delete(cacheKey);
        if (is401Error(error) || isAbortOrTimeoutError(error)) throw error;
        const status = httpStatusOf(error);
        if (status === 404 || status === 405) return { connected: false };
        if (isLegacyEraNegotiationFailure(error, status)) return { connected: false };
        throw error;
      } finally {
        // A connection the scope cached stays open for the scope's later calls.
        if (client && !(scoped && modernConnections.get(cacheKey) === client)) {
          await closeModernClient(client).catch(() => {});
        }
      }
    }
  );
}

/**
 * List tools when the endpoint selected the modern era (or, with `handleLegacy`,
 * over the v2 client's negotiated legacy session); otherwise let the v1 caller continue.
 */
export async function tryListModernMCPTools(
  agentUrl: string,
  authToken?: string,
  customHeaders?: Record<string, string>,
  options: ModernMCPConnectionOptions = {}
): Promise<ModernMCPListAttempt> {
  const connectionOptions: ModernConnectionOptions = {
    agentUrl,
    authToken,
    customHeaders,
    debugLogs: [],
    signingContext: options.signingContext,
    authProvider: options.authProvider,
    signal: options.signal,
    requestTimeoutMs: options.requestTimeoutMs,
    fetchFn: options.fetchFn,
    allowPrivateIp: options.allowPrivateIp,
    handleLegacy: options.handleLegacy,
  };
  const authHeaders = buildAuthHeaders(authToken, customHeaders, options.authProvider);
  const cacheKey = connectionCacheKey(
    agentUrl,
    authHeaders,
    options.signingContext?.cacheKey,
    options.authProvider,
    options.fetchFn,
    options.handleLegacy,
    options.allowPrivateIp
  );
  const scoped = shouldReuseMCPConnection(options.fetchFn !== undefined);
  // Inside a workflow the endpoint's era is already known from the probe or an
  // earlier call; outside one, listing keeps re-verifying a stale verdict.
  if (scoped && isKnownLegacy(cacheKey)) return { handled: false };
  let client: Client | undefined;
  // Clients taken from the scope's cache. They are never closed here: a failure
  // retires them (deferred while other calls use them) and success leaves them
  // open for the scope's later calls.
  const sharedClients = new WeakSet<Client>();
  const acquire = async (create: () => Promise<Client>): Promise<Client> => {
    const acquired = await create();
    if (scoped && modernConnections.get(cacheKey) === acquired) sharedClients.add(acquired);
    return acquired;
  };
  const listTools = async (connectedClient: Client): Promise<ModernMCPListAttempt> => {
    if (connectedClient.getProtocolEra() !== 'modern' && connectionOptions.handleLegacy !== true) {
      if (scoped) markKnownLegacy(cacheKey);
      return { handled: false };
    }
    const resolvedRequestTimeoutMs = resolveClientRequestTimeoutMs(options.requestTimeoutMs);
    const result = await trackConnectionUse(connectedClient, () =>
      runCallPhase(options.signal, () =>
        connectedClient.listTools(
          options.adcpVersion === undefined ? undefined : { _meta: { adcp_version: options.adcpVersion } },
          {
            ...(options.signal && { signal: options.signal }),
            ...(resolvedRequestTimeoutMs !== undefined && { timeout: resolvedRequestTimeoutMs }),
          }
        )
      )
    );
    return { handled: true, tools: result.tools };
  };
  return runWithMCPCallContext(
    callContextFor({ customHeaders, requestTimeoutMs: options.requestTimeoutMs }),
    async () => {
      try {
        client = await acquire(() =>
          scoped
            ? getOrCreateModernConnection(cacheKey, connectionOptions, authHeaders)
            : createNegotiatedClient(cacheKey, connectionOptions, authHeaders, false)
        );
        return await listTools(client);
      } catch (error) {
        let failure = error;
        modernDiscoveries.delete(cacheKey);
        if (client && sharedClients.has(client)) {
          await retireFailedConnection(cacheKey, client, failure);
        }
        if (
          !is401Error(failure) &&
          !isAbortOrTimeoutError(failure) &&
          client &&
          clientsUsingCachedDiscovery.has(client)
        ) {
          if (!sharedClients.has(client)) await closeModernClient(client, false).catch(() => {});
          try {
            client = await acquire(() => createNegotiatedClient(cacheKey, connectionOptions, authHeaders, false));
            return await listTools(client);
          } catch (retryError) {
            failure = retryError;
            modernDiscoveries.delete(cacheKey);
          }
        }
        if (is401Error(failure) || isAbortOrTimeoutError(failure)) throw failure;
        const status = httpStatusOf(failure);
        if (status === 404 || status === 405) return { handled: false };
        if (isLegacyEraNegotiationFailure(failure, status)) return { handled: false };
        throw failure;
      } finally {
        if (client && !sharedClients.has(client)) await closeModernClient(client).catch(() => {});
      }
    }
  );
}

export async function closeModernMCPConnections(): Promise<void> {
  connectionGeneration++;
  const pending = [...pendingModernConnections.values()];
  pendingModernConnections.clear();
  const settled = await Promise.allSettled(pending);
  const clients = new Set(modernConnections.values());
  for (const result of settled) {
    if (result.status === 'fulfilled') clients.add(result.value);
  }
  modernConnections.clear();
  legacyConnectionExpiresAt.clear();
  knownLegacyConnections.clear();
  modernDiscoveries.clear();
  for (const client of clients) {
    try {
      await closeModernClient(client);
    } catch {
      /* ignore close errors */
    }
  }
}
