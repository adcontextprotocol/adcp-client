/**
 * AdCP Error Extraction
 *
 * Extracts structured AdCP errors from MCP and A2A transport responses.
 * Implements the detection order from the transport error mapping spec.
 */

import {
  STANDARD_ERROR_CODES,
  isStandardErrorCode,
  type StandardErrorCode,
  type ErrorRecovery,
} from '../types/error-codes';
import type { AdcpErrorInfo, AdcpValidationIssue } from '../core/ConversationTypes';

/** Milliseconds per second, for the `retry_after` (seconds) to `retryAfterMs` conversion. */
const MS_PER_SECOND = 1000;

export interface ExtractedAdcpError {
  code: string;
  message: string;
  recovery?: ErrorRecovery;
  field?: string;
  suggestion?: string;
  retry_after?: number;
  details?: Record<string, unknown>;
  issues?: AdcpValidationIssue[];
  /**
   * Buyer-actionable classification. Mirrors `AdcpErrorInfo.buyer_reason`;
   * `message` is buyer-safe by spec (no vendor identifiers, no internal IDs).
   */
  buyer_reason?: { code: string; message: string };
  /** Mirrors `AdcpErrorInfo.mutation_outcome`. */
  mutation_outcome?: AdcpErrorInfo['mutation_outcome'];
  /** Where the error was found in the response */
  source: 'structuredContent' | 'text_json' | 'text_pattern';
  /** The compliance level this delivery achieves */
  compliance_level: 1 | 2 | 3;
}

/**
 * Extract an AdCP error from an MCP tool response.
 *
 * Detection order (per transport error mapping spec):
 * 1. structuredContent.adcp_error — source 'structuredContent', level 3
 * 2. JSON.parse(content[].text).adcp_error — source 'text_json', level 2
 * 3. Pattern matching on error text for known codes — source 'text_pattern', level 1
 *
 * Returns null if no AdCP error is detected.
 */
export function extractAdcpErrorFromMcp(
  response:
    | {
        isError?: boolean;
        content?: Array<{ type: string; text?: string }>;
        structuredContent?: Record<string, unknown>;
      }
    | null
    | undefined
): ExtractedAdcpError | null {
  if (!response) return null;

  // Path 1: structuredContent.adcp_error (L3) — only check error responses
  if (response.isError) {
    const structured = response.structuredContent?.adcp_error as Record<string, unknown> | undefined;
    if (structured && typeof structured.code === 'string') {
      return buildExtracted(structured, 'structuredContent', 3, response.structuredContent);
    }
  }

  // Path 2: JSON text fallback (L2) — only check error responses
  if (response.isError && Array.isArray(response.content)) {
    for (const item of response.content) {
      if (item?.type === 'text' && typeof item.text === 'string') {
        try {
          const parsed = JSON.parse(item.text);
          if (parsed?.adcp_error && typeof parsed.adcp_error.code === 'string') {
            return buildExtracted(parsed.adcp_error, 'text_json', 2, parsed);
          }
        } catch {
          // not JSON, continue
        }
      }
    }
  }

  // Path 3: Text pattern matching (L1)
  if (response.isError && Array.isArray(response.content)) {
    const allText = response.content
      .filter((item: any) => item?.type === 'text' && item.text)
      .map((item: any) => item.text)
      .join('\n');

    if (allText) {
      const matchedCode = matchStandardCode(allText);
      if (matchedCode) {
        return {
          code: matchedCode,
          message: allText,
          source: 'text_pattern',
          compliance_level: 1,
        };
      }
    }
  }

  return null;
}

/**
 * Extract an AdCP error from a JSON-RPC transport error.
 * Checks error.data.adcp_error for structured transport-level errors
 * (e.g., -32029 rate limit from infrastructure).
 */
