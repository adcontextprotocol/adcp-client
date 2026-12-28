import type { ErrorObject } from 'ajv';
import { TextDecoder } from 'node:util';
import { assertAccountChangeJsonSize } from '../client/account-change-json';

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_DIAGNOSTICS = 20;
const MAX_PATH_SEGMENT_LENGTH = 80;

/** @internal Shown when a webhook body cannot be decoded within the limits. */
export const WEBHOOK_BODY_LIMITS_MESSAGE = 'Webhook body must be valid JSON within 16 MiB and 64 nesting levels.';

/**
 * @internal Decode raw bytes, a JSON string or an already parsed value into a
 * detached copy, within the body size and nesting limits. Returns `undefined`
 * when the body is not valid JSON or exceeds a limit.
 */
export function decodeWebhookJsonBody(body: unknown): { value: unknown } | undefined {
  try {
    let parsed: unknown = body;
    if (typeof body === 'string' || body instanceof Uint8Array) {
      if ((typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength) > MAX_BODY_BYTES) return undefined;
      parsed = JSON.parse(
        typeof body === 'string' ? body : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body)
      );
    }
    assertAccountChangeJsonSize(parsed, MAX_BODY_BYTES);
    return { value: structuredClone(parsed) };
  } catch {
    return undefined;
  }
}

/**
 * @internal Readable schema diagnostics that name field paths but never echo
 * values, so they are safe to return in a 400 response.
 */
export function webhookSchemaDiagnostics(errors: ErrorObject[] | null | undefined, prefix = ''): string[] {
  if (!errors?.length) return [`${prefix || 'body'} is invalid`];
  return errors.slice(0, MAX_DIAGNOSTICS).map(error => {
    const fields = error.instancePath
      .split('/')
      .slice(1)
      .map(field => field.replace(/~1/g, '/').replace(/~0/g, '~'));
    if (error.keyword === 'required' && typeof error.params.missingProperty === 'string')
      fields.push(error.params.missingProperty);
    if (error.keyword === 'additionalProperties' && typeof error.params.additionalProperty === 'string')
      fields.push(error.params.additionalProperty);
    let path = prefix;
    for (const field of fields) {
      const bounded = field.length > MAX_PATH_SEGMENT_LENGTH ? field.slice(0, MAX_PATH_SEGMENT_LENGTH) + '…' : field;
      path += /^(0|[1-9][0-9]*)$/.test(bounded)
        ? `[${bounded}]`
        : /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(bounded)
          ? `${path ? '.' : ''}${bounded}`
          : `[${JSON.stringify(bounded)}]`;
    }
    return `${path || 'body'} ${error.keyword === 'required' ? 'is required' : (error.message ?? 'is invalid')}`;
  });
}
