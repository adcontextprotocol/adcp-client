import type {
  AgentRequestSigningConfig,
  AgentRequestSigningConfigInline,
  AgentRequestSigningConfigProvider,
} from '../types/adcp';
import { createSigningFetch, type CoverContentDigestPredicate } from './fetch';
import { createSigningFetchAsync } from './fetch-async';
import {
  buildCapabilityCacheKey,
  defaultCapabilityCache,
  type CachedCapability,
  type CapabilityCache,
} from './capability-cache';
import type { ContentDigestPolicy, VerifierCapability } from './types';
import type { SignerKey } from './signer';
import { containsWebhookAuthentication } from './webhook-auth-detection';
import { LATEST_STABLE_ADCP_VERSION } from '../version';
import { requestSigningEncodingForVersion } from './content-digest';
import { resolveRequestOperation } from './operation-resolution';
import { parseStrictJson } from './agent-resolver/strict-json';
import { freezeSigningProvider } from './provider';
import {
  assertSigningPolicy,
  hasUnsignedCapabilityBootstrap,
  isSigningProtocolMethod,
  signingListIncludes,
} from './protocol-methods';
export { requestSigningEncodingForVersion } from './content-digest';

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const MAX_WEBHOOK_AUTH_INSPECTION_BYTES = 1_048_576;
/** Matches `CapabilityCache`'s default TTL; used when no staleness check is passed. */
const DEFAULT_CAPABILITY_TTL_SECONDS = 300;

/**
 * Resolve `globalThis.fetch` at the moment of each outbound request — not at
 * module import, and not at factory call. Late resolution lets a polyfill
 * installed after `buildAgentSigningFetch` returns (but before first request)
 * still take effect. The helper throws a clear error on environments lacking
 * global `fetch` instead of binding `undefined` and failing cryptically inside
 * the signing pipeline.
 */
function defaultUpstream(): FetchLike {
  const f = (globalThis as { fetch?: FetchLike }).fetch;
  if (typeof f !== 'function') {
    throw new TypeError(
      'buildAgentSigningFetch: no upstream fetch provided and globalThis.fetch is unavailable. Pass `upstream: yourFetch` explicitly.'
    );
  }
  return f;
}

function bodyToUtf8(body: unknown): string | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body.length ? body : undefined;
  if (body instanceof Uint8Array) return Buffer.from(body).toString('utf8');
  if (body instanceof ArrayBuffer) return Buffer.from(body).toString('utf8');
  // FormData / Blob / ReadableStream / async iterables fall through. Throw
  // rather than return `undefined` — a silent pass-through would ship the
  // request unsigned with no hint to the caller, defeating the seller's
  // `required_for` contract. Matches the strict posture of `createSigningFetch`
  // which also refuses unsupported body shapes.
  throw new TypeError(
    `buildAgentSigningFetch cannot extract an AdCP operation name from a body of type ${describeBody(body)}. The signer only supports string, Uint8Array, and ArrayBuffer bodies because the signature must cover the exact wire bytes.`
  );
}

function describeBody(body: unknown): string {
  if (body && typeof body === 'object') {
    const ctor = (body as { constructor?: { name?: string } }).constructor?.name;
    if (ctor) return ctor;
  }
  return typeof body;
}

/**
 * Extract the AdCP operation name from a JSON-RPC request body, if any.
 *
 * - MCP tool calls: `method === "tools/call"` → `params.name` is the op name.
 * - A2A send methods — `message/send` / `message/stream` (A2A 0.3) and
 *   `SendMessage` / `SendStreamingMessage` (A2A 1.0): the op name lives on
 *   the first data part as `data.skill`. A2A 0.3 tags that part
 *   `kind: "data"`; A2A 1.0 proto-JSON parts carry no `kind` at all.
 * - All other JSON-RPC methods (`initialize`, `tools/list`, notifications)
 *   return `undefined` — those are protocol-layer housekeeping, not AdCP
 *   operations. Protocol-method coverage is evaluated separately.
 *
 * Throws if the body is of a shape the signer can't read (Blob, FormData,
 * ReadableStream). The MCP / A2A SDKs both emit JSON strings today; a future
 * SDK version switching to streams would silently break signing otherwise.
 */
