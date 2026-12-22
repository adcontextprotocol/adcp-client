/**
 * Anonymous auth refusals: a run that carried no credential, against an agent
 * that refuses protected calls made without one.
 *
 * Run-level `auth_required` only fires when capability discovery itself is
 * refused. An agent that answers `get_adcp_capabilities` anonymously but
 * refuses `get_products`, `sync_accounts` or `comply_test_controller` seeding
 * with HTTP 401/403 reaches the graded path instead, where every refusal used
 * to read as a seller failure (or `controller_seeding_failed`). Those
 * refusals say nothing about the agent's protocol behaviour, so the runner
 * grades them as a `needs_credentials` skip: not graded, not failed.
 *
 * The classifier mirrors the hosted registry's
 * `server/src/compliance/auth-refusal.ts` (adcontextprotocol/adcp#9701) so
 * the SDK and the server agree on what an auth refusal is.
 */
import type { RunnerNotice, StoryboardRunOptions, StoryboardStepResult } from './types';

/** Detailed skip reason, notice code and `not_graded_reason` for an anonymous auth refusal. */
export const NEEDS_CREDENTIALS = 'needs_credentials' as const;

/** `RunnerSkipResult.requirement` carried by a `needs_credentials` skip. */
export const NEEDS_CREDENTIALS_REQUIREMENT = 'credentials';

/** Skip detail on a step the agent refused because the run carried no credential. */
export const NEEDS_CREDENTIALS_DETAIL =
  'Not graded: the agent refused this call because the run carried no credentials ' +
  '(an HTTP 401/403 or an AUTH_REQUIRED, AUTH_MISSING or AUTH_INVALID error). Re-run with credentials ' +
  'for the agent, or allow anonymous calls on sandbox accounts.';

/** Skip detail on a step that needed state from a call the agent refused without credentials. */
export const NEEDS_CREDENTIALS_DEPENDENT_DETAIL =
  'Not graded: this step depends on state from an earlier call the agent refused because the run carried ' +
  'no credentials. Re-run with credentials for the agent, or allow anonymous calls on sandbox accounts.';

/** Run-level headline when no protected call could be graded. */
export function needsCredentialsHeadline(refusedCalls: number): string {
  return (
    `Not graded: the agent refused ${refusedCalls} call(s) made without credentials. ` +
    'Re-run with credentials for the agent, or allow anonymous calls on sandbox accounts.'
  );
}

/**
 * Discovery calls an agent may answer anonymously without that answer making
 * the run gradable: capability discovery and the public creative-format
 * catalog. A refusal of these stays an ordinary failure (discovery refusal is
 * the run-level `auth_required` path).
 */
export const ANONYMOUS_DISCOVERY_TASKS: ReadonlySet<string> = new Set([
  'get_adcp_capabilities',
  'list_creative_formats',
]);

/**
 * AdCP error codes for caller credentials. AUTHORIZATION_REQUIRED (a
 * downstream platform connection) and PERMISSION_DENIED (an authenticated
 * caller the seller's policy denies) are deliberately absent: neither says the
 * run needed a credential.
 */
const AUTH_ERROR_CODES: ReadonlySet<string> = new Set(['AUTH_REQUIRED', 'AUTH_MISSING', 'AUTH_INVALID']);

const AUTH_HTTP_STATUSES: ReadonlySet<number> = new Set([401, 403]);

/** An explicit HTTP status quoted in transport error text. */
const HTTP_STATUS_IN_TEXT: readonly RegExp[] = [
  // "(HTTP 401)", "HTTP/1.1 403"
  /\bHTTP(?:\/\d(?:\.\d)?)?\s+([1-5]\d\d)\b/i,
  // "status 401", "status code: 500", "\"statusCode\":403"
  // Bounded whitespace runs keep the match linear on agent-controlled text.
  /\bstatus(?:[_\s]?code)?"?\s{0,3}[:=]?\s{0,3}"?([1-5]\d\d)\b/i,
  // "401 Unauthorized", "500 Internal Server Error"
  /\b([1-5]\d\d)\s+(?:unauthorized|forbidden|bad request|not found|internal server error|bad gateway|service unavailable|gateway timeout|too many requests)\b/i,
];

/** How much of an error message the classifier reads. */
const MAX_ERROR_TEXT = 4096;

/** Credential-refusal tokens in a transport error body. */
const AUTH_REJECTION_TOKENS: readonly RegExp[] = [
  /\bsigned[_\s-]?out\b/i,
  /\bunauthori[sz]ed\b/i,
  /\bunauthenticated\b/i,
  /\bauthentication[_\s-]+required\b/i,
  /\binvalid[_\s-]+token\b/i,
  /\bmissing[_\s-]+(?:(?:bearer|access|auth|authentication)[_\s-]+)?token\b/i,
];

/** The step fields the classifier reads. */
export interface AuthRejectionEvidence {
  error?: unknown;
  adcp_error?: unknown;
  response_record?: unknown;
  http_status?: unknown;
}

/** An integer HTTP status in 100..599, else `undefined`. */
export function asHttpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function structuredHttpStatus(evidence: AuthRejectionEvidence): number | undefined {
  const record = evidence.response_record;
  const recordStatus =
    record && typeof record === 'object' ? asHttpStatus((record as { status?: unknown }).status) : undefined;
  return asHttpStatus(evidence.http_status) ?? recordStatus;
}

function httpStatusFromText(text: string): number | undefined {
  for (const pattern of HTTP_STATUS_IN_TEXT) {
    const match = pattern.exec(text);
    if (match) return Number(match[1]);
  }
  return undefined;
}

function adcpErrorCode(evidence: AuthRejectionEvidence): string | undefined {
  const error = evidence.adcp_error;
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}

