/**
 * Account model. Single-level (matches AdCP wire's AccountReference).
 * Platform-internal hierarchies (GAM Network → Advertiser → Order;
 * Spotify Brand → Campaign) are encoded in `metadata`, not in the typed
 * shape. Generic `TCtxMeta` lets platforms type their metadata at the call site.
 *
 * Tenant scoping is expressed by what `accounts.resolve()` returns, not via
 * a multi-level type. Note that resolve is an isolation gate only when you make
 * it one: `createTenantStore` requires an explicit `refAccess`, and under
 * `'ref-routed'` it resolves the ref the buyer supplies regardless of the caller
 * (isolation then has to come from a composed `resolve-presets` guard).
 * `'auth-scoped'` fails closed instead. See `createTenantStore` and
 * `resolve-presets.ts`.
 *
 * Status: Preview / 6.0.
 *
 * @public
 */

import type {
  Account as WireAccount,
  AccountAuthorization,
  AccountScope,
  BillingParty,
  BrandReference,
  AccountReference,
  BusinessEntity,
  ExtensionObject,
  ListAccountChangesRequest,
  ListAccountChangesResponse,
  ListAccountsRequest,
  NotificationConfig,
  PaymentTerms,
  ReportingDeliveryConfigurationState,
  ListAccountsResponse,
  ReportUsageRequest,
  ReportUsageResponse,
  SyncAccountsResponse,
  SyncAccountsSuccess,
  SyncGovernanceRequest,
  SyncGovernanceResponse,
  SyncGovernanceSuccess,
  GetAccountFinancialsRequest,
  GetAccountFinancialsResponse,
  GetAccountFinancialsSuccess,
} from '../../types/tools.generated';
import type { AccountRequest } from '../../types/tools.generated';
import type { ServerPayload } from '../../types/server-payload';
import { projectReportingDeliveryConfigStates } from '../reporting-delivery-config';
import {
  ACCOUNT_REQUEST_RESULT_KEYS,
  projectAccountRequestResultFields,
  projectAccountResponseIdentityFields,
  retainsNonResponseAccountMember,
  type AccountRequestResultFields,
} from '../account-response-identity';
import { toResponseGovernanceAgent } from '../governance-agent-response';
import { projectToDeclaredMembers } from '../../adapters/version/schema-projection';
import { exceedsJsonDepth } from '../../utils/json-depth';
import type { CursorPage } from './pagination';
import type { AccountMode } from '../account-mode';
import type { AdcpStructuredError } from './async-outcome';
import type { AdcpCredential, BuyerAgent } from './buyer-agent';

export const ACCOUNT_AUTHORIZATION_WIRE_KEYS = [
  'allowed_tasks',
  'field_scopes',
  'scope_name',
  'read_only',
  'authorized_at',
  'regranted_at',
] as const satisfies readonly (keyof AccountAuthorization)[];

type MissingAccountAuthorizationWireKey = Exclude<
  keyof AccountAuthorization,
  (typeof ACCOUNT_AUTHORIZATION_WIRE_KEYS)[number]
>;
const ACCOUNT_AUTHORIZATION_WIRE_KEY_COVERAGE: Record<MissingAccountAuthorizationWireKey, never> = {};
void ACCOUNT_AUTHORIZATION_WIRE_KEY_COVERAGE;

type WireNotificationConfig = Omit<NotificationConfig, 'authentication'> & {
  authentication?: Omit<NonNullable<NotificationConfig['authentication']>, 'credentials'>;
};

type SyncAccountError = Pick<AdcpStructuredError, 'code' | 'message'> &
  Partial<Omit<AdcpStructuredError, 'code' | 'message'>>;

export type ListAccountsPayload = ServerPayload<ListAccountsResponse>;
export type ListAccountChangesPayload = ServerPayload<ListAccountChangesResponse>;
export type SyncAccountsPayload = ServerPayload<SyncAccountsResponse>;
export type SyncAccountsSuccessPayload = ServerPayload<SyncAccountsSuccess>;
export type SyncAccountsRow = SyncAccountsSuccess['accounts'][number];
export type SyncGovernancePayload = ServerPayload<SyncGovernanceResponse>;
export type SyncGovernanceSuccessPayload = ServerPayload<SyncGovernanceSuccess>;
export type SyncGovernanceRow = SyncGovernanceSuccess['accounts'][number];
export type ReportUsagePayload = ServerPayload<ReportUsageResponse>;
export type GetAccountFinancialsPayload = ServerPayload<GetAccountFinancialsResponse>;
export type GetAccountFinancialsSuccessPayload = ServerPayload<GetAccountFinancialsSuccess>;
export type ListAccountsHandlerResult<TCtxMeta = Record<string, unknown>> = CursorPage<Account<TCtxMeta>>;
/** A page of the caller's account requests: `account_requests[]` on `list_accounts` (AdCP 3.3). */
export type ListAccountRequestsHandlerResult = CursorPage<AccountRequest>;
export type ListAccountChangesHandlerResult = ListAccountChangesPayload;
export type SyncAccountsHandlerResult = SyncAccountsResultRow[];
export type SyncGovernanceHandlerResult = SyncGovernanceRow[];
export type ReportUsageHandlerResult = ReportUsagePayload;
export type GetAccountFinancialsHandlerResult = GetAccountFinancialsSuccessPayload;

/**
 * Account — framework's rich representation. A strict superset of the wire
 * `Account` shape (from `list_accounts` / response envelopes):
 *
 *   - Adds `metadata: TCtxMeta` (platform-internal fields the framework doesn't
 *     read but adopters use to thread platform-specific data)
 *   - Adds `authInfo: AuthPrincipal` (auth context for the request — MUST NOT
 *     leak to the wire)
 *   - All wire-required fields (`id`/`account_id`, `name`, `status`) are
 *     required here too.
 *
 * Framework projects to wire shape via `toWireAccount`: strips `metadata` +
 * `authInfo`, renames `id` → `account_id`. ~10 lines, no `as never` casts.
 */
export interface Account<TCtxMeta = Record<string, unknown>> {
  /** Your platform's account_id. Maps to wire `Account.account_id`. */
  id: string;

  /** Human-readable account name (e.g., 'Acme', 'Acme c/o Pinnacle'). Required on the wire. */
  name: string;

  /** Account status. Maps to wire `Account.status`. */
  status: AdcpAccountStatus;

  /** Canonical brand reference. Either id OR (brand+operator) identifies the account. */
  brand?: BrandReference;

  /** Operator domain (agency / managed-services). Pairs with `brand`. */
  operator?: string;

  /**
   * The account's operational timezone, `UTC` or an IANA identifier (for example
   * `America/New_York`). Maps to wire `Account.timezone`, which AdCP 3.2+ sellers return on every
   * account. Reporting subscriptions read it for `account_timezone` offerings: an account without
   * one fails those offerings with `COVERAGE_INPUT_INCOMPLETE`, and is never read as UTC.
   */
  timezone?: string;

  /**
   * The account's optimistic-concurrency revision (AdCP 3.2+). Maps to wire `Account.revision`.
   * Buyers read it from `list_accounts` and send it with a `request_account` change or a
   * `sync_accounts` settings update, so a concurrent change is never overwritten.
   */
  revision?: number;

  /**
   * The advertiser whose rates apply to this account. Maps to wire
   * `Account.advertiser`. Use when the account is operated by an agency on
   * behalf of an advertiser whose rates differ from the operator's.
   */
  advertiser?: string;

  /**
   * Optional intermediary who receives invoices on behalf of the advertiser
   * (e.g., agency holdco). Distinct from `advertiser` (whose rates apply)
   * and from `billing.invoicedTo` (the legal billing party). Use when the
   * invoice recipient differs from both — common in agency-handled flows.
   */
  billing_proxy?: string;

  /**
   * Settlement boundary for operator-billed retail-media platforms.
   * `'agent'` = pass-through (buyer's agent settles directly with the platform).
   * `'operator'` = retail-media model (operator pays publisher, bills brand).
   * `BrandReference` = invoice routes to a third party (Amazon DSP returning
   * a different invoice principal than the requester is the canonical case).
   *
   * Optional — most platforms don't need this; comply storyboards use it to
   * assert the right party is billed.
   */
  billing?: { invoicedTo: 'agent' | 'operator' | BrandReference };

  /**
   * Business entity invoiced on this account. Carries legal name, tax IDs,
   * address, contacts, and (write-only) bank details for B2B invoicing.
   *
   * **`bank` is write-only.** The wire schema marks `BusinessEntity.bank` as
   * MUST NOT be echoed in responses (sellers store and confirm receipt
   * without returning the details). `toWireAccount` strips it on emit, so
   * adopters who store the full entity here will not leak bank details to
   * buyers — but DO NOT rely on the strip for anything beyond response
   * projection. Adopters loading the entity from their own DB SHOULD apply
   * the same rule at retrieval time, especially for non-list endpoints.
   */
  billing_entity?: BusinessEntity;