export function extractAdcpErrorFromTransport(error: unknown): ExtractedAdcpError | null {
  const errorObj = error as Record<string, unknown> | null | undefined;
  const data = errorObj?.data as Record<string, unknown> | undefined;
  const adcpErr = data?.adcp_error as Record<string, unknown> | undefined;
  if (adcpErr && typeof adcpErr.code === 'string') {
    return buildExtracted(adcpErr, 'structuredContent', 3, data);
  }

  // Fall back to message pattern matching
  const message = error instanceof Error ? error.message : (errorObj?.message as string) || String(error);
  if (typeof message === 'string') {
    const matchedCode = matchStandardCode(message);
    if (matchedCode) {
      return {
        code: matchedCode,
        message,
        source: 'text_pattern',
        compliance_level: 1,
      };
    }
  }

  return null;
}

/**
 * Resolve recovery classification for an error.
 * Uses explicit recovery field if present, falls back to standard code table.
 */
export function resolveRecovery(error: { code: string; recovery?: string }): ErrorRecovery {
  if (error.recovery === 'transient' || error.recovery === 'correctable' || error.recovery === 'terminal') {
    return error.recovery;
  }
  if (isStandardErrorCode(error.code)) {
    return STANDARD_ERROR_CODES[error.code as StandardErrorCode].recovery;
  }
  return 'terminal';
}

/**
 * Determine expected client action for a recovery classification.
 */
export function getExpectedAction(recovery: ErrorRecovery): 'retry' | 'fix_request' | 'escalate' {
  switch (recovery) {
    case 'transient':
      return 'retry';
    case 'correctable':
      return 'fix_request';
    case 'terminal':
      return 'escalate';
  }
}

// --- Internal helpers ---

/**
 * Map a raw wire `issues[]` array to `AdcpValidationIssue[]`.
 * Returns `undefined` when input is absent, not an array, or all items are malformed
 * (missing required `pointer` / `message` / `keyword` string fields).
 */
function mapValidationIssues(raw: unknown): AdcpValidationIssue[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const mapped = raw
    .filter(
      (i: any) => typeof i?.pointer === 'string' && typeof i?.message === 'string' && typeof i?.keyword === 'string'
    )
    .map((i: any) => ({
      pointer: i.pointer as string,
      message: i.message as string,
      keyword: i.keyword as string,
      ...(typeof i.schemaPath === 'string' ? { schemaPath: i.schemaPath } : {}),
    }));
  return mapped.length > 0 ? mapped : undefined;
}

/**
 * Extract a well-formed `buyer_reason` sub-object.
 *
 * Returns `undefined` when the input is absent or its shape does not meet the
 * spec's minimum contract (non-empty `code` string AND non-empty `message`
 * string at `core/error.json`'s `buyer_reason`). A partial payload — e.g. a
 * producer that sent `code` but no `message` — is dropped rather than
 * surfacing a half-typed value that callers might render to a buyer.
 *
 * The wire schema keeps `buyer_reason` open for forward compatibility; the
 * extractor deliberately narrows to `{code, message}` and drops any extra
 * keys, so a future SDK bump is required before consumers can rely on
 * additional fields.
 */
function mapBuyerReason(raw: unknown): { code: string; message: string } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const code = obj.code;
  const message = obj.message;
  if (typeof code !== 'string' || code.length === 0) return undefined;
  if (typeof message !== 'string' || message.length === 0) return undefined;
  return { code, message };
}

/** AdCP 3.3 `error.mutation_outcome`, when it is one of the defined values. */
function mapMutationOutcome(raw: unknown): AdcpErrorInfo['mutation_outcome'] {
  return raw === 'applied' || raw === 'not_applied' || raw === 'unknown' ? raw : undefined;
}

/**
 * The outcome of `adcpError`, falling back to the first `errors[]` entry of the
 * body that carries it: a seller may put the outcome only there (adcp-client#3689).
 */
function selectMutationOutcome(adcpError: any, envelope: any): AdcpErrorInfo['mutation_outcome'] {
  const first = Array.isArray(envelope?.errors) ? envelope.errors[0] : undefined;
  return (
    mapMutationOutcome(adcpError?.mutation_outcome) ??
    (first !== null && typeof first === 'object' ? mapMutationOutcome(first.mutation_outcome) : undefined)
  );
}