export function extractAdcpOperation(body: unknown): string | undefined {
  const text = bodyToUtf8(body);
  if (!text) return undefined;
  // The seller resolves the operation from the SAME rules (sole DataPart for
  // A2A, `params.name` for MCP), so the buyer never decides whether to sign on
  // the basis of a different Part than the seller will dispatch. A body the
  // seller treats as unresolvable has no operation here either.
  const operation = resolveRequestOperation({ rawBody: text, method: 'POST' });
  return typeof operation === 'string' ? operation : undefined;
}

/**
 * Detect webhook receiver credentials in the outbound JSON-RPC payload. A
 * signing-capable verifier rejects unsigned requests carrying these
 * credentials regardless of its operation-level `required_for` (3.x condition
 * (b), removed in 4.0), so the client signs them even while the capability
 * cache is cold or silent for that op. It does not sign them for a seller
 * whose fetched capabilities advertise no request signing: that seller cannot
 * verify the signature, and the rule binds only signing-capable sellers.
 * The scan is bounded; if the body exceeds the inspection budget, sign it.
 */
function carriesWebhookAuthentication(body: unknown): boolean {
  const text = bodyToUtf8(body);
  if (!text) return false;
  if (text.length > MAX_WEBHOOK_AUTH_INSPECTION_BYTES) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  return containsWebhookAuthentication(parsed);
}

/**
 * Decide whether an outbound AdCP call should be signed given the seller's
 * advertised capability block and the buyer's override list.
 *
 * Precedence matches the AdCP spec (`required_for` > `warn_for` >
 * `supported_for`):
 *   1. `always_sign` on the buyer config — pilot-time override, signs even
 *      if the seller hasn't listed the op.
 *   2. Seller `required_for` — seller rejects unsigned requests, MUST sign.
 *   3. Seller `warn_for` — shadow mode. Seller verifies when present and
 *      logs failures without rejecting; counterparties SHOULD sign so the
 *      seller can surface failure rates before flipping to `required_for`.
 *   4. Seller `supported_for` — sign only if the buyer opted in via
 *      `sign_supported: true` (defaults off).
 *
 * Returns false when the capability is unknown (cold cache) except for ops
 * in `always_sign`.
 */
export function shouldSignOperation(
  operation: string | undefined,
  capability: VerifierCapability | undefined,
  config: AgentRequestSigningConfig
): boolean {
  if (!operation) return false;
  if (signingListIncludes(config.always_sign, operation)) return true;
  if (capability?.supported !== true) return false;
  if (signingListIncludes(capability.required_for, operation)) return true;
  if (signingListIncludes(capability.warn_for, operation)) return true;
  if (config.sign_supported === true && signingListIncludes(capability.supported_for, operation)) return true;
  return false;
}

/** Protocol methods remain disjoint from AdCP operation names. */
function shouldSignProtocolMethod(
  method: string,
  capability: VerifierCapability | undefined,
  config: AgentRequestSigningConfig
): boolean {
  if (!isSigningProtocolMethod(method)) return false;
  if (signingListIncludes(config.always_sign_protocol_methods, method)) return true;
  if (capability?.supported !== true) return false;
  return (
    signingListIncludes(capability.protocol_methods_required_for, method) ||
    signingListIncludes(capability.protocol_methods_warn_for, method) ||
    (config.sign_supported === true && signingListIncludes(capability.protocol_methods_supported_for, method))
  );
}

