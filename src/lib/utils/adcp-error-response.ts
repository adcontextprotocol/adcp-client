/**
 * Server-side helpers for producing L3-compliant AdCP error responses.
 *
 * Use `adcpError()` in MCP tool handlers to return structured errors
 * that clients can automatically detect, classify, and act on.
 */

import {
  STANDARD_ERROR_CODES,
  isStandardErrorCode,
  type StandardErrorCode,
  type ErrorRecovery,
} from '../types/error-codes';
import type { ValidationIssue } from '../validation/schema-validator';
import { ADCP_ERROR_FIELD_ALLOWLIST } from './envelope-allowlist';
import { pickSafeDetails } from './pick-safe-details';

export interface AdcpErrorOptions {
  message: string;
  /**
   * Opaque request context to echo beside `adcp_error`. Only a non-null,
   * non-array object is echoable, matching the framework envelope behavior.
   */
  context?: unknown;
  /**
   * Override the recovery classification. Defaults to
   * `STANDARD_ERROR_CODES[code].recovery` for known codes, `'terminal'`
   * otherwise. Dropped from the wire shape for codes whose entry in
   * `ADCP_ERROR_FIELD_ALLOWLIST` excludes it; normalized back to the
   * standard table value for allowlisted standard-code envelopes.
   */
  recovery?: ErrorRecovery;
  /**
   * Name of the request field the error applies to (validation /
   * constraint errors). Dropped from the wire shape for codes whose
   * `ADCP_ERROR_FIELD_ALLOWLIST` entry excludes it (e.g. `IDEMPOTENCY_CONFLICT`
   * — a conflict response MUST NOT echo prior payload state).
   */
  field?: string;
  /**
   * Human-readable remediation hint. Dropped from the wire shape for
   * codes whose `ADCP_ERROR_FIELD_ALLOWLIST` entry excludes it (e.g.
   * `IDEMPOTENCY_CONFLICT`).
   */
  suggestion?: string;
  /**
   * Seconds to wait before retrying a transient error. Only meaningful
   * on retryable codes (`RATE_LIMITED`, `SERVICE_UNAVAILABLE`); dropped
   * on terminal codes whose allowlist excludes it (`IDEMPOTENCY_CONFLICT`
   * — a computed `retry_after` on conflict would leak cached-entry age).
   */
  retry_after?: number;
  /**
   * Code-specific diagnostic payload. Dropped from the wire shape for
   * codes whose `ADCP_ERROR_FIELD_ALLOWLIST` entry excludes it
   * (`IDEMPOTENCY_CONFLICT` — a conflict response MUST NOT echo the
   * prior request payload or cached response body).
   */
  details?: Record<string, unknown>;
  /**
   * Schema validation issues surfaced at the top level of `adcp_error`
   * so operators see JSON Pointers on the first render. Framework
   * validation hooks populate this automatically on `INVALID_REQUEST`
   * (request schema) and `VALIDATION_ERROR` (response schema), and also
   * mirror the same array to `details.issues` for buyers that already
   * index into `details` per AdCP spec convention.
   */
  issues?: Array<Omit<ValidationIssue, 'schemaPath'> & { schemaPath?: string }>;
  /**
   * Buyer-actionable classification. Populate when the top-level `code`
   * is coarse or producer-internal and a buyer-safe `{code, message}` pair
   * (drawn from the standard error vocabulary) would give the buyer's
   * agent something to act on. Per AdCP 3.2 `core/error.json`, `message`
   * MUST be safe to show to the buyer — no vendor identifiers, ad-server
   * type names, internal object names, internal IDs, or stack traces. The
   * envelope allowlist for `IDEMPOTENCY_CONFLICT` / `IDEMPOTENCY_IN_FLIGHT`
   * drops this key — those codes are wire-shape-restricted and never carry
   * a buyer-actionable classification.
   */
  buyer_reason?: { code: string; message: string };
  /**
   * Whether the failed state-changing request changed seller state (AdCP 3.3
   * `error.mutation_outcome`). Set `'not_applied'` only with pre-commit
   * evidence: a typed rejection raised before the idempotency claim and
   * before any write. Leave it unset to make no claim.
   */
  mutation_outcome?: AdcpMutationOutcome;
}