function buildExtracted(
  obj: any,
  source: ExtractedAdcpError['source'],
  compliance_level: ExtractedAdcpError['compliance_level'],
  envelope?: unknown
): ExtractedAdcpError {
  const result: ExtractedAdcpError = {
    code: obj.code,
    message: obj.message || '',
    source,
    compliance_level,
  };
  if (obj.recovery === 'transient' || obj.recovery === 'correctable' || obj.recovery === 'terminal')
    result.recovery = obj.recovery;
  if (obj.field != null) result.field = obj.field;
  if (obj.suggestion != null) result.suggestion = obj.suggestion;
  if (obj.retry_after != null) result.retry_after = obj.retry_after;
  if (obj.details != null) result.details = obj.details;
  const mappedIssues = mapValidationIssues(obj.issues);
  if (mappedIssues) result.issues = mappedIssues;
  const buyerReason = mapBuyerReason(obj.buyer_reason);
  if (buyerReason) result.buyer_reason = buyerReason;
  const mutationOutcome = selectMutationOutcome(obj, envelope);
  if (mutationOutcome) result.mutation_outcome = mutationOutcome;
  return result;
}

/** Known patterns that map to standard error codes */
const CODE_PATTERNS: Array<[RegExp, StandardErrorCode]> = [
  [/\bRATE_LIMITED\b/i, 'RATE_LIMITED'],
  [/\brate[\s._-]?limit/i, 'RATE_LIMITED'],
  [/\bPRODUCT_NOT_FOUND\b/, 'PRODUCT_NOT_FOUND'],
  [/\bPRODUCT_UNAVAILABLE\b/, 'PRODUCT_UNAVAILABLE'],
  [/\bBUDGET_TOO_LOW\b/, 'BUDGET_TOO_LOW'],
  [/\bINVALID_REQUEST\b/, 'INVALID_REQUEST'],
  // Order matters: more specific codes first. AUTH_MISSING/AUTH_INVALID
  // are the 3.1 split of AUTH_REQUIRED (adcp#3730) — match them before
  // the legacy code so 3.1-shaped messages route to the correct code.
  [/\bAUTH_MISSING\b/, 'AUTH_MISSING'],
  [/\bAUTH_INVALID\b/, 'AUTH_INVALID'],
  [/\bAUTH_REQUIRED\b/, 'AUTH_REQUIRED'],
  [/\bSERVICE_UNAVAILABLE\b/, 'SERVICE_UNAVAILABLE'],
  [/\bCREATIVE_REJECTED\b/, 'CREATIVE_REJECTED'],
  [/\bPOLICY_VIOLATION\b/, 'POLICY_VIOLATION'],
  [/\bUNSUPPORTED_FEATURE\b/, 'UNSUPPORTED_FEATURE'],
  [/\bPROPOSAL_EXPIRED\b/, 'PROPOSAL_EXPIRED'],
  [/\bAUDIENCE_TOO_SMALL\b/, 'AUDIENCE_TOO_SMALL'],
  [/\bACCOUNT_NOT_FOUND\b/, 'ACCOUNT_NOT_FOUND'],
  [/\bACCOUNT_SETUP_REQUIRED\b/, 'ACCOUNT_SETUP_REQUIRED'],
  [/\bACCOUNT_AMBIGUOUS\b/, 'ACCOUNT_AMBIGUOUS'],
  [/\bACCOUNT_PAYMENT_REQUIRED\b/, 'ACCOUNT_PAYMENT_REQUIRED'],
  [/\bACCOUNT_SUSPENDED\b/, 'ACCOUNT_SUSPENDED'],
  [/\bCOMPLIANCE_UNSATISFIED\b/, 'COMPLIANCE_UNSATISFIED'],
  [/\bBUDGET_EXHAUSTED\b/, 'BUDGET_EXHAUSTED'],
  [/\bIDEMPOTENCY_CONFLICT\b/, 'IDEMPOTENCY_CONFLICT'],
  [/\bIDEMPOTENCY_EXPIRED\b/, 'IDEMPOTENCY_EXPIRED'],
  // CONFLICT omitted from pattern matching — too ambiguous as a common English word
];