  /**
   * Identifier for the rate card applied to this account. Opaque seller-side
   * string; emitted unchanged on the wire.
   */
  rate_card?: string;

  /** Payment terms applied to this account. */
  payment_terms?: PaymentTerms;

  /** Maximum outstanding balance allowed on this account. */
  credit_limit?: WireAccount['credit_limit'];

  /**
   * Setup payload for accounts in `pending_approval`. Carries the URL/message
   * the buyer surfaces to a human to complete activation (credit-app, legal
   * agreement, fund-add). Required-shape: `message` is mandatory; `url` and
   * `expires_at` are optional.
   *
   * The framework does NOT validate that `setup` is populated when status is
   * `pending_approval` — that's an adopter contract with the spec. It also
   * does NOT clear `setup` when status leaves `pending_approval`; adopters
   * who echo the same `Account` across status transitions should drop the
   * field themselves.
   */
  setup?: WireAccount['setup'];

  /** Account scope (operator / brand / operator_brand / agent). */
  account_scope?: AccountScope;

  /**
   * Governance agent endpoints registered on this account. Auth credentials
   * are write-only on the wire and not modeled here — adopters set/update
   * via `sync_governance`, not by re-emitting the Account.
   */
  governance_agents?: WireAccount['governance_agents'];

  /**
   * Cloud storage bucket for offline reporting delivery. Only present when
   * the seller's capabilities advertise `reporting_delivery_methods`
   * including `'offline'`. Per-account access MUST be IAM-scoped — see the
   * schema description for security constraints.
   */
  reporting_bucket?: WireAccount['reporting_bucket'];

  /**
   * Resolved, caller-owned durable reporting delivery configurations. These
   * are the secret-free state records returned after the seller validates a
   * `sync_accounts` reporting delivery declaration; they are not a reporting
   * ledger and do not grant access to a destination.
   */
  reporting_delivery_configs?: ReportingDeliveryConfigurationState[];

  /**
   * Account-level webhook subscriptions registered through `sync_accounts`.
   * Wholesale product/signal feed webhooks are registered here. The framework
   * strips legacy `authentication.credentials` before emitting accounts on
   * `list_accounts`; adopters must still persist credentials server-side if
   * they accept legacy webhook auth.
   */
  notification_configs?: NotificationConfig[];

  /**
   * Caller-specific authorization metadata for this account. Emitted only on
   * `list_accounts` / account response surfaces that use the
   * `AccountWithAuthorization` wire shape. Use this for platform adapters
   * that can introspect what the authenticated buyer agent may do on this
   * account, including downstream grants such as advertiser-account access
   * plus publisher identity/post authorization.
   *
   * Absence is silence, not denial: it means the adapter does not expose
   * introspectable account authorization for this caller/account tuple.
   *
   * To end a relationship while letting the caller finish reporting reconciliation, set
   * {@link windDownGrant} here instead of removing the account: removal is revocation, which
   * ends every task, receipts included (adcp#8607).
   */
  authorization?: AccountAuthorization;

  /**
   * Operational mode used by framework gates for test-only surfaces.
   * Defaults to `'live'` when omitted. Unlike the wire-side
   * `AccountReference.sandbox` selector, this value comes from the trusted
   * resolved account and is not emitted on account response payloads.
   */
  mode?: AccountMode;

  /**
   * Sandbox account marker. For implicit accounts the wire schema treats
   * this as part of the natural key — the same brand/operator pair can have
   * separate production and sandbox accounts. For explicit accounts, sandbox
   * accounts are pre-existing test accounts the seller surfaces via
   * `list_accounts`.
   *
   * @deprecated Use {@link Account.mode} instead. As of AdCP 6.7+ the
   * three-mode `mode: 'live' | 'sandbox' | 'mock'` field is the canonical
   * signal the framework gate consults — see
   * `docs/proposals/lifecycle-state-and-sandbox-authority.md`. Adopters
   * stamping this `sandbox` flag continue to work via
   * `getAccountMode`'s legacy fallback (`sandbox: true` reads as
   * `mode: 'sandbox'`); new code should set `mode` directly. This
   * field will be removed in the next major version.
   *
   * The wire-side `AccountReference.sandbox` flag (per
   * `core/account-ref.json`) stays — it's part of the spec's natural-key
   * disambiguation for implicit accounts. The deprecation is on the
   * SERVER-side resolved `Account.sandbox` only.
   */
  sandbox?: boolean;

  /**
   * Wire `ext` extension hatch. Carries forward-compatible additions the
   * codegen'd type doesn't model yet. Adopters who don't need extensions
   * leave this undefined.
   */
  ext?: ExtensionObject;

  /**
   * Adapter-internal opaque state. Framework doesn't read this; **stripped
   * before emitting on the wire**. GAM puts `{ networkId, advertiserId }`;
   * Spotify puts `{ brandId, businessId }`; Criteo puts `{ customerId }`.
   * Each platform's choice.
   *
   * Same field name (`ctx_metadata`) used across every DecisioningPlatform
   * resource (Product, MediaBuy, Package, Creative, Audience, Signal,
   * Account) for naming consistency. Account is special operationally:
   * `accounts.resolve()` is called per-request, so the publisher is the
   * canonical source of truth and the SDK does NOT round-trip Account
   * `ctx_metadata` through the cache (unlike Product / MediaBuy / etc.,
   * where the SDK bridges between `getProducts` and `createMediaBuy`).
   * Put adapter state in `ctx_metadata`; treat it as fresh from your
   * `accounts.resolve()` on every request.
   *
   * **DO NOT put credentials here.** The wire-strip protects buyer
   * responses but does NOT protect server-side log lines, error
   * envelopes (when `exposeErrorDetails: true`), heap dumps, or
   * adopter-generated strings (`JSON.stringify(account)` in an error
   * message). Bearer tokens, OAuth refresh tokens, API keys, and
   * client secrets belong on `authInfo` (which the framework
   * round-trips through `refreshToken`) or in your own per-principal
   * token cache — NOT in `ctx_metadata`. See
   * [`docs/guides/CTX-METADATA-SAFETY.md`](../../../../docs/guides/CTX-METADATA-SAFETY.md)
   * for the full guidance and the recommended re-derive-per-request
   * pattern.
   */
  ctx_metadata: TCtxMeta;

  /**
   * Caller's authenticated principal. **Stripped before emitting on the wire.**
   *
   * Optional from the adopter's perspective: when `accounts.resolve` returns
   * an `Account` without `authInfo`, the framework auto-attaches the
   * principal from `ctx.authInfo` (the auth shape extracted by
   * `serve({ authenticate })`). Adopters that need to *transform* the
   * principal — e.g. derive a tenant-scoped sub-principal from the OAuth
   * client — set it explicitly; adopters that just want the
   * `serve({ authenticate })` principal threaded through resource handlers
   * can omit the field and rely on the framework default.
   */
  authInfo?: AuthPrincipal;
}

/**
 * The OAuth-style auth shape extracted by `serve({ authenticate })`. Threaded
 * to `accounts.resolve(ref, ctx)` and to the `tasks_get` custom-tool handler
 * so adopters can authorize the resolution against the principal.
 *
 * Distinct from {@link AuthPrincipal} — `ResolvedAuthInfo` is the RAW
 * transport-level auth the framework hands to the resolver; `AuthPrincipal`
 * is what the resolver chooses to persist on the resolved `Account`. The
 * resolver decides what to keep / drop / re-shape.
 *
 * @public
 */
export interface ResolvedAuthInfo {
  /**
   * Kind-discriminated credential — Phase 1 Stage 3 of #1269. Populated by
   * the framework's built-in authenticators (`verifyApiKey`, `verifyBearer`,
   * `verifySignatureAsAuthenticator`); custom `authenticate` callbacks can
   * stamp this directly on the returned `AuthPrincipal` to opt into the
   * discriminated-credential surface. The framework propagates it from
   * `req.auth.extra.credential` to this top-level field on every request.
   *
   * **Verified vs. claimed.** `credential.kind === 'http_sig'` carries an
   * `agent_url` that is cryptographically verified by the framework's
   * signature verifier (per adcontextprotocol/adcp#3831). The framework
   * brands verified credentials with a module-private symbol that
   * `BuyerAgentRegistry` factories check before treating the credential
   * as authentic — a literal-shape `{ kind: 'http_sig', ... }` synthesized
   * by a custom authenticator is rejected at the registry layer. Adopters
   * making security-relevant decisions on `agent_url` MUST read it from
   * the credential variant; framework-stamped registry-derived URLs are
   * exposed via `ctx.agent.agent_url` only.
   */
  credential?: AdcpCredential;

  /**
   * Optional operator seat within the buyer agent. Stamped only when the
   * authenticator's claims include a `sub` / `oid` / equivalent identifying
   * a sub-principal within the agent. Reserved for future use; v1 of
   * `BuyerAgentRegistry` doesn't consume it.
   */
  operator?: string;