function hasProtocolSigningPolicy(
  capability: VerifierCapability | undefined,
  config: AgentRequestSigningConfig
): boolean {
  return [
    config.always_sign_protocol_methods,
    ...(capability?.supported === true
      ? [
          capability.protocol_methods_required_for,
          capability.protocol_methods_warn_for,
          ...(config.sign_supported === true ? [capability.protocol_methods_supported_for] : []),
        ]
      : []),
  ].some(list => Array.isArray(list) && list.some(isSigningProtocolMethod));
}

/**
 * Whether a release identifier names an AdCP release before 3.3, compared at
 * release precision so 3.3 prereleases count as 3.3. Unparseable identifiers
 * are not treated as older.
 */
function isReleaseBefore33(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)(?:[.-]|$)/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major < 3 || (major === 3 && minor < 3);
}

/**
 * The release a Web Bot Auth signer is negotiated at, when that release
 * predates 3.3 and so does not define the profile. The capability response's
 * served release wins over the endpoint pin: a seller projects its
 * capabilities to the release it serves, so below 3.3 it omits
 * `request_signing.profiles` whatever it supports (#3661).
 */
function webBotAuthUndefinedRelease(entry: CachedCapability | undefined, pin: string): string | undefined {
  const served = entry !== undefined && !entry.discoveryFailed ? entry.servedVersion : undefined;
  return [served, pin].find((release): release is string => typeof release === 'string' && isReleaseBefore33(release));
}

function jsonRpcMethodsForSigning(body: unknown): string[] {
  const text = bodyToUtf8(body);
  if (!text) return [];
  // OAuth token requests can share the transport fetch. Preserve non-JSON
  // form posts; strict method classification applies to JSON envelopes.
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return [];
  let parsed: unknown;
  try {
    // Ambiguous method keys must not silently choose an unsigned route.
    if (text.charCodeAt(0) === 0xfeff) throw new TypeError();
    parsed = parseStrictJson(text);
  } catch {
    throw new TypeError('Cannot select protocol-method signing policy from malformed JSON-RPC body');
  }
  return (Array.isArray(parsed) ? parsed : [parsed]).flatMap(message =>
    message !== null && typeof message === 'object' && typeof (message as { method?: unknown }).method === 'string'
      ? [(message as { method: string }).method]
      : []
  );
}

/**
 * Resolve the seller's content-digest policy into a concrete per-request
 * coverage decision.
 *
 * - `required` → must cover content-digest.
 * - `forbidden` → must NOT cover content-digest.
 * - `either` / absent → default to covering (body-binding is the safer
 *   choice; the seller has explicitly allowed both forms).
 */
export function resolveCoverContentDigest(policy: ContentDigestPolicy | undefined): boolean {
  if (policy === 'forbidden') return false;
  return true;
}

/**
 * Convert an inline `AgentRequestSigningConfig` into the `SignerKey` shape
 * expected by `signRequest` / `createSigningFetch`. Provider-backed configs
 * have no in-process key material — callers must route through
 * `createSigningFetchAsync(upstream, config.provider, ...)` instead.
 */
export function toSignerKey(config: AgentRequestSigningConfigInline): SignerKey {
  return {
    keyid: config.kid,
    alg: config.alg,
    privateKey: config.private_key as SignerKey['privateKey'],
  };
}

/** Narrow predicate for the inline shape (kind absent or `'inline'`). */
export function isInlineSigningConfig(config: AgentRequestSigningConfig): config is AgentRequestSigningConfigInline {
  return config.kind !== 'provider';
}

/** Narrow predicate for the provider shape. */
export function isProviderSigningConfig(
  config: AgentRequestSigningConfig
): config is AgentRequestSigningConfigProvider {
  return config.kind === 'provider';
}