function matchStandardCode(text: string): StandardErrorCode | null {
  for (const [pattern, code] of CODE_PATTERNS) {
    if (pattern.test(text)) return code;
  }
  return null;
}

// --- TaskResult-level helpers ---

/**
 * Extract normalized AdcpErrorInfo from unwrapped response data.
 * Handles both `{ adcp_error: {...} }` and `{ errors: [...] }` shapes; for the
 * latter, the first entry is projected. Both shapes carry the same `core/error.json`
 * object, so the same error yields the same `AdcpErrorInfo` either way
 * (adcp-client#3473).
 */
export function extractAdcpErrorInfo(data: any): AdcpErrorInfo | undefined {
  if (!data) return undefined;

  if (data.adcp_error && typeof data.adcp_error.code === 'string') {
    const info = projectAdcpErrorEntry(data.adcp_error, data);
    // The SDK marks only the `adcp_error` it synthesizes from raw text; an
    // `errors[]` entry always comes from the seller.
    if (data.adcp_error.synthetic) info.synthetic = true;
    return info;
  }

  if (Array.isArray(data.errors) && data.errors.length > 0) {
    const first = data.errors[0];
    // Seller data is untrusted: a malformed entry must not throw here.
    if (first !== null && typeof first === 'object' && typeof first.code === 'string') {
      return projectAdcpErrorEntry(first, data);
    }
  }

  return undefined;
}

/**
 * One `core/error.json` object as the seller sent it. Only `code` has been
 * checked; every other field is unvalidated seller data and is narrowed
 * before it reaches `AdcpErrorInfo`.
 */
interface WireErrorEntry {
  code: string;
  message?: unknown;
  recovery?: unknown;
  field?: unknown;
  suggestion?: unknown;
  retry_after?: unknown;
  details?: unknown;
  issues?: unknown;
  buyer_reason?: unknown;
  mutation_outcome?: unknown;
}

/**
 * Project one wire error object (`adcp_error` or an `errors[]` entry) onto
 * `AdcpErrorInfo`. `body` is the response that carries it, read only for the
 * `mutation_outcome` fallback to `errors[0]`.
 */