  /**
   * @deprecated Use `credential.kind === 'oauth' ? credential.client_id : ...`
   * for the discriminated shape. Optional in N+1 of the deprecation cycle
   * per #1269; framework continues to populate it for adopter compatibility
   * through the cycle. Removed in N+2.
   */
  token?: string;

  /**
   * @deprecated Use `credential.client_id` (oauth) or `credential.key_id`
   * (api_key) instead.
   */
  clientId?: string;

  /** @deprecated Use `credential.scopes` (oauth) instead. */
  scopes?: string[];

  expiresAt?: number;
  extra?: Record<string, unknown>;
}

export interface ResolveContext {
  /** True only for provisioning tasks. Discovery/negotiation MUST use lookup only. */
  readonly provisioning?: boolean;
  /** Authenticated principal extracted by `serve({ authenticate })`. Undefined when no `authenticate` is configured. */
  authInfo?: ResolvedAuthInfo;
  /** Tool the buyer is calling — useful for tool-aware tenant routing. */
  toolName?: string;
  /** Immutable AdCP release selected by the SDK for this request. */
  readonly servedAdcpVersion?: string;
  /**
   * Resolved buyer agent from `BuyerAgentRegistry.resolve()`, when an
   * `agentRegistry` is configured (Phase 1 of #1269). The framework calls
   * the registry once per request before `accounts.resolve` and threads the
   * resolved record here so adopters can route tenant resolution against
   * the durable buyer-agent identity rather than re-deriving it from
   * `authInfo`. Undefined when no registry is configured OR when the
   * registry returns null for the request's credential.
   */
  agent?: BuyerAgent;
  /**
   * Un-destructured wire request envelope. Set by the framework so account
   * tool handlers (`syncAccounts`, `syncGovernance`, `listAccounts`,
   * `reportUsage`, `getAccountFinancials`) can read request fields the
   * typed signature doesn't model — e.g. `sync_accounts.delete_missing`
   * and `sync_accounts.dry_run`, which the framework destructures the
   * payload array out of before calling the handler.
   *
   * Same shape and read-site cast pattern as `RequestContext.input` (see
   * `decisioning/context.ts`). Same caveats:
   *
   * - **Identical reference to the typed payload arg.** This is the same
   *   request body object the platform method's first positional arg
   *   projects from. Framework auto-hydrate seams mutate this object
   *   before the platform method runs; treat fields the buyer sent as
   *   authoritative, but expect framework-injected entities (e.g.
   *   hydrated product / media-buy refs) to be visible here too.
   *   Account-sync guard lookups and upsert receive independent input
   *   copies so callback normalization cannot rewrite framework checks.
   * - **Buyer-controlled untrusted data.** Free-text fields (`brief`,
   *   `message`, creative snippets, etc.) are attacker-controlled.
   *   Don't log `ctx.input` wholesale — secret fields like
   *   `push_notification_config.token` are present on mutating requests.
   *   When templating into LLM prompts, validate or fence the field
   *   rather than string-interpolating.
   *
   * @public
   */
  input?: Readonly<Record<string, unknown>>;
}

/**
 * Context passed to AccountStore tool methods that operate on a single
 * resolved Account (today: `getAccountFinancials`). Threads the resolved
 * `Account<TCtxMeta>` through so adopters can read `ctx.account.ctx_metadata`
 * (auth tokens, upstream IDs, etc.) without re-resolving from the request.
 *
 * Strict superset of `ResolveContext`: same `authInfo` / `toolName` fields,
 * plus the resolved account. Distinct type because `accounts.resolve()`
 * produces the account and therefore cannot receive it on input.
 *
 * **NOT applicable to `reportUsage`.** `ReportUsageRequest.usage[]` carries
 * a per-row `account: AccountReference`; a request can span multiple
 * accounts. Pre-resolving a single `ctx.account` would misrepresent that
 * shape. `reportUsage` keeps `ResolveContext` and per-row resolution is
 * the adopter's responsibility (call `accounts.resolve` from inside the
 * impl, once per row).
 *
 * @public
 */
export interface AccountToolContext<TCtxMeta = Record<string, unknown>> extends ResolveContext {
  /** Resolved Account from `accounts.resolve()`. Populated by the framework before dispatch. */
  account: Account<TCtxMeta>;
}

/** Pre-write snapshots aligned with the accepted entries passed to `upsert`. */
export interface AccountUpsertContext<TCtxMeta = Record<string, unknown>> extends ResolveContext {
  /** Null for an unresolved or ID-keyed entry. Lookup uses `provisioning: false`. */
  readonly existing?: readonly (Account<TCtxMeta> | null)[];
}

/** A sync/list contract violation, delivered only to the seller. */
export interface AccountSyncDiagnostic {
  readonly code:
    | 'ACCOUNT_SYNC_IDEMPOTENCY_VIOLATION'
    | 'ACCOUNT_SYNC_PAYMENT_TERMS_MISMATCH'
    | 'ACCOUNT_SYNC_BILLING_MISMATCH'
    | 'ACCOUNT_SYNC_LOOKUP_UNSUPPORTED'
    | 'ACCOUNT_BILLING_FIELDS_MISSING';
  readonly toolName: 'sync_accounts' | 'list_accounts';
  /** Original request index for sync; page index for list. */
  readonly index: number;
}

/**
 * Request context for tools that can omit an `account` field —
 * `preview_creative`, `list_creative_formats` (optional since rc.7), and
 * `provide_performance_feedback`. When omitted, the framework calls
 * `accounts.resolve(undefined, ctx)`, accepting a `null` return; if
 * `null`, `ctx.account` is undefined when the handler runs.
 *
 * Adopter handlers MUST handle the `undefined` case explicitly. Choose one of:
 *
 *   1. **Singleton fallback** — return a non-null synthetic `Account` from
 *      `accounts.resolve(undefined, ctx)` for the publisher-wide tenant
 *      (e.g., format catalog, performance feedback aggregation). Inside the
 *      handler, narrow with `if (!ctx.account) throw ...` once and treat
 *      `ctx.account` as defined for the rest.
 *   2. **Auth-derived lookup** — in `accounts.resolve(undefined, ctx)`, look
 *      up by `ctx.authInfo.clientId` (or whichever principal field your auth
 *      wires) and return the matching account.
 *   3. **Error out** — throw `AdcpError({ code: 'ACCOUNT_REQUIRED' })` from
 *      within the handler when `ctx.account == null` and the operation
 *      requires tenant scoping. The platform adapter does this automatically
 *      for its account-required operations.
 *
 * The narrowed type catches the mismatch at authorship time — adopters who
 * forget to handle `ctx.account === undefined` get a TS error, not a runtime
 * `Cannot read properties of undefined` deep in their upstream call. Same
 * shape as the `definePlatformWithCompliance` invariant: convert a runtime
 * gate into a compile-time one.
 *
 * @public
 */
// Inline type-import on `RequestContext` instead of a top-level
// `import type { RequestContext } from './context'` — `context.ts` already
// imports `Account` from this file, so a top-level import would form a
// circular type dependency.
export type NoAccountCtx<TCtxMeta = Record<string, unknown>> = Omit<
  import('./context').RequestContext<Account<TCtxMeta>>,
  'account'
> & {
  /**
   * Resolved account, OR `undefined` when the wire request didn't carry an
   * account ref AND `accounts.resolve(undefined, ctx)` returned null. Always
   * narrow before reading `ctx_metadata` / `id`.
   */
  account: Account<TCtxMeta> | undefined;
};

export interface AuthPrincipal {
  /** Stable identifier for the calling agent (e.g., `https://buyer.example.com/mcp`). */
  agent_url?: string;
  /** Token kind: API key, OAuth bearer, signed-request claim. */
  kind: 'api_key' | 'oauth' | 'signature' | 'public';
  /** Bearer token / API key value. Platform-side don't log this. */
  token?: string;
  /** Token expiry (ms since epoch). Set by `accounts.refreshToken` after a successful refresh. */
  expiresAt?: number;
  /** OAuth scopes / API-key principal name. */
  principal?: string;
  /** Additional claims (jwt sub, kid, etc.). */
  claims?: Record<string, unknown>;
}

/**
 * Account-reference model a seller declares on {@link AccountStore.resolution}.
 *
 * One spelling per model, deliberately. `'derived'` keeps its name even
 * though adcp#5062 calls the shape an *upstream-managed account-id
 * namespace*: `resolution` is SDK-local configuration, not a wire value, and
 * a second spelling would silently defeat every adopter comparison written
 * as `resolution === 'derived'` while inviting divergence from the Python
 * SDK. `'account-id-namespace'` is rejected for the additional reason that
 * it doesn't discriminate — under adcp#5062 both `'explicit'` and
 * `'derived'` are account-id namespaces.
 *
 * @public
 */
export type AccountResolutionMode = 'explicit' | 'implicit' | 'derived';

/**
 * Resolution mode with the documented default applied. Distinct from
 * {@link AccountResolutionMode} only in that it cannot be `undefined`.
 *
 * @public
 */
