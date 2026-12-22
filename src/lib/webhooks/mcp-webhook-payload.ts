import type { ErrorObject, ValidateFunction } from 'ajv';
import type { AdCPAsyncResponseData, MCPWebhookPayload, TaskType } from '../types/core.generated';
import { ConfigurationError } from '../errors';
import { resolveAdcpVersion } from '../utils/adcp-version-config';
import { getSchemaValidatorByRef, getValidator } from '../validation/schema-loader';
import { prepareMediaBuyDeliveryWebhookValidation } from './media-buy-delivery';
import { decodeWebhookJsonBody, WEBHOOK_BODY_LIMITS_MESSAGE, webhookSchemaDiagnostics } from './webhook-json-body';

const MCP_WEBHOOK_PAYLOAD_SCHEMA_REF = 'core/mcp-webhook-payload.json';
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
  /** Trusted release negotiated with the sender. Defaults to the SDK pin; never read from the body. */
  adcpVersion?: string;
}

export type MCPWebhookPayloadParseErrorCode =
  | 'webhook_envelope_invalid'
  | 'webhook_unknown_task_type'
  | 'webhook_result_invalid';

/**
 * Which schema judged `result`:
 * - `task_response`: a completed/failed result, validated against the response schema of the envelope's `task_type`
 *   (for `media_buy_delivery`, the delivery webhook result schema), in addition to the envelope schema;
 * - `async_response_data`: an interim result, validated by the envelope schema only. That union is structural, so
 *   it does not prove which task's status-specific body the result is;
 * - `none`: the envelope carries no `result`.
 */
export type MCPWebhookResultSchema = 'task_response' | 'async_response_data' | 'none';

export type MCPWebhookPayloadParseResult =
  | {
      ok: true;
      adcpVersion: string;
      taskType: TaskType;
      resultSchema: MCPWebhookResultSchema;
      envelope: MCPWebhookPayload;
      result: AdCPAsyncResponseData | undefined;
    }
  | { ok: false; code: MCPWebhookPayloadParseErrorCode; message: string; errors: readonly string[] };

/**
 * Validate an ALREADY AUTHENTICATED MCP webhook body against the selected
 * release, dispatching `result` by the envelope's `task_type`.
 *
 * The exported `MCPWebhookPayloadSchema` (and `core/mcp-webhook-payload.json`)
 * validate `result` against an untagged union of every task's async results,
 * so a result passes when any task's schema accepts it. This helper also
 * enforces what that schema delegates to callers: a completed or failed
 * `result` MUST match the response schema of the envelope's `task_type`.
 * Interim results (`working`, `submitted`, `input-required`, ...) are accepted
 * exactly as the release's envelope schema accepts them.
 *
 * It performs no signature, sender, registration or replay verification:
 * verify the original request bytes first, and select `adcpVersion` from
 * trusted seller state. A `task_type` the release has no response schema for
 * returns `webhook_unknown_task_type`. An invalid or unbundled `adcpVersion`
 * throws `ConfigurationError`. For delivery reports, including bare reports
 * and AdCP 3.0 envelopes, prefer `parseMediaBuyDeliveryWebhook`.
 */
export function parseMCPWebhookPayload(
  body: unknown,
  options: ParseMCPWebhookPayloadOptions = {}
): MCPWebhookPayloadParseResult {
  const adcpVersion = resolveAdcpVersion(options.adcpVersion);
  const validateEnvelope = getSchemaValidatorByRef(MCP_WEBHOOK_PAYLOAD_SCHEMA_REF, adcpVersion);
  if (!validateEnvelope) {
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
  const validateTaskResponse = taskResponseValidator(taskType, adcpVersion);
  if (!validateTaskResponse) {
    return failure('webhook_unknown_task_type', [`AdCP ${adcpVersion} defines no response schema for this task_type.`]);
  }
  const isTerminal = result !== undefined && TERMINAL_RESULT_STATUSES.has(status);
  if (isTerminal && !validateTaskResponse(result)) {
    return failure('webhook_result_invalid', webhookSchemaDiagnostics(validateTaskResponse.errors, 'result'));
  }
  if (!validateEnvelope(envelope)) return envelopeFailure(validateEnvelope.errors);
  return {
    ok: true,
    adcpVersion,
    taskType: taskType as TaskType,
    resultSchema: result === undefined ? 'none' : isTerminal ? 'task_response' : 'async_response_data',
    envelope: envelope as unknown as MCPWebhookPayload,
    result: result as AdCPAsyncResponseData | undefined,
  };
}

/** The schema a terminal result of this task must match, or undefined when the release defines none. */
function taskResponseValidator(taskType: string, adcpVersion: string): ValidateFunction | undefined {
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
function envelopeFailure(
  errors: ErrorObject[] | null | undefined
): Extract<MCPWebhookPayloadParseResult, { ok: false }> {
  const fieldErrors = (errors ?? []).filter(error => error.keyword !== 'if');
  const isResultOnly =
    fieldErrors.length > 0 &&
    fieldErrors.every(error => error.instancePath === RESULT_PATH || error.instancePath.startsWith(`${RESULT_PATH}/`));
  return failure(
    isResultOnly ? 'webhook_result_invalid' : 'webhook_envelope_invalid',
    webhookSchemaDiagnostics(fieldErrors.length > 0 ? fieldErrors : errors)
  );
}

function failure(
  code: MCPWebhookPayloadParseErrorCode,
  errors: readonly string[]
): Extract<MCPWebhookPayloadParseResult, { ok: false }> {
  return { ok: false, code, message: errors.join('; '), errors };
}