export interface BuildAgentSigningFetchOptions {
  /**
   * Upstream fetch to wrap. Defaults to `globalThis.fetch` when omitted —
   * use a Node 18+ / browser / worker global, or pass a polyfill / a
   * decorated fetch (retries, telemetry) to compose.
   */
  upstream?: FetchLike;
  signing: AgentRequestSigningConfig;
  /** Lazy accessor for the current cached capability — re-read on every call. */
  getCapability: () => CachedCapability | undefined;
  /**
   * Staleness check for the entry `getCapability` returns. Pass the cache's
   * `isStale` when the cache uses a custom TTL. Without it, an entry is stale
   * at its `staleAt`, or 300 seconds after `fetchedAt`.
   */
  isCapabilityStale?: (entry: CachedCapability) => boolean;
  /** Trusted SDK/endpoint version pin; never inferred from the request body. */
  adcpVersion?: string;
}

/**
 * Build a fetch wrapper suitable for injection into MCP/A2A transports. On
 * every outbound request:
 *   1. Sign immediately when the payload carries webhook authentication.
 *   2. Resolve the AdCP operation and exact JSON-RPC protocol method.
 *   3. Consult each capability namespace independently; either can request
 *      signing. SDK AdCP task polls sign when the seller supports signing.
 *   4. Resolve the seller's content-digest policy into a per-request toggle.
 *   5. Delegate to `createSigningFetch` with the decision baked in.
 */