export type CanonicalAccountResolutionMode = AccountResolutionMode;

/**
 * Apply the documented `'explicit'` default to a declared resolution mode.
 *
 * Every framework read of `accounts.resolution` goes through this helper so
 * "omitted means explicit" is stated once rather than re-derived (usually
 * correctly, occasionally not) at each branch.
 *
 * @public
 */
export function normalizeAccountResolution(
  resolution: AccountResolutionMode | undefined
): CanonicalAccountResolutionMode {
  return isAccountResolutionMode(resolution) ? resolution : 'explicit';
}

/**
 * Runtime guard for the `resolution` union. Untyped JavaScript adopters can
 * put anything here, and "unrecognized" must not silently inherit another
 * mode's enforcement — `createAdcpServerFromPlatform` rejects unknown values
 * at construction, and {@link normalizeAccountResolution} falls back to the
 * documented `'explicit'` default if one ever reaches dispatch.
 *
 * @public
 */
export function isAccountResolutionMode(value: unknown): value is AccountResolutionMode {
  return value === 'explicit' || value === 'implicit' || value === 'derived';
}

export interface AccountStore<TCtxMeta = Record<string, unknown>> {
  /**
   * Convert sync contract violations to per-row failures. Default: diagnostics only.
   * This is post-write response validation, not a transaction or rollback.
   * For accept-or-reject guarantees, upsert must check these contracts before
   * committing too (createKeyedAccountStore does so for its own backend).
   */
  readonly strictIdempotency?: boolean;
  /** Server-side diagnostics; never includes credentials or account metadata. Async hooks are fire-and-forget, with failures isolated from dispatch. */
  readonly onDiagnostic?: (diagnostic: AccountSyncDiagnostic) => void;
  /**
   * How buyers reference accounts on this platform. Three onboarding models,
   * aligned with the account-reference taxonomy clarified upstream in
   * [adcp#5062](https://github.com/adcontextprotocol/adcp/pull/5062):
   *
   * | Mode | Roster owner | Discovery | Durable wire reference |
   * |---|---|---|---|
   * | `'explicit'` (default) | Seller (you) | none required — IDs issued out-of-band, or `list_accounts` when you wire it | `{ account_id }` or the `{ brand, operator }` natural key |
   * | `'implicit'` | Buyer-declared | `sync_accounts` | `{ brand, operator }` natural key |
   * | `'derived'` | Upstream platform you front | `list_accounts` (required) | `{ account_id }` |
   *
   * - `'explicit'` — a seller-owned account-id namespace. You issue the ids
   *   (Snap, Meta, GAM via Network/Company id, a publisher storefront table).
   *   The framework applies no reference-shape constraint: both union arms
   *   reach `accounts.resolve`.
   * - `'implicit'` — buyer-declared accounts. The buyer must `sync_accounts`
   *   first; subsequent requests resolve from the auth principal's pre-synced
   *   linkage (LinkedIn, some retail-media operators). Framework refuses
   *   inline `account_id` references for these platforms — emits
   *   `AdcpError('INVALID_REQUEST', { field: 'account.account_id' })` before
   *   reaching `accounts.resolve`. The brand+operator union arm is permitted
   *   (it is the durable key for this mode); only `account_id`-shaped
   *   references are rejected.
   * - `'derived'` — an **upstream-managed account-id namespace**. The agent
   *   fronts a platform that owns its own roster (Meta / Snap business
   *   accounts, AudioStack workspaces, a retail-media proxy). Roster size is
   *   an operational property of the upstream, not a different SDK pattern:
   *   N=1 and N=many adopters share one wire contract. The buyer calls
   *   `list_accounts` to discover ids, then passes `{ account_id }` on every
   *   account-scoped request. Framework refuses the brand+operator arm for
   *   these platforms — `AdcpError('INVALID_REQUEST', { field:
   *   'account.brand' })` with a `list_accounts` suggestion — because the
   *   natural key is not a durable reference into someone else's namespace.
   *   `accounts.list` is **required** (`createAdcpServerFromPlatform` throws
   *   `PlatformConfigError` without it); `accounts.resolve` MUST verify that
   *   a buyer-supplied `account_id` is one the caller's credential can
   *   actually reach. `createDerivedAccountStore` does both for you.
   *
   * **Changed in SDK 14 (breaking, adcp-client#1647).** `'derived'` used to
   * be documented as "single-tenant; no `account_id` on the wire" and the
   * framework refused inline `account_id` for it. That was inverted: it made
   * the mode unusable for the upstream-managed adopters it exists for, and
   * left buyers who called `list_accounts` with ids that every subsequent
   * call rejected. Agents that genuinely have no discoverable namespace and
   * hand out ids out-of-band belong in `'explicit'`.
   *
   * The mode keeps the name `'derived'` even though the spec calls the
   * shape an upstream-managed account-id namespace — see
   * {@link AccountResolutionMode} for why no alias is offered.
   *
   * Defaults to `'explicit'` when omitted.
   */
  readonly resolution?: AccountResolutionMode;

  /**
   * Resolve buyer's AccountReference into the platform's tenant model.
   *
   * `ref` is `undefined` when the wire request didn't carry an account
   * field — `provide_performance_feedback` and `list_creative_formats`
   * without its optional rc.7 account are canonical examples. Per
   * `resolution` mode:
   * - `'derived'`: return the account the credential can reach when exactly
   *   one is reachable (the singleton shortcut); return `null` when the
   *   credential can reach several and the buyer named none — ambiguity is
   *   not a default.
   * - `'implicit'`: look up the account from the auth principal.
   * - `'explicit'` (default): no account is available; either throw
   *   `AccountNotFoundError` to signal "tool requires account" OR return
   *   a synthetic singleton if the tool legitimately doesn't need
   *   tenant scoping (e.g., publisher-wide format catalog from
   *   `list_creative_formats`).
   *
   * **`'derived'` resolvers MUST verify the reference (tenant isolation).**
   * A buyer-supplied `account_id` on an upstream-managed namespace is an
   * untrusted claim: resolve it against the set the *caller's credential*
   * can reach and return `null` on any miss. A resolver that ignores `ref`
   * and returns a fixed account hands caller A's request to caller B's
   * tenant the moment the deployment grows past one account. Prefer
   * `createDerivedAccountStore`, which performs the check itself.
   *
   * ```ts
   * // 'derived' — verified lookup, fail closed.
   * resolve: async (ref, ctx) => {
   *   const reachable = await upstream.accountsFor(ctx?.authInfo);  // credential-scoped
   *   const id = refAccountId(ref);
   *   if (id !== undefined) return reachable.find(a => a.id === id) ?? null;
   *   return reachable.length === 1 ? reachable[0] : null;
   * },
   * ```
   *
   * `ctx.authInfo` is the caller's authenticated principal (when
   * `serve({ authenticate })` is wired). Adapters fronting an upstream
   * platform API (Snap, Meta, retail-media) translate auth to tenant ID:
   *
   * ```ts
   * resolve: async (ref, ctx) => {
   *   if (ref?.account_id) return await this.db.findById(ref.account_id);
   *   const cred = ctx?.authInfo?.credential;
   *   const clientKey = cred?.kind === 'oauth' ? cred.client_id
   *     : cred?.kind === 'api_key' ? cred.key_id
   *     : undefined;
   *   const platformAcct = clientKey ? await myUpstream.findByClientKey(clientKey) : null;
   *   return platformAcct ? this.toAccount(platformAcct) : null;
   * }
   * ```
   *
   * Three failure shapes:
   * - **No buyer reference and no auth-derived selection**: return `null`.
   *   Account-required operations emit correctable `ACCOUNT_REQUIRED`; truly
   *   publisher-wide operations may continue without `ctx.account`.
   * - **Unknown / cross-tenant buyer reference**: return `null` (canonical) — OR
   *   throw `AccountNotFoundError` if your codebase already throws a
   *   not-found exception class. Framework emits the spec's fixed
   *   `ACCOUNT_NOT_FOUND` envelope either way. The buyer learns no detail
   *   beyond "not found" — guarding against principal-enumeration.
   * - **Transient upstream failure** (DB outage, identity-provider 5xx):
   *   throw a generic exception. Framework maps to `SERVICE_UNAVAILABLE`
   *   so the buyer can retry.
   */
  resolve(ref: AccountReference | undefined, ctx?: ResolveContext): Promise<Account<TCtxMeta> | null>;

