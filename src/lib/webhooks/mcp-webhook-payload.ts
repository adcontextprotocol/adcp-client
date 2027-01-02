import type { ErrorObject, ValidateFunction } from 'ajv';
import type { AdCPAsyncResponseData, MCPWebhookPayload, TaskType } from '../types/core.generated';
import { ConfigurationError } from '../errors';
import { resolveAdcpVersion } from '../utils/adcp-version-config';
import { getSchemaDocumentByRef, getSchemaValidatorByRef, getValidator } from '../validation/schema-loader';
import { prepareMediaBuyDeliveryWebhookValidation } from './media-buy-delivery';
import { decodeWebhookJsonBody, WEBHOOK_BODY_LIMITS_MESSAGE, webhookSchemaDiagnostics } from './webhook-json-body';

const MCP_WEBHOOK_PAYLOAD_SCHEMA_REF = 'core/mcp-webhook-payload.json';
const TASK_TYPE_SCHEMA_REF = 'enums/task-type.json';
const MEDIA_BUY_DELIVERY_TASK_TYPE = 'media_buy_delivery';
const RESULT_PATH = '/result';

/**
 * Envelope statuses whose `result` is the task's terminal response.
 * `core/async-response-data.json` says completed/failed results use the main
 * task response schema and MUST be validated against it; other statuses carry
 * status-specific bodies that the release does not tie to one task.
 */
const TERMINAL_RESULT_STATUSES: ReadonlySet<unknown> = new Set(['completed', 'failed']);

export interface ParseMCPWebhookPayloadOptions {
  /** Trusted release negotiated with the sender. Defaults to `DEFAULT_ADCP_VERSION`; never read from the body. */
  adcpVersion?: string;
}

export type MCPWebhookPayloadParseErrorCode =
  | 'webhook_envelope_invalid'
  | 'webhook_unknown_task_type'
  | 'webhook_result_invalid';

/**
 * Which check judged `result`:
 * - `task_response`: validated against the schema of the envelope's `task_type`, in addition to the envelope
 *   schema. Applies to `completed`/`failed` results, and to every `media_buy_delivery` result (the delivery
 *   webhook result schema);
 * - `async_response_data`: any other status, validated by the envelope schema only. That union is structural, so
 *   it does not prove which task's status-specific body the result is;
 * - `none`: the envelope carries no `result`.
 */
export type MCPWebhookResultValidation = 'task_response' | 'async_response_data' | 'none';

export type MCPWebhookPayloadParseResult =
  | {
      ok: true;
      adcpVersion: string;
      taskType: TaskType;
      resultValidation: MCPWebhookResultValidation;
      envelope: MCPWebhookPayload;
      result: AdCPAsyncResponseData | undefined;
    }
  | { ok: false; code: MCPWebhookPayloadParseErrorCode; message: string; errors: readonly string[] };

type ParseFailure = Extract<MCPWebhookPayloadParseResult, { ok: false }>;

/**
 * Validate an ALREADY AUTHENTICATED MCP webhook body against the selected
 * release, dispatching `result` by the envelope's `task_type`.
 *
 * The exported `MCPWebhookPayloadSchema` (and `core/mcp-webhook-payload.json`)
 * validate `result` against an untagged union of every task's async results,
 * so a result passes when any task's schema accepts it. This helper also
 * enforces what that schema delegates to callers: a completed or failed
 * `result` MUST match the response schema of the envelope's `task_type`.
 * A `media_buy_delivery` result is a delivery report at every status, so it
 * is always checked against the delivery webhook result schema, as
 * `parseMediaBuyDeliveryWebhook` does. Results under any other status are
 * accepted exactly as the release's envelope schema accepts them.
 *
 * It performs no signature, sender, registration or replay verification:
 * verify the original request bytes first, and select `adcpVersion` from
 * trusted seller state. A `task_type` outside the release's task-type enum
 * returns `webhook_unknown_task_type`. An invalid or unbundled `adcpVersion`
 * throws `ConfigurationError`. For bare delivery reports and AdCP 3.0
 * delivery envelopes, use `parseMediaBuyDeliveryWebhook`.
 */