function projectAdcpErrorEntry(entry: WireErrorEntry, body: unknown): AdcpErrorInfo {
  const message = typeof entry.message === 'string' && entry.message.length > 0 ? entry.message : entry.code;
  const info: AdcpErrorInfo = { code: entry.code, message };
  info.recovery = resolveRecovery({ code: entry.code, recovery: asString(entry.recovery) });
  const field = asString(entry.field);
  if (field !== undefined) info.field = field;
  const suggestion = asString(entry.suggestion);
  if (suggestion !== undefined) info.suggestion = suggestion;
  const retryAfter = toRetryAfterSeconds(entry.retry_after);
  if (retryAfter !== undefined) {
    info.retry_after = retryAfter;
    info.retryAfterMs = retryAfter * MS_PER_SECOND;
  }
  if (isPlainObject(entry.details)) info.details = entry.details;
  const mappedIssues = mapValidationIssues(entry.issues);
  if (mappedIssues) info.issues = mappedIssues;
  const buyerReason = mapBuyerReason(entry.buyer_reason);
  if (buyerReason) info.buyer_reason = buyerReason;
  const mutationOutcome = selectMutationOutcome(entry, body);
  if (mutationOutcome) info.mutation_outcome = mutationOutcome;
  return info;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * A usable `retry_after` in seconds: a finite, non-negative number. A numeric
 * string such as `"30"` is converted, as the envelope path always honoured it;
 * anything else (`"soon"`, a blank string, NaN, a negative value) is dropped
 * rather than turned into a NaN or negative retry delay.
 */
function toRetryAfterSeconds(value: unknown): number | undefined {
  if (typeof value === 'string' && value.trim().length === 0) return undefined;
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Extract correlation ID from response data context envelope.
 */
export function extractCorrelationId(data: any): string | undefined {
  return data?.context?.correlation_id || undefined;
}

/**
 * Structured details accompanying a `VERSION_UNSUPPORTED` AdCP error per spec
 * `error-details/version-unsupported.json` (AdCP 3.1, spec PR
 * `adcontextprotocol/adcp#3493`). Buyers read these from the error envelope
 * to decide whether to downgrade their pin and retry rather than failing
 * outright.
 */
export interface VersionUnsupportedDetails {
  /**
   * Release-precision versions the seller does support (e.g. `['3.0', '3.1']`).
   * Buyers can negotiate down to a member of this set.
   */
  supported_versions?: string[];
  /** The specific `adcp_version` value the buyer asked for, echoed back. */
  requested_version?: string;
  /** Seller's full semver build, advisory. */
  build_version?: string;
}

/**
 * Extract structured `VERSION_UNSUPPORTED` details from an AdCP error
 * envelope. Returns `undefined` when the error has no `data` block or the
 * block doesn't match the spec shape — callers should treat absence as
 * "seller didn't tell me what they support" and fall back to a fixed retry
 * strategy.
 *
 * Accepts either a raw `error.data` object or the full unwrapped response
 * — looks for `data` / `details` / `adcp_error.data` / `adcp_error.details`
 * variants since SDKs sometimes nest the structured payload differently.
 */
export function extractVersionUnsupportedDetails(input: unknown): VersionUnsupportedDetails | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const candidate = (() => {
    const obj = input as Record<string, unknown>;
    if (typeof obj.supported_versions !== 'undefined' || typeof obj.requested_version !== 'undefined') return obj;
    if (obj.data && typeof obj.data === 'object') return obj.data as Record<string, unknown>;
    if (obj.details && typeof obj.details === 'object') return obj.details as Record<string, unknown>;
    if (obj.adcp_error && typeof obj.adcp_error === 'object') {
      const ae = obj.adcp_error as Record<string, unknown>;
      if (ae.data && typeof ae.data === 'object') return ae.data as Record<string, unknown>;
      if (ae.details && typeof ae.details === 'object') return ae.details as Record<string, unknown>;
    }
    // Plural-errors envelope from `extractAdcpErrorInfo` and AdCP's legacy
    // `{ errors: [...] }` shape — read details off the first error entry.
    if (Array.isArray(obj.errors) && obj.errors.length > 0) {
      const first = obj.errors[0] as Record<string, unknown> | null | undefined;
      if (first && typeof first === 'object') {
        if (first.data && typeof first.data === 'object') return first.data as Record<string, unknown>;
        if (first.details && typeof first.details === 'object') return first.details as Record<string, unknown>;
      }
    }
    return undefined;
  })();
  if (!candidate) return undefined;

  const out: VersionUnsupportedDetails = {};
  if (Array.isArray(candidate.supported_versions)) {
    const versions = candidate.supported_versions.filter((v: unknown): v is string => typeof v === 'string');
    if (versions.length > 0) out.supported_versions = versions;
  }
  if (typeof candidate.requested_version === 'string') {
    out.requested_version = candidate.requested_version;
  } else if (typeof candidate.adcp_version === 'string') {
    // The canonical VERSION_UNSUPPORTED schema names the echoed wire field
    // `adcp_version`; normalize it to the helper's established public shape.
    out.requested_version = candidate.adcp_version;
  }
  if (typeof candidate.build_version === 'string') {
    out.build_version = candidate.build_version;
  }
  // Return undefined when the envelope was structurally present but empty —
  // matches "seller didn't actually populate the spec'd fields" semantics.
  return Object.keys(out).length > 0 ? out : undefined;
}