  /**
   * sync_accounts API surface. Framework normalizes the wire request; platform
   * upserts and returns per-account result rows. `throw new AdcpError(...)`
   * for buyer-facing rejection.
   *
   * **`'derived'` platforms may still wire this.** Natural-key provisioning
   * (`{ brand, operator, billing }` at the entry root) is out of scope for an
   * upstream-managed account-id namespace — the framework fails those entries
   * per-row with `UNSUPPORTED_PROVISIONING` before calling `upsert`, per
   * adcp#5062. Settings-update entries keyed by `account: { account_id }`
   * pass through, so adopters whose upstream exposes account-settings writes
   * keep that surface.
   *
   * For `'derived'`, the framework additionally resolves each surviving
   * entry's `account_id` against what the caller's credential can reach and
   * fails the operation with `ACCOUNT_NOT_FOUND` before any write when one
   * doesn't — `sync_accounts` is otherwise the one account-scoped surface
   * whose reference never passes through `accounts.resolve`. That is a floor,
   * not a substitute for your own authorization: keep any per-entry gate you
   * already run, and note the framework performs no such check for
   * `'explicit'` / `'implicit'`, where the entry key is buyer-declared.
   *
   * **Echo the selected release's identity anchor.** AdCP 3.2+ settings-update
   * rows carry `account` instead of flat `brand` + `operator`; provisioning
   * rows carry the natural key. Older releases require `brand` + `operator`
   * on every row. Failed 3.2+ rows may omit an unknown lifecycle `status`.
   *
   * In AdCP 3.1 beta, adopters that need settings-update entries with
   * `notification_configs[]` can read the full wire body from `ctx.input`
   * or supply a top-level `accounts.syncAccounts` handler.
   *
   * **Optional.** Stateless platforms (creative-template, signal-marketplace
   * proxies) that don't manage account lifecycle can omit this; framework
   * surfaces `UNSUPPORTED_FEATURE` to buyers calling `sync_accounts`.
   *
   * `ctx.authInfo` carries the caller's authenticated principal (when
   * `serve({ authenticate })` is wired); `ctx.agent` carries the resolved
   * `BuyerAgent` record (when an `agentRegistry` is configured). Adopters
   * implementing principal-keyed gates (e.g., per-buyer-agent
   * `BILLING_NOT_PERMITTED_FOR_AGENT` on the spec's billing surfaces) read
   * the principal here — same threading as `accounts.resolve`.
   *
   * **Prefer `ctx.agent` over `ctx.authInfo.credential` for commercial-
   * relationship decisions.** `ctx.agent` is the registry-resolved durable
   * identity (status, billing capabilities, default account terms);
   * `ctx.authInfo.credential` is the raw transport-level credential. For
   * billing gates the registry-resolved identity is canonical. Use
   * `credential` only for transport-level branching (e.g., reading the
   * verified `agent_url` from `credential.kind === 'http_sig'` when
   * `agentRegistry` is not configured).
   */
  upsert?(refs: AccountReference[], ctx?: AccountUpsertContext<TCtxMeta>): Promise<SyncAccountsHandlerResult>;

  /**
   * sync_governance API surface. Buyers register governance agent endpoints
   * per-account; the seller persists the binding and consults the agents
   * during media buy lifecycle events via `check_governance`.
   *
   * **Optional.** Adopters that don't model buyer-supplied governance agents
   * (most direct sellers) leave this unimplemented and the framework returns
   * `UNSUPPORTED_FEATURE`.
   *
   * `entries` is the wire request's `accounts[]` — each entry pairs an
   * `AccountReference` with its `governance_agents[]`. The framework has
   * already deduped on `idempotency_key` and stripped wire metadata
   * (`adcp_major_version`, `context`, `ext`) before invoking this method.
   *
   * **Replace semantics, per spec.** Each call REPLACES the previously
   * synced governance agents for the referenced account. An entry whose
   * `governance_agents` is empty clears the binding for that account.
   *
   * **Write-only credentials.** Each `governance_agents[i].authentication.credentials`
   * is the bearer the seller presents to that governance agent on outbound
   * `check_governance` calls. Persist them — silently dropping ships
   * unauthenticated requests once cross-agent calls are wired. The framework
   * strips `authentication` from each `governance_agents[i]` of every row
   * before serialization (`toWireSyncGovernanceRow`), so credentials never
   * reach the response wire OR the idempotency replay cache, even if an
   * adopter returns a loosely-typed row that spreads the input. Do not rely
   * on TypeScript narrowing alone — the strip is enforced at the dispatcher.
   *
   * For `'derived'` platforms the framework resolves each entry's
   * `account_id` against the caller's reachable set first and fails that row
   * with `ACCOUNT_NOT_FOUND` when it doesn't resolve (natural-key references
   * fail with `INVALID_REQUEST`), so entries reaching this method are
   * credential-verified. That floor does not exist for `'explicit'` /
   * `'implicit'`, where the entry key is buyer-declared.
   *
   * `ctx.authInfo` and `ctx.agent` carry the caller's principal — same
   * threading as `upsert`. Adopters MUST gate per-entry persistence by the
   * caller's tenant: each entry's `account.operator` (or `account_id`) must
   * map to the same tenant the auth principal authorizes; otherwise return a
   * `'failed'` row carrying `errors: [{code: 'PERMISSION_DENIED', ...}]` for
   * that entry. (Operation-level rejection — `throw new AdcpError(...)` —
   * fails the whole batch, which is the wrong shape when a single entry
   * fails the gate.)
   */
  syncGovernance?(
    entries: SyncGovernanceRequest['accounts'],
    ctx?: ResolveContext
  ): Promise<SyncGovernanceHandlerResult>;

  /**
   * list_accounts API surface. Framework wraps with cursor envelope.
   *
   * **Optional for `'explicit'` / `'implicit'`.** Same rationale as `upsert`
   * — stateless platforms can omit.
   *
   * **Required for `'derived'`.** It is the discovery contract for an
   * upstream-managed namespace: without it a buyer has no way to learn the
   * `account_id` that every account-scoped call must carry.
   * `createAdcpServerFromPlatform` throws `PlatformConfigError` when a
   * `'derived'` store omits it. Credential-bound singletons still expose it
   * (one row) so buyer SDKs can auto-select — per adcp#5062, sellers SHOULD
   * return the singleton rather than omit the tool. If your ids are only ever
   * issued out-of-band and there is nothing to enumerate, you are an
   * `'explicit'` seller-defined namespace, not `'derived'`.
   *
   * Implementations MUST scope the page to what the caller's credential can
   * reach — this is the enumeration boundary for the whole namespace — and
   * own filtering and paging: the framework passes `request` through
   * verbatim and only projects the `pagination` envelope from the returned
   * `CursorPage`. (`createDerivedAccountStore` and `createRosterAccountStore`
   * handle that for you.)
   *
   * `ctx.authInfo` and `ctx.agent` carry the caller's principal — adopters
   * scope the listing per-principal (e.g., return only accounts visible to
   * the calling buyer agent) without re-deriving identity from the request.
   */
  list?(request: ListAccountsRequest, ctx?: ResolveContext): Promise<ListAccountsHandlerResult<TCtxMeta>>;

  /**
   * The caller's account requests on `list_accounts` (AdCP 3.3 experimental `account.requests`).
   * Called only when the buyer asks for them, with `include_requests`, `request_ids` or
   * `requests_pagination`; the framework returns `items` as `account_requests[]` and projects
   * `account_requests_pagination` from `nextCursor` / `totalCount`. The accounts page is unaffected.
   *
   * Implementations MUST return only the caller's own requests (identify the caller from
   * `ctx.authInfo` / `ctx.agent`, as for `list`): every open request (`in_review`, `ambiguous`) plus
   * requests that changed state in the last 30 days, newest `updated_at` first, at most 100 per page.
   * With `request.request_ids`, return only those, omitting unknown IDs and other callers' IDs
   * silently. Page from `request.requests_pagination.cursor`.
   *
   * This is how buyers poll a pending request (`client.accounts.refresh()`). Pair it with
   * `opts.accounts.requestAccount`; requires {@link list}.
   */
  listRequests?(request: ListAccountsRequest, ctx?: ResolveContext): Promise<ListAccountRequestsHandlerResult>;

  /**
   * list_account_changes API surface. Returns a durable feed page whose
   * cursor remains bound to the authenticated principal, account, and
   * normalized filters. The framework resolves the request account before
   * calling this method; adopters must additionally bind and validate opaque
   * cursors against the caller identity carried by `ctx`.
   *
   * **Optional.** Platforms without a durable change feed leave this
   * unimplemented and do not advertise `list_account_changes`.
   */
  listChanges?(
    request: ListAccountChangesRequest,
    ctx: AccountToolContext<TCtxMeta>
  ): Promise<ListAccountChangesHandlerResult>;

  /**
   * report_usage API surface. Operator-billed platforms accept usage rows
   * (often impressions / spend by media_buy + period) for billing
   * reconciliation. Optional — adopters that don't run billing through the
   * agent leave this unimplemented and the framework returns
   * UNSUPPORTED_FEATURE.
   *
   * Idempotent on `(account, period_start, period_end, line_item_id)` —
   * platform must dedupe replays under the framework's idempotency key.
   *
   * `ctx.authInfo` carries the caller's OAuth principal (when
   * `serve({ authenticate })` is wired); `ctx.agent` carries the resolved
   * `BuyerAgent` record (when an `agentRegistry` is configured). Platforms
   * fronting an upstream billing API (Snap, Meta, retail-media) use them
   * to authorize the usage post against the principal's tenant — same
   * pattern as `accounts.resolve`. Prefer `ctx.agent` for principal-keyed
   * commercial gates; see `upsert?` for the rationale.
   */
  reportUsage?(req: ReportUsageRequest, ctx?: ResolveContext): Promise<ReportUsageHandlerResult>;