export function parseMCPWebhookPayload(
  body: unknown,
  options: ParseMCPWebhookPayloadOptions = {}
): MCPWebhookPayloadParseResult {
  const adcpVersion = resolveAdcpVersion(options.adcpVersion);
  const validateEnvelope = getSchemaValidatorByRef(MCP_WEBHOOK_PAYLOAD_SCHEMA_REF, adcpVersion, undefined, {
    allErrors: true,
  });
  const taskTypes = releaseTaskTypes(adcpVersion);
  if (!validateEnvelope || !taskTypes) {
    throw new ConfigurationError('Bundled MCP webhook schemas are unavailable.', 'adcpVersion');
  }
  const decoded = decodeWebhookJsonBody(body);
  if (!decoded) return failure('webhook_envelope_invalid', [WEBHOOK_BODY_LIMITS_MESSAGE]);
  const envelope = decoded.value;
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return failure('webhook_envelope_invalid', ['Webhook body must be an object.']);
  }
  const { task_type: taskType, status, result } = envelope as Record<string, unknown>;
  if (typeof taskType !== 'string') return failure('webhook_envelope_invalid', ['task_type must be a string.']);
  const validateTaskResult = taskTypes.has(taskType) ? taskResultValidator(taskType, adcpVersion) : undefined;
  if (!validateTaskResult) {
    return failure('webhook_unknown_task_type', [`AdCP ${adcpVersion} does not define this task_type.`]);
  }
  const isTaskChecked =
    result !== undefined && (taskType === MEDIA_BUY_DELIVERY_TASK_TYPE || TERMINAL_RESULT_STATUSES.has(status));
  const envelopeFailure = validateEnvelope(envelope) ? undefined : classifyEnvelopeErrors(validateEnvelope.errors);
  if (envelopeFailure?.code === 'webhook_envelope_invalid') return envelopeFailure;
  // The task's own schema names the failing fields more precisely than the
  // structural union, so prefer its diagnostics for a result-only failure.
  if (isTaskChecked && !validateTaskResult(result)) {
    return failure('webhook_result_invalid', webhookSchemaDiagnostics(validateTaskResult.errors, 'result'));
  }
  if (envelopeFailure) return envelopeFailure;
  return {
    ok: true,
    adcpVersion,
    taskType: taskType as TaskType,
    resultValidation: result === undefined ? 'none' : isTaskChecked ? 'task_response' : 'async_response_data',
    envelope: envelope as unknown as MCPWebhookPayload,
    result: result as AdCPAsyncResponseData | undefined,
  };
}

/** The task types the release's envelope accepts, or undefined when the bundle has no enum. */
function releaseTaskTypes(adcpVersion: string): ReadonlySet<string> | undefined {
  const values = getSchemaDocumentByRef(TASK_TYPE_SCHEMA_REF, adcpVersion)?.schema.enum;
  return Array.isArray(values)
    ? new Set(values.filter((value): value is string => typeof value === 'string'))
    : undefined;
}

/** The schema a result of this task must match, or undefined when the release defines none. */
function taskResultValidator(taskType: string, adcpVersion: string): ValidateFunction | undefined {
  // Delivery reports are notifications, not tool responses: the manifest's
  // task_result_resolution points them at the delivery webhook result.
  if (taskType === MEDIA_BUY_DELIVERY_TASK_TYPE) {
    return prepareMediaBuyDeliveryWebhookValidation(adcpVersion).validateResult;
  }
  return getValidator(taskType, 'sync', adcpVersion);
}

/**
 * Report envelope errors as result errors when only `result` failed. The
 * schema's own if/then (a rejected `get_products` result) adds a bare `if`
 * error at the root that names no field, so it does not count.
 */
function classifyEnvelopeErrors(errors: ErrorObject[] | null | undefined): ParseFailure {
  const fieldErrors = (errors ?? []).filter(error => error.keyword !== 'if');
  const isResultOnly = fieldErrors.length > 0 && fieldErrors.every(isResultError);
  const relevant = isResultOnly ? fieldErrors : fieldErrors.filter(error => !isResultError(error));
  return failure(
    isResultOnly ? 'webhook_result_invalid' : 'webhook_envelope_invalid',
    webhookSchemaDiagnostics(relevant.length > 0 ? relevant : errors)
  );
}

function isResultError(error: ErrorObject): boolean {
  return error.instancePath === RESULT_PATH || error.instancePath.startsWith(`${RESULT_PATH}/`);
}

function failure(code: MCPWebhookPayloadParseErrorCode, errors: readonly string[]): ParseFailure {
  return { ok: false, code, message: errors.join('; '), errors };
}
