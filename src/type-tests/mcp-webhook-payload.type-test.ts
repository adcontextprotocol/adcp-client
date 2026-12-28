import {
  parseMCPWebhookPayload,
  type MCPWebhookPayloadParseErrorCode,
  type MCPWebhookResultValidation,
} from '../lib/webhooks';
import type { AdCPAsyncResponseData, MCPWebhookPayload, TaskType } from '../lib/types/core.generated';

const parsed = parseMCPWebhookPayload('{}', { adcpVersion: '3.3' });
if (parsed.ok) {
  const taskType: TaskType = parsed.taskType;
  const envelope: MCPWebhookPayload = parsed.envelope;
  const result: AdCPAsyncResponseData | undefined = parsed.result;
  const validation: MCPWebhookResultValidation = parsed.resultValidation;
  // @ts-expect-error A success carries no error code.
  const code = parsed.code;
  void [taskType, envelope, result, validation, code];
} else {
  const code: MCPWebhookPayloadParseErrorCode = parsed.code;
  const errors: readonly string[] = parsed.errors;
  // @ts-expect-error A failure carries no result.
  const result = parsed.result;
  void [code, errors, result];
}