  /**
   * get_account_financials API surface. Operator-billed platforms expose
   * spend / credit / payment status per the wire shape. Optional — agent-
   * billed platforms (where the buyer settles directly with the publisher)
   * leave this unimplemented.
   *
   * Read tool — no idempotency requirement. Throw `AdcpError` for buyer-
   * fixable rejection (`'PERMISSION_DENIED'` if the principal can't see
   * financials for the requested account).
   *
   * `ctx.account` is the resolved `Account<TCtxMeta>` (framework calls
   * `accounts.resolve(req.account)` first and threads the result in).
   * Adopters fronting an upstream platform read tokens / upstream IDs from
   * `ctx.account.ctx_metadata` without re-resolving.
   *
   * `ctx.authInfo` carries the caller's OAuth principal (when
   * `serve({ authenticate })` is wired); `ctx.agent` carries the resolved
   * `BuyerAgent` record (when an `agentRegistry` is configured). Platforms
   * that guard financials per-principal use them to authorize the read —
   * same pattern as `accounts.resolve`. Prefer `ctx.agent` for principal-
   * keyed commercial gates; see `upsert?` for the rationale.
   */
  getAccountFinancials?(
    req: GetAccountFinancialsRequest,
    ctx: AccountToolContext<TCtxMeta>
  ): Promise<GetAccountFinancialsHandlerResult>;

  /**
   * Mid-request token refresh hook. Optional. Called by the framework when
   * a platform method throws a refreshable token-auth code (`AUTH_REQUIRED`
   * for legacy compatibility or `AUTH_MISSING` for an AdCP 3.1-native
   * missing request credential) AND `refreshToken` is defined — the
   * framework refreshes via this hook, mutates or creates `account.authInfo`
   * with the returned token, and retries the failing platform method exactly
   * once.
   *
   * The reason string lets adopters distinguish trigger conditions:
   *   - `'auth_required'` — platform method threw refreshable auth in flight.
   *
   * Treat as an open string union: future values may be added. Adopters
   * SHOULD switch exhaustively (`default: throw`) so behavior drift on
   * minor SDK bumps fails loud rather than silently no-oping.
   *
   * **In-flight only.** The refreshed token is scoped to the current
   * request — the framework does NOT echo it back to the buyer. Use this
   * for adapters that front an upstream platform API (Snap, Meta,
   * retail-media OAuth flows) where the SDK caches an upstream token
   * server-side and the buyer's auth-to-this-agent is separate.
   *
   * **Account-object identity contract.** The framework mutates a
   * request-local Account clone before retrying, creating an OAuth-shaped
   * auth principal if the resolver omitted one. The resolver-returned object
   * is not written back. Adopters should still avoid caching secret-bearing
   * `Account.authInfo` objects across unrelated callers, but SDK refresh
   * retry does not mutate a cached resolver object in place.
   *
   * **Concurrency.** `refreshToken` MUST be safe under concurrent
   * invocation on the same account — two parallel in-flight calls hitting
   * refreshable auth at once will both call this hook. Adopters whose
   * upstream provider rate-limits refresh should coalesce internally
   * (e.g., a per-account in-flight refresh promise). The framework does
   * not coalesce.
   *
   * **Failure surfaces correctable AUTH_REQUIRED.** If `refreshToken`
   * itself throws, the framework projects to `AUTH_REQUIRED` with
   * `recovery: 'correctable'` and a fixed message (the inner exception
   * text is NOT echoed on the wire — refresh failures routinely include
   * upstream details that should not cross the trust boundary). Log inner
   * details server-side. Don't use SERVICE_UNAVAILABLE — refresh failure
   * means the upstream authorization is gone, not that the service is
   * transiently down.
   *
   * **Expiry timestamp** (`expiresAt`, ms since epoch) is optional. When
   * returned, the framework writes it to `account.authInfo.expiresAt` so
   * adopters reading the resolved Account can branch on it (proactive
   * refresh is not yet wired; reactive-only in v6.x).
   */
  refreshToken?(account: Account<TCtxMeta>, reason: 'auth_required'): Promise<{ token: string; expiresAt?: number }>;
}

/**
 * Optional throw-class for `AccountStore.resolve` not-found signaling. Returning
 * `null` from `resolve` is canonical and equivalent; throw this only if your
 * codebase already throws a typed not-found exception elsewhere.
 *
 * **Throwable only from `AccountStore.resolve()`.** Throwing it from a
 * specialism method (`createMediaBuy`, `getProducts`, etc.) bypasses the
 * framework's not-found mapping and surfaces as `SERVICE_UNAVAILABLE`.
 *
 * The constructor's `message` is for server-side operator diagnostics only.
 * The framework emits a fixed `ACCOUNT_NOT_FOUND` envelope regardless; the
 * message never reaches the buyer. Operator-side log pipelines may aggregate
 * this string, so MUST NOT include caller-supplied identifiers (echoed account
 * refs, request args) — those leak across operator / buyer trust boundaries.
 *
 * Use ONLY for the narrow not-found case. Upstream-API outages, misconfigured
 * env vars, and schema-validation failures should propagate as generic
 * exceptions and surface to the buyer as `SERVICE_UNAVAILABLE`.
 */
export class AccountNotFoundError extends Error {
  readonly name = 'AccountNotFoundError' as const;
  constructor(message = 'Account not found') {
    super(message);
  }
}

/**
 * @deprecated Use the wire-accurate `ListAccountsRequest` type. Retained as
 * an alias so existing imports keep compiling.
 */
export type AccountFilter = ListAccountsRequest;

/**
 * Per-account result row returned by an adopter's `accounts.upsert`
 * implementation. Maps to one element of the wire `sync_accounts` response's
 * `accounts[]` array.
 *
 * Carries the same optional commercial / lifecycle fields as the wire shape
 * so adopters can echo `setup` (for `pending_approval` accounts), `billing`,
 * `billing_entity`, `payment_terms`, caller-specific `authorization`, etc. on creation. The framework
 * projects these through `toWireSyncAccountRow` before emit, applying the
 * same `billing_entity.bank` strip as `toWireAccount` (write-only contract).
 *
 * **MUST NOT carry `authInfo` or other auth-derived fields.** This shape is
 * emitted on the `sync_accounts` response wire. The framework's projector
 * does not read `authInfo`, but adopters MUST NOT add an `authInfo` key on
 * returned rows — same MUST-NOT-LEAK rule the framework enforces on
 * `Account.authInfo`.
 */
interface SyncAccountsResultFields extends AccountRequestResultFields {
  account_id?: string;
  /** Current canonical operator unit, distinct from the seller account ID. */
  operator_unit?: SyncAccountsRow['operator_unit'];
  /** Current persisted account revision, including during a dry-run preview. */
  revision?: SyncAccountsRow['revision'];
  /** Pending or rejected desired identity; canonical fields remain unchanged. */
  identity_change?: SyncAccountsRow['identity_change'];
  /** Non-persisted evaluation of an identity change requested in a dry run. */
  identity_change_preview?: SyncAccountsRow['identity_change_preview'];
  currency?: SyncAccountsRow['currency'];
  timezone?: SyncAccountsRow['timezone'];
  /** Human-readable account name assigned by the seller. */
  name?: string;
  /** Invoiced-to party. Echoes the request's `billing` after seller acceptance. */
  billing?: BillingParty;
  /** Business entity invoiced. `bank` is stripped on emit (write-only). */
  billing_entity?: BusinessEntity;
  /** Request-only staging data. The entire field MUST NOT appear in responses. */
  destination_billing_entity?: never;
  account_scope?: AccountScope;
  /** Setup payload for `pending_approval` accounts (URL/message/expiry). */
  setup?: WireAccount['setup'];
  rate_card?: string;
  payment_terms?: PaymentTerms;
  credit_limit?: WireAccount['credit_limit'];
  /** Applied account-level webhook subscriptions; credentials are stripped on emit. */
  notification_configs?: NotificationConfig[];
  /**
   * Resolved, secret-free durable reporting delivery configuration states.
   * The seller returns these after validating the declaration, including for
   * dry-run previews. This is state projection only, not ledger behavior.
   */
  reporting_delivery_configs?: ReportingDeliveryConfigurationState[];
  /**
   * Caller-specific authorization metadata for this synced account, including
   * downstream grants such as advertiser-account access plus publisher
   * identity/post authorization.
   */
  authorization?: AccountAuthorization;
  errors?: SyncAccountError[];
  warnings?: string[];
  sandbox?: boolean;
}

/**
 * Provisioning results use the natural key; 3.2+ settings-update results use
 * account instead. Only failed results can omit an unknown lifecycle status.
 */