/** AdCP 3.3 `error.mutation_outcome` values. */
export type AdcpMutationOutcome = 'not_applied' | 'unknown' | 'applied';

export interface AdcpErrorPayload {
  code: string;
  message: string;
  /**
   * Closed-enum classifier. Populated by `adcpError()` from
   * `STANDARD_ERROR_CODES[code].recovery` unless the caller provides an
   * override. Marked optional because per-code inside-`adcp_error`
   * allowlists may deliberately drop it from the wire shape — consumers
   * reading a payload parsed off the wire MUST tolerate `undefined`.
   */
  recovery?: ErrorRecovery;
  field?: string;
  suggestion?: string;
  retry_after?: number;
  details?: Record<string, unknown>;
  /**
   * Schema validation issues (`INVALID_REQUEST` for the request schema,
   * `VALIDATION_ERROR` for the response schema) exposed at the top
   * level so the list is the first thing a reader sees when inspecting
   * the envelope. Also mirrored at `details.issues` for spec-convention
   * compatibility.
   */
  issues?: Array<Omit<ValidationIssue, 'schemaPath'> & { schemaPath?: string }>;
  /**
   * Buyer-actionable classification of the failure. See
   * {@link AdcpErrorOptions.buyer_reason} for the buyer-safety contract.
   */
  buyer_reason?: { code: string; message: string };
  mutation_outcome?: AdcpMutationOutcome;
}

export interface AdcpErrorResponse {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
  structuredContent: {
    adcp_error: AdcpErrorPayload;
    context?: object;
  };
}