export function buildAgentSigningFetch(options: BuildAgentSigningFetchOptions): FetchLike {
  const { signing, getCapability } = options;
  const isCapabilityStale =
    options.isCapabilityStale ??
    ((entry: CachedCapability) =>
      Math.floor(Date.now() / 1000) >= (entry.staleAt ?? entry.fetchedAt + DEFAULT_CAPABILITY_TTL_SECONDS));
  assertSigningPolicy(signing);
  // Resolve `globalThis.fetch` per-call when no explicit upstream was passed
  // so a polyfill installed between factory creation and first request still
  // takes effect. Eager resolution would freeze whatever was global at
  // factory-call time.
  const explicitUpstream = options.upstream;
  const upstream: FetchLike = explicitUpstream ?? ((input, init) => defaultUpstream()(input, init));
  const pinnedVersion = options.adcpVersion ?? LATEST_STABLE_ADCP_VERSION;

  // A Web Bot Auth signature is about to be required. Below 3.3 the profile
  // does not exist, so name the negotiated release before blaming the
  // seller's advertisement.
  const assertWebBotAuthUsable = (entry: CachedCapability | undefined): void => {
    const release = webBotAuthUndefinedRelease(entry, pinnedVersion);
    if (release !== undefined) {
      throw new TypeError(`Web Bot Auth request signing requires AdCP 3.3; this agent was negotiated at ${release}`);
    }
    if (!signingListIncludes(entry?.requestSigning?.profiles, 'web-bot-auth'))
      throw new TypeError('Seller did not advertise the Web Bot Auth request signing profile');
  };

  const shouldSign = (_url: string, init: RequestInit | undefined): boolean => {
    const entry = getCapability();
    const capability = entry?.requestSigning;
    // Credentials and oversized payloads must not bypass strict policy selection.
    const policyMethods = hasProtocolSigningPolicy(capability, signing)
      ? jsonRpcMethodsForSigning(init?.body)
      : undefined;
    // Fresh, fetched capabilities without request signing: the seller can't
    // verify a signature, so webhook credentials alone don't trigger one
    // (adcp#9204). A cold, expired or failed-discovery entry is unknown, and
    // still signs.
    const sellerCannotVerify =
      entry !== undefined && !entry.discoveryFailed && !isCapabilityStale(entry) && capability?.supported !== true;
    if (!sellerCannotVerify && carriesWebhookAuthentication(init?.body)) {
      if (signing.profile === 'web-bot-auth') assertWebBotAuthUsable(entry);
      return true;
    }
    const operation = extractAdcpOperation(init?.body);
    if (operation === 'get_adcp_capabilities' && hasUnsignedCapabilityBootstrap(signing)) return false;
    const isPollOperation = operation === 'get_task_status' || operation === 'tasks_get' || operation === 'tasks/get';
    const methods = policyMethods ?? (isPollOperation ? jsonRpcMethodsForSigning(init?.body) : []);
    const profileCompatible =
      signing.profile === 'web-bot-auth'
        ? signingListIncludes(capability?.profiles, 'web-bot-auth')
        : capability?.profiles === undefined || signingListIncludes(capability.profiles, 'adcp/request-signing/v1');
    const signedPoll =
      profileCompatible &&
      capability?.supported === true &&
      (((operation === 'tasks_get' || operation === 'get_task_status') && methods.includes('tools/call')) ||
        ((operation === 'tasks/get' || operation === 'get_task_status') &&
          methods.some(method =>
            ['message/send', 'message/stream', 'SendMessage', 'SendStreamingMessage'].includes(method)
          )));
    const sign =
      (signing.profile === 'web-bot-auth' &&
        !!operation &&
        signingListIncludes(capability?.profiles, 'web-bot-auth')) ||
      shouldSignOperation(operation, capability, signing) ||
      methods.some(method => shouldSignProtocolMethod(method, capability, signing)) ||
      signedPoll;
    if (sign && signing.profile === 'web-bot-auth') assertWebBotAuthUsable(entry);
    return sign;
  };

  const binaryEncoding = requestSigningEncodingForVersion(pinnedVersion);
  if (signing.profile === 'web-bot-auth') {
    const { createWebBotAuthFetch, jwkThumbprint } = require('./web-bot-auth') as typeof import('./web-bot-auth');
    if (isProviderSigningConfig(signing)) {
      if (!signing.public_key) throw new TypeError('Web Bot Auth providers require public_key');
      return createWebBotAuthFetch(
        upstream,
        { provider: freezeSigningProvider(signing.provider), publicKey: signing.public_key },
        { origin: signing.agent_url, shouldSign }
      );
    }
    if (jwkThumbprint(signing.private_key) !== signing.kid)
      throw new TypeError('Web Bot Auth kid must be the public JWK thumbprint');
    return createWebBotAuthFetch(
      upstream,
      { privateKey: signing.private_key },
      { origin: signing.agent_url, shouldSign }
    );
  }
  const coverContentDigest: CoverContentDigestPredicate = (_url, _init) => {
    if (binaryEncoding === 'rfc8941-base64') return true;
    const entry = getCapability();
    return resolveCoverContentDigest(entry?.requestSigning?.covers_content_digest);
  };

  if (isProviderSigningConfig(signing)) {
    // Freeze the provider's identity fields at factory time and pass a
    // snapshot view down to the async signer. TypeScript `readonly` on the
    // `SigningProvider` interface is compile-time only — if a downstream
    // adapter mutates `keyid`/`algorithm`/`fingerprint` between context
    // build and outbound request, the wire `keyid` would drift away from
    // the cache key the connection was bound to. The frozen view binds the
    // wire identity to the snapshot already used for cache routing.
    const frozen = freezeSigningProvider(signing.provider);
    return createSigningFetchAsync(upstream, frozen, { shouldSign, coverContentDigest, binaryEncoding });
  }
  return createSigningFetch(upstream, toSignerKey(signing), { shouldSign, coverContentDigest, binaryEncoding });
}