export type SyncAccountsResultRow = SyncAccountsResultFields &
  (
    | { account: NonNullable<SyncAccountsRow['account']>; brand?: never; operator?: never }
    | { account?: never; brand: BrandReference; operator: string }
  ) &
  (
    | { action: 'failed'; status?: AdcpAccountStatus }
    | { action: 'created' | 'updated' | 'unchanged'; status: AdcpAccountStatus }
  );

const SYNC_ACCOUNT_PASSTHROUGH_KEYS = [
  'account_id',
  'brand',
  'operator',
  'revision',
  'currency',
  'timezone',
  'name',
  'action',
  'status',
  'billing',
  'account_scope',
  'setup',
  'rate_card',
  'payment_terms',
  'credit_limit',
  'errors',
  'warnings',
  'sandbox',
] as const satisfies readonly (keyof SyncAccountsRow)[];

type ProjectedSyncAccountKey =
  | (typeof ACCOUNT_REQUEST_RESULT_KEYS)[number]
  | 'account'
  | 'operator_unit'
  | 'identity_change'
  | 'identity_change_preview'
  | 'billing_entity'
  | 'notification_configs'
  | 'reporting_delivery_configs'
  | 'authorization';
type ForbiddenSyncAccountKey = 'destination_billing_entity';

// New wire fields must have both a framework representation and an emission policy.
type MissingSyncAccountsResultKey = Exclude<keyof SyncAccountsRow, keyof SyncAccountsResultRow>;
const SYNC_ACCOUNTS_RESULT_KEY_COVERAGE: Record<MissingSyncAccountsResultKey, never> = {};
void SYNC_ACCOUNTS_RESULT_KEY_COVERAGE;
type MissingSyncAccountsProjectionKey = Exclude<
  keyof SyncAccountsRow,
  (typeof SYNC_ACCOUNT_PASSTHROUGH_KEYS)[number] | ProjectedSyncAccountKey | ForbiddenSyncAccountKey
>;
const SYNC_ACCOUNTS_PROJECTION_KEY_COVERAGE: Record<MissingSyncAccountsProjectionKey, never> = {};
void SYNC_ACCOUNTS_PROJECTION_KEY_COVERAGE;

export type AdcpAccountStatus =
  | 'active'
  | 'pending_approval'
  | 'rejected'
  | 'payment_required'
  | 'suspended'
  | 'closed';

// ---------------------------------------------------------------------------
// Wire projection — strip framework-internal fields before emit
// ---------------------------------------------------------------------------

/**
 * Project a framework `Account<TCtxMeta>` to the wire `Account` shape.
 *
 * Strips `ctx_metadata` and `authInfo` (framework-internal); renames `id` →
 * `account_id`; passes through wire-shaped fields. Strips
 * `billing_entity.bank` per the schema's write-only constraint — bank
 * coordinates flow buyer→seller in `sync_accounts` requests but MUST NOT
 * appear in any response payload.
 *
 * Used by the framework when emitting `list_accounts` and other wire
 * responses that include account data. Adopters never call this directly —
 * they return `Account<TCtxMeta>` from `accounts.resolve` / `accounts.list`
 * and the framework projects.
 */
export function toWireAccount<TCtxMeta>(account: Account<TCtxMeta>): WireAccount {
  const wire: WireAccount = {
    account_id: account.id,
    name: account.name,
    status: account.status,
  };
  if (account.brand !== undefined) wire.brand = account.brand;
  if (account.operator !== undefined) wire.operator = account.operator;
  if (account.timezone !== undefined) wire.timezone = account.timezone;
  if (account.revision !== undefined) wire.revision = account.revision;
  if (account.advertiser !== undefined) wire.advertiser = account.advertiser;
  if (account.billing_proxy !== undefined) wire.billing_proxy = account.billing_proxy;
  if (account.billing !== undefined) {
    // Wire `Account.billing: 'operator' | 'agent' | 'advertiser'` is the
    // invoiced-to party. Internal `billing.invoicedTo` collapses string +
    // BrandReference; a BrandReference indicates a third-party advertiser
    // (Amazon DSP-shaped flow), which projects to `'advertiser'`.
    const t = account.billing.invoicedTo;
    wire.billing = typeof t === 'string' ? t : 'advertiser';
  }
  const projectedEntity = projectBillingEntity(account.billing_entity);
  if (projectedEntity !== undefined) wire.billing_entity = projectedEntity;
  if (account.rate_card !== undefined) wire.rate_card = account.rate_card;
  if (account.payment_terms !== undefined) wire.payment_terms = account.payment_terms;
  if (account.credit_limit !== undefined) wire.credit_limit = account.credit_limit;
  if (account.setup !== undefined) wire.setup = account.setup;
  if (account.account_scope !== undefined) wire.account_scope = account.account_scope;
  if (account.governance_agents !== undefined && account.governance_agents.length > 0) {
    if (account.governance_agents.length !== 1) {
      throw new Error('Account.governance_agents must contain exactly one agent when present');
    }
    wire.governance_agents = [projectGovernanceAgent(account.governance_agents[0]!)];
  }
  copyGovernanceAgent(account, wire);
  if (account.reporting_bucket !== undefined) wire.reporting_bucket = account.reporting_bucket;
  if (account.reporting_delivery_configs !== undefined) {
    (
      wire as unknown as { reporting_delivery_configs?: ReportingDeliveryConfigurationState[] }
    ).reporting_delivery_configs = projectReportingDeliveryConfigStates(account.reporting_delivery_configs);
  }
  if (account.notification_configs !== undefined) {
    (wire as unknown as { notification_configs?: WireNotificationConfig[] }).notification_configs =
      account.notification_configs.map(projectNotificationConfig);
  }
  if (account.authorization !== undefined) {
    (wire as WireAccount & { authorization?: AccountAuthorization }).authorization = projectAccountAuthorization(
      account.authorization
    );
  }
  if (account.sandbox !== undefined) wire.sandbox = account.sandbox;
  if (account.ext !== undefined) wire.ext = account.ext;
  return wire;
}

function projectAccountAuthorization(authorization: AccountAuthorization): AccountAuthorization {
  const projected: AccountAuthorization = {
    allowed_tasks: [...authorization.allowed_tasks],
  };
  if (authorization.field_scopes !== undefined) {
    projected.field_scopes = Object.fromEntries(
      Object.entries(authorization.field_scopes)
        .filter((entry): entry is [string, string[]] => Array.isArray(entry[1]))
        .map(([task, fields]) => [task, [...fields]])
    );
  }
  if (authorization.scope_name !== undefined) projected.scope_name = authorization.scope_name;
  if (authorization.read_only !== undefined) projected.read_only = authorization.read_only;
  if (authorization.authorized_at !== undefined) projected.authorized_at = authorization.authorized_at;
  if (authorization.regranted_at !== undefined) projected.regranted_at = authorization.regranted_at;
  return projected;
}

/**
 * The tasks a wind-down grant keeps: reconciliation only. A principal holding them can still read
 * `get_reporting_status` (so its reporting subscriptions keep covering the account and it keeps
 * receiving final revisions and adjustments), file `sync_reporting_receipts`, and report
 * `sync_reporting_status`, and nothing else.
 *
 * @experimental Reporting subscriptions (`media_buy.reporting_subscriptions`, AdCP 3.3).
 */
export const REPORTING_WIND_DOWN_TASKS = Object.freeze([
  'get_reporting_status',
  'sync_reporting_receipts',
  'sync_reporting_status',
] as const);

/**
 * A reduced grant that lets a principal finish reconciling an account after the relationship ends,
 * for example after an agency change. Use it instead of revoking.
 *
 * Revocation means no access at all (adcp#8607): once a grant ends, the account is unknown to every
 * task, `sync_reporting_receipts` and `sync_reporting_status` included, and its reporting
 * subscriptions stop covering it. Revoke only for fraud or a compromise. To end a relationship,
 * replace the account's `authorization` with this grant: `allowed_tasks` is
 * {@link REPORTING_WIND_DOWN_TASKS} and `read_only` is `false`, because receipts and statuses are
 * writes. Coverage continues while the grant lists `get_reporting_status`.
 *
 * Pass the grant being wound down to keep its `authorized_at` and `regranted_at`: a reduced grant
 * continues the current authorization chain, so neither moves. Its `field_scopes` and
 * `scope_name` describe the old task set and are dropped.
 *
 * ```ts
 * account.authorization = windDownGrant(account.authorization);
 * ```
 *
 * @experimental Reporting subscriptions (`media_buy.reporting_subscriptions`, AdCP 3.3).
 */
export function windDownGrant(
  current?: Pick<AccountAuthorization, 'authorized_at' | 'regranted_at'>
): AccountAuthorization {
  return {
    allowed_tasks: [...REPORTING_WIND_DOWN_TASKS],
    read_only: false,
    ...(current?.authorized_at !== undefined ? { authorized_at: current.authorized_at } : {}),
    ...(current?.regranted_at !== undefined ? { regranted_at: current.regranted_at } : {}),
  };
}