function isEchoableContext(value: unknown): value is object {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const AUTHORIZATION_REQUIRED_DETAIL_KEYS = [
  'required_connections',
  'missing_connections',
  'provider',
  'connection_type',
  'required_for',
  'scope',
  'status',
  'resource_ref',
  'platform_account_id',
  'identity_id',
  'handle',
  'profile_url',
  'post_id',
  'post_url',
  'authorization_url',
  'authorization_instructions',
  'checked_at',
  'expires_at',
  'reference_authorization',
] as const;

/**
 * Build an L3-compliant MCP tool error response with all three transport layers:
 *
 * 1. `structuredContent.adcp_error` — programmatic extraction (L3)
 * 2. `content[0].text` — JSON text fallback (L2)
 * 3. `isError: true` — MCP error signal
 *
 * Recovery is auto-populated from the standard error code table when not provided.
 *
 * Before returning, any field NOT allowlisted for the given code in
 * {@link ADCP_ERROR_FIELD_ALLOWLIST} is dropped — sellers get the builder's
 * ergonomics for every code AND the strict wire shape for codes that have
 * a registered allowlist. `IDEMPOTENCY_CONFLICT` is the canonical case:
 * payload-shaped diagnostics like `field`, `suggestion`, and `details`
 * silently drop while standard `recovery` metadata is preserved as the
 * canonical standard-table value. Codes without a registered allowlist
 * pass through unchanged.
 *
 * **Two-layer wire shape.** This builder emits the envelope layer
 * (`structuredContent.adcp_error`) only. For tools whose response
 * schema declares a typed Error arm (`errors[]` required at the top
 * level), the framework dispatcher synthesises the payload-layer
 * `errors[]` from the same data at finalize time, so the wire carries
 * both the envelope marker and the typed Error arm together — no
 * adopter code change required. The list of affected tools is derived
 * at server build from the bundled schema cache. RFC:
 * `docs/proposals/adcperror-two-layer-emission.md`.
 *
 * @example
 * ```typescript
 * import { adcpError } from '@adcp/sdk';
 *
 * server.registerTool("get_products", { inputSchema: schema }, async request => {
 *   const { query, context } = request;
 *   if (!products.length) {
 *     return adcpError('PRODUCT_NOT_FOUND', {
 *       message: 'No products match query',
 *       field: 'query',
 *       suggestion: 'Try a broader search term',
 *       context,
 *     });
 *   }
 *   return { content: [...], structuredContent: { products, context } };
 * });
 * ```
 */
export function adcpError(code: StandardErrorCode | (string & {}), options: AdcpErrorOptions): AdcpErrorResponse {
  const recovery = normalizeRecoveryForCode(code, options.recovery);

  const adcp_error: AdcpErrorPayload = {
    code,
    message: options.message,
    recovery,
    ...(options.field != null && { field: options.field }),
    ...(options.suggestion != null && { suggestion: options.suggestion }),
    ...(options.retry_after != null && { retry_after: options.retry_after }),
    ...(options.issues != null && { issues: options.issues }),
    ...(options.details != null && { details: options.details }),
    ...(options.buyer_reason != null && { buyer_reason: options.buyer_reason }),
    ...(options.mutation_outcome != null && { mutation_outcome: options.mutation_outcome }),
  };

  const filtered = applyAdcpErrorAllowlist(code, adcp_error as unknown as Record<string, unknown>);
  const structuredContent = {
    adcp_error: filtered,
    ...(isEchoableContext(options.context) ? { context: options.context } : {}),
  };

  return {
    content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
    isError: true,
    structuredContent,
  };
}

/**
 * Drop every field not in {@link ADCP_ERROR_FIELD_ALLOWLIST} for `code`.
 * When an allowlisted standard code carries `recovery`, normalize it to
 * the fixed classifier from `STANDARD_ERROR_CODES` instead of trusting a
 * caller-supplied value.
 * Codes without an entry pass through unchanged — the allowlist is
 * opt-in per code, not a global filter. The returned object is re-typed
 * as `AdcpErrorPayload` on the assumption that `code` and `message`
 * (the only required fields) are in every registered allowlist; that
 * invariant is re-asserted at runtime by the module-load check in
 * `envelope-allowlist.ts`.
 */
export function applyAdcpErrorAllowlist(code: string, payload: Record<string, unknown>): AdcpErrorPayload {
  payload = sanitizeAdcpErrorDetails(code, payload);
  const allowlist = ADCP_ERROR_FIELD_ALLOWLIST[code];
  if (!allowlist) return payload as unknown as AdcpErrorPayload;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!allowlist.has(key)) continue;
    out[key] = key === 'recovery' ? normalizeAllowlistedRecoveryForCode(code, value) : value;
  }
  return out as unknown as AdcpErrorPayload;
}

export function sanitizeStructuredAdcpError<T extends { code: string; message: string }>(error: T): T {
  return applyAdcpErrorAllowlist(error.code, error as unknown as Record<string, unknown>) as unknown as T;
}

function sanitizeAdcpErrorDetails(code: string, payload: Record<string, unknown>): Record<string, unknown> {
  if (code !== 'AUTHORIZATION_REQUIRED' || payload.details === undefined) return payload;

  const sanitizedDetails = pickSafeDetails(payload.details, AUTHORIZATION_REQUIRED_DETAIL_KEYS, {
    maxDepth: 4,
    maxSizeBytes: 4096,
  });
  const { details: _details, ...rest } = payload;
  return sanitizedDetails === undefined ? rest : { ...rest, details: sanitizedDetails };
}

function isErrorRecovery(value: unknown): value is ErrorRecovery {
  return value === 'transient' || value === 'correctable' || value === 'terminal';
}

function normalizeRecoveryForCode(code: string, value: unknown): ErrorRecovery {
  return isErrorRecovery(value) ? value : isStandardErrorCode(code) ? STANDARD_ERROR_CODES[code].recovery : 'terminal';
}

function normalizeAllowlistedRecoveryForCode(code: string, value: unknown): ErrorRecovery {
  if (isStandardErrorCode(code)) {
    return STANDARD_ERROR_CODES[code].recovery;
  }
  return normalizeRecoveryForCode(code, value);
}