/**
 * True when a step failed because the agent refused the caller's credentials,
 * or their absence. Narrow on purpose, and identical to the hosted registry's
 * classifier:
 *
 * 1. An AdCP error code decides on its own: AUTH_REQUIRED, AUTH_MISSING or
 *    AUTH_INVALID is a rejection; any other code is a protocol or business
 *    answer, whatever its message says.
 * 2. An explicit HTTP error status decides next (`http_status`, then
 *    `response_record.status`, then a status quoted in the error text): 401
 *    or 403 is a rejection; any other 4xx/5xx (a generic 500, a 429) is not.
 *    A 2xx/3xx status does not decide, because an MCP tool error arrives on a
 *    200.
 * 3. Otherwise the error text must carry a credential-refusal token such as
 *    `signed_out`, `unauthorized` or `invalid_token`.
 */
export function isAuthenticationRejection(evidence: AuthRejectionEvidence): boolean {
  const code = adcpErrorCode(evidence);
  if (code) return AUTH_ERROR_CODES.has(code.toUpperCase());

  // Agent-controlled text: classify on a bounded prefix.
  const text = typeof evidence.error === 'string' ? evidence.error.slice(0, MAX_ERROR_TEXT) : '';
  const status = structuredHttpStatus(evidence) ?? httpStatusFromText(text);
  if (status !== undefined && status >= 400) return AUTH_HTTP_STATUSES.has(status);

  return AUTH_REJECTION_TOKENS.some(pattern => pattern.test(text));
}

/**
 * Header names that carry a credential. A run with any of these configured is
 * credentialed even without `auth`.
 */
const CREDENTIAL_HEADER_PATTERN = /authorization|auth|token|api[-_]?key|secret|session|cookie/i;

/**
 * Whether the run sends any caller credential: `auth`, a per-agent `auth`, or
 * an extra header that carries one. Request signing and step-level auth
 * overrides are not run credentials. Hosted grading calls a run anonymous
 * under the same rule (no `auth` passed).
 */
export function storyboardRunHasCredentials(
  options: Pick<StoryboardRunOptions, 'auth' | 'headers' | 'agents'>
): boolean {
  if (options.auth !== undefined) return true;
  if (options.agents && Object.values(options.agents).some(entry => entry?.auth !== undefined)) return true;
  return Object.keys(options.headers ?? {}).some(name => CREDENTIAL_HEADER_PATTERN.test(name));
}

/**
 * Whether a failed step is an anonymous auth refusal the runner grades as
 * `needs_credentials` instead of a failure: the run carried no credential,
 * the step called a non-discovery tool without a step-level auth override
 * (those steps test auth handling and keep their grade), and the agent
 * refused it for authentication.
 */
export function isAnonymousAuthRefusal(
  step: Pick<StoryboardStepResult, 'task' | 'passed' | 'skipped'> & AuthRejectionEvidence,
  options: Pick<StoryboardRunOptions, 'auth' | 'headers' | 'agents'>,
  stepHasAuthOverride = false
): boolean {
  if (step.passed || step.skipped) return false;
  if (stepHasAuthOverride) return false;
  if (ANONYMOUS_DISCOVERY_TASKS.has(step.task)) return false;
  if (storyboardRunHasCredentials(options)) return false;
  return isAuthenticationRejection(step);
}

/** Per-storyboard notice for a run that skipped steps as `needs_credentials`. */
export function needsCredentialsNotice(storyboardId: string | undefined): RunnerNotice {
  return {
    severity: 'info',
    code: NEEDS_CREDENTIALS,
    message:
      'Some calls were not graded: the agent refused them because the run carried no credentials. ' +
      'Re-run with credentials for the agent, or allow anonymous calls on sandbox accounts.',
    storyboard_ids: storyboardId ? [storyboardId] : [],
  };
}

/**
 * Re-grade a failed step as a `needs_credentials` skip. Keeps the wire
 * evidence (`error`, `http_status`, request/response records) so the report
 * still shows what the agent answered, but the step no longer fails and its
 * validations are not graded.
 */
export function toNeedsCredentialsSkip(
  result: StoryboardStepResult,
  storyboardId?: string,
  detail: string = NEEDS_CREDENTIALS_DETAIL
): StoryboardStepResult {
  const { validations: _validations, counts_toward_failure: _counts, ...rest } = result;
  void _validations;
  void _counts;
  return {
    ...rest,
    passed: true,
    skipped: true,
    skip_reason: NEEDS_CREDENTIALS,
    skip: {
      reason: 'requirement_unmet',
      detail,
      requirement: NEEDS_CREDENTIALS_REQUIREMENT,
    },
    validations: [],
    notices: [...(result.notices ?? []), needsCredentialsNotice(storyboardId ?? result.storyboard_id)],
  };
}

/** Tasks that are not calls to the agent's AdCP tools (probes, assertions, synthetic rows). */
function isAgentToolCall(step: Pick<StoryboardStepResult, 'task' | 'extraction'>): boolean {
  if (step.task === 'comply_test_controller') return true;
  const path = step.extraction?.path;
  return path !== undefined && path !== 'none' && path !== 'error';
}

/**
 * A protected call the agent actually served: a non-discovery AdCP tool call
 * that ran, passed and carried no error. A step that passed by asserting an
 * expected error proves nothing about anonymous access.
 */
export function isServedProtectedCall(step: StoryboardStepResult): boolean {
  if (step.skipped || !step.passed) return false;
  if (ANONYMOUS_DISCOVERY_TASKS.has(step.task)) return false;
  if (!isAgentToolCall(step)) return false;
  if (step.error || step.adcp_error) return false;
  const status = asHttpStatus(step.http_status) ?? asHttpStatus(step.response_record?.status);
  return status === undefined || status < 400;
}