export interface CreateAgentSignedFetchOptions {
  /** This agent's RFC 9421 signing identity (kid, alg, private_key, agent_url). */
  signing: AgentRequestSigningConfig;
  /** Trusted endpoint pin used to select the 3.0/3.1 or 3.2 request profile. */
  adcpVersion?: string;
  /**
   * Target seller's `agent_uri` — the base URL whose `get_adcp_capabilities`
   * response gates whether each operation gets signed. The preset keys a
   * capability-cache entry off this URL so repeat calls reuse the same
   * advertisement.
   *
   * For multi-seller buyers, build one signed fetch per seller (or use
   * {@link buildAgentSigningFetch} directly and supply your own
   * `getCapability` that dispatches on the target URL).
   */
  sellerAgentUri: string;
  /**
   * Optional auth token the seller expects alongside the signing headers.
   * Included in the capability cache key so a token rotation naturally
   * invalidates the cached advertisement.
   */
  sellerAuthToken?: string;
  /**
   * Capability cache. Defaults to the shared {@link defaultCapabilityCache}.
   *
   * **The shared default is load-bearing.** `ProtocolClient` and
   * `buildAgentSigningContext` write the seller's `get_adcp_capabilities`
   * response into `defaultCapabilityCache`; this preset reads from the same
   * instance so a single priming call serves every subsequent signing
   * decision. Passing a fresh `new CapabilityCache()` here without also
   * priming it will silently disable `required_for` enforcement: cold cache
   * → `shouldSignOperation` returns `false` → every required op ships
   * unsigned → seller rejects. The SDK emits no error on this path because
   * "decided not to sign" is the spec-correct behavior on a cold cache.
   *
   * Pass an explicit cache only when you've also primed it — call
   * {@link ensureCapabilityLoaded} against your cache instance after
   * construction, or seed it via `cache.set(buildCapabilityCacheKey(uri,
   * token, fingerprint, adcpVersion), entry)` — or when you genuinely want each caller to re-fetch
   * the seller's capability block.
   *
   * Note: the cache stores **public** seller capability advertisements
   * (the contents of `get_adcp_capabilities` responses), not buyer
   * credentials. The shared default is not a multi-tenant security
   * boundary — different sellers, different auth tokens, and different
   * signing keys already get separate entries via
   * {@link buildCapabilityCacheKey}.
   */
  cache?: CapabilityCache;
  /** Upstream fetch. Defaults to `globalThis.fetch`. */
  upstream?: FetchLike;
}

/**
 * One-call preset for the single-seller case: bundles
 * {@link buildAgentSigningFetch} with a {@link CapabilityCache} lookup keyed
 * by `sellerAgentUri`, so adapter authors don't have to wire the cache and
 * capability accessor themselves.
 *
 * ```ts
 * // fetch.ts
 * import { createAgentSignedFetch } from '@adcp/sdk/signing';
 *
 * export const signedFetch = createAgentSignedFetch({
 *   signing: {
 *     kid: 'my-agent-2026',
 *     alg: 'ed25519',
 *     private_key: JSON.parse(process.env.ADCP_PRIV_KEY!),
 *     agent_url: 'https://agent.example.com',
 *   },
 *   sellerAgentUri: 'https://seller.example.com',
 * });
 * ```
 *
 * ```ts
 * // any other module
 * import { signedFetch } from './fetch';
 *
 * await signedFetch('https://seller.example.com/mcp', {
 *   method: 'POST',
 *   headers: { 'Content-Type': 'application/json' },
 *   body: JSON.stringify(payload),
 * });
 * ```
 *
 * Signing only happens on operations the seller advertises as
 * `required_for` / `warn_for` (or `supported_for` when the buyer config
 * opts in) — so the `get_adcp_capabilities` priming call itself is always
 * unsigned, as the spec requires.
 *
 * For multi-seller adapters, construct one preset per seller, or use
 * {@link buildAgentSigningFetch} directly with a request-dispatching
 * `getCapability` callback.
 */
export function createAgentSignedFetch(options: CreateAgentSignedFetchOptions): FetchLike {
  const cache = options.cache ?? defaultCapabilityCache;
  const adcpVersion = options.adcpVersion ?? LATEST_STABLE_ADCP_VERSION;
  const cacheKey = buildCapabilityCacheKey(options.sellerAgentUri, options.sellerAuthToken, undefined, adcpVersion);
  return buildAgentSigningFetch({
    signing: options.signing,
    upstream: options.upstream,
    getCapability: () => cache.get(cacheKey),
    isCapabilityStale: entry => cache.isStale(entry),
    adcpVersion,
  });
}