export type WireSyncAccountRow = SyncAccountsSuccess['accounts'][number];

/**
 * Project an adopter `SyncAccountsResultRow` to the wire shape returned by
 * `sync_accounts`. Applies the same `billing_entity.bank` strip as
 * `toWireAccount` — the wire schema marks bank coordinates write-only on
 * EVERY response, not just `list_accounts`. Adopters returning a row that
 * spreads a DB record carrying `bank` (e.g.,
 * `{ ...db.findByBrand(r.brand), action: 'updated' }`) have it stripped
 * before emit.
 *
 * Used by the framework when emitting `sync_accounts` responses. Adopters
 * never call this directly — they return `SyncAccountsResultRow[]` from
 * `accounts.upsert` and the framework projects.
 */
export function toWireSyncAccountRow(row: SyncAccountsResultRow): WireSyncAccountRow {
  const identity = projectAccountResponseIdentityFields(row);
  const wire: WireSyncAccountRow = {
    action: row.action,
    ...identity,
  };
  // destination_billing_entity is deliberately excluded in its entirety, not
  // projected as a BusinessEntity: the response schema forbids its presence.
  const source: WireSyncAccountRow = row;
  function copyField<Key extends (typeof SYNC_ACCOUNT_PASSTHROUGH_KEYS)[number]>(key: Key): void {
    const value = source[key];
    if (value !== undefined) wire[key] = value;
  }
  for (const key of SYNC_ACCOUNT_PASSTHROUGH_KEYS) copyField(key);
  const projectedEntity = projectBillingEntity(row.billing_entity);
  if (projectedEntity !== undefined) wire.billing_entity = projectedEntity;
  if (row.notification_configs !== undefined) {
    (wire as unknown as { notification_configs?: WireNotificationConfig[] }).notification_configs =
      row.notification_configs.map(projectNotificationConfig);
  }
  if (row.reporting_delivery_configs !== undefined) {
    (
      wire as unknown as { reporting_delivery_configs?: ReportingDeliveryConfigurationState[] }
    ).reporting_delivery_configs = projectReportingDeliveryConfigStates(row.reporting_delivery_configs);
  }
  if (row.authorization !== undefined) {
    (wire as WireSyncAccountRow & { authorization?: AccountAuthorization }).authorization = projectAccountAuthorization(
      row.authorization
    );
  }
  Object.assign(wire, projectAccountRequestResultFields(row));
  return wire;
}

/**
 * `authentication.credentials` is write-only and always stripped.
 * `core/notification-config.json` and its `authentication` were closed up to
 * AdCP 3.3.0-beta.5 and are open from 3.3.0-beta.6
 * (adcontextprotocol/adcp#8866). A retained secret or SDK-internal member is
 * therefore refused, and any other undeclared member is dropped, so the record
 * every account principal can read carries declared members only.
 */
function projectNotificationConfig(config: NotificationConfig): WireNotificationConfig {
  const { authentication, ...rest } = config;
  let wire: WireNotificationConfig = rest;
  if (authentication) {
    const { credentials: _credentials, ...authenticationWithoutCredentials } = authentication;
    wire = { ...rest, authentication: authenticationWithoutCredentials };
  }
  if (exceedsJsonDepth(wire))
    throw new Error('notification_configs contains a config that exceeds the maximum JSON depth');
  const snapshot = structuredClone(wire);
  if (retainsNonResponseAccountMember(snapshot)) {
    throw new Error('notification_configs contains a config that retains credential or internal fields');
  }
  return projectToDeclaredMembers('core/notification-config.json', snapshot).value;
}

export type WireSyncGovernanceRow = SyncGovernanceSuccess['accounts'][number];

/**
 * Project a `sync_governance` response row to the wire shape, stripping
 * any fields the buyer is NOT entitled to receive. Critically: each
 * `governance_agents[i]` is reduced to `{url, categories?}` only — the
 * spec marks `authentication.credentials` write-only (the buyer sends
 * the bearer; the seller persists it for outbound `check_governance`
 * calls but MUST NOT echo it back). The natural `{ ...entry.governance_agents[i] }`
 * echo idiom would compile silently against the typed return shape and
 * ship credentials over the wire AND into the idempotency replay cache,
 * arming the buyer (and any subsequent caller hitting the same key) to
 * impersonate the seller against the governance agent.
 *
 * Defense-in-depth: this dispatcher-level strip runs even if an adopter
 * returns a loosely-typed row, and even if a future codegen change
 * loosens the response Zod schema's `.passthrough()` for governance
 * agents.
 */
export function toWireSyncGovernanceRow(row: WireSyncGovernanceRow): WireSyncGovernanceRow {
  const wire: WireSyncGovernanceRow = {
    account: row.account,
    status: row.status,
  };
  if (row.governance_agents !== undefined) {
    // AdCP 3.1.0-beta.2 removed `categories` from the governance_agents
    // wire shape. The schema is now `{ url }` only; per-agent category
    // signaling moved out of band. The projection still strips
    // authentication.credentials (write-only) by only naming `url`.
    wire.governance_agents = row.governance_agents.map(a => ({ url: a.url }));
  }
  copyGovernanceAgent(row, wire);
  if (row.errors !== undefined) wire.errors = row.errors;
  return wire;
}

/**
 * Strip `BusinessEntity.bank` per the schema's write-only constraint, and
 * skip emission entirely when nothing else is populated. Bank-only inputs
 * project to `undefined`, signaling the caller to omit `billing_entity`
 * rather than emit an empty object that would fail `legal_name` validation.
 *
 * Destructure-and-rest excludes `bank` regardless of source shape: own
 * non-enumerable, getter, prototype-chain, and Proxy-backed bank fields
 * are all excluded by the ES rest-spread evaluation order
 * (`CopyDataProperties` walks own-enumerable keys and skips the
 * destructured names).
 */
function projectBillingEntity(entity: BusinessEntity | undefined): BusinessEntity | undefined {
  if (entity === undefined) return undefined;
  const { bank: _bank, ...rest } = entity;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

type WireGovernanceAgent = NonNullable<WireAccount['governance_agents']>[number];

/**
 * Project a governance-agent element to the wire shape, dropping any keys
 * the wire schema doesn't model. The schema notes that authentication
 * credentials are write-only and not included in responses; AdCP 3.1.0-beta.2
 * also removed `categories` from the wire shape. The current shape is
 * `{ url }` only — TS is erased at runtime so adopters using JS or `as any`
 * could otherwise smuggle a `credentials` or `categories` field straight
 * to the wire. Explicit projection closes that gap.
 */
function projectGovernanceAgent(agent: WireGovernanceAgent): WireGovernanceAgent {
  return { url: agent.url };
}

/**
 * Carry the AdCP 4.0 `governance_agent` object over as its `url`, the form the
 * 3.x array items above already have. The generated types predate the object.
 */
function copyGovernanceAgent(source: object, wire: object): void {
  const agent = (source as { governance_agent?: unknown }).governance_agent;
  if (agent == null) return;
  (wire as { governance_agent?: unknown }).governance_agent = toResponseGovernanceAgent(agent);
}

// ---------------------------------------------------------------------------
// AccountReference helpers
// ---------------------------------------------------------------------------

/**
 * Extract `account_id` from an `AccountReference` discriminated union without
 * casting. Returns `undefined` when `ref` is absent or the union arm doesn't
 * carry an `account_id` (e.g., `{ brand, operator }` or sandbox variants).
 *
 * Typical use in `accounts.resolve` implementations:
 *
 * ```ts
 * resolve: async (ref, ctx) => {
 *   const id = refAccountId(ref);
 *   if (id) return this.db.findById(id);
 *   const cred = ctx?.authInfo?.credential;
 *   const key = cred?.kind === 'oauth' ? cred.client_id : cred?.kind === 'api_key' ? cred.key_id : undefined;
 *   return key ? this.db.findByClientKey(key) : null;
 * }
 * ```
 *
 * @public
 */
export function refAccountId(ref?: AccountReference): string | undefined {
  return ref && 'account_id' in ref ? (ref as { account_id?: string }).account_id : undefined;
}

/**
 * True when `ref` carries the `{ brand, operator }` natural-key arm of
 * `AccountReference` — the durable reference shape for buyer-declared
 * (`'implicit'`) accounts, and the shape an upstream-managed (`'derived'`)
 * namespace refuses because the tuple is not a key into someone else's
 * roster.
 *
 * Returns `false` for `undefined` refs and for `{ account_id }` refs.
 *
 * @public
 */
export function refHasNaturalKey(ref?: AccountReference): boolean {
  if (ref === undefined) return false;
  // Symmetric presence test on both arms. A malformed value (`brand: null`,
  // `operator: 123`) still counts as "the buyer reached for the natural-key
  // arm" — the modes that refuse that arm should refuse it rather than let a
  // type-confused value slip past into the resolver when request validation
  // is relaxed.
  return (ref as { brand?: unknown }).brand !== undefined || (ref as { operator?: unknown }).operator !== undefined;
}
