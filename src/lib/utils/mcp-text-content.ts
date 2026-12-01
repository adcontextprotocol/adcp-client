/**
 * MCP text-content payload parsing.
 *
 * An MCP tool result MAY carry the AdCP envelope as a JSON string in its
 * `content` array instead of `structuredContent`. The response unwrapper has
 * always fallen back to that text when no `structuredContent` is present, so
 * every reader of the same response — payload, task status, task handle — has
 * to agree on one parse. When they didn't, a seller that returned
 * `{"status":"submitted","task_id":"t1"}` as text got reported `completed` by
 * `ProtocolResponseParser.getStatus` while `extractResponseData` returned
 * `status: 'submitted'` from the identical bytes, and the buyer kept no task
 * to poll. See adcp-client#3833.
 *
 * This module is the single parse. Keep it dependency-free: it is imported by
 * both `utils/response-unwrapper` and `core/ProtocolResponseParser`.
 */

/**
 * Outcome of reading the first text item out of an MCP `content` array.
 *
 * - `none` — not an array, no `text` item, or an empty `text` string.
 * - `json` — the text parsed as JSON; `payload` is whatever it parsed to
 *   (object, array, string, number, boolean or `null`).
 * - `invalid` — there was text, but it is not JSON. `text` is carried so
 *   callers can quote it in a diagnostic.
 */
export type McpTextContentOutcome =
  | { kind: 'none' }
  | { kind: 'json'; payload: unknown; text: string }
  | { kind: 'invalid'; text: string };

const NONE: McpTextContentOutcome = { kind: 'none' };

/**
 * Read and parse the first `type: 'text'` item of an MCP `content` array.
 *
 * Matches the unwrapper's historical selection rule exactly: the *first* text
 * item wins, and a falsy `text` is treated as no text at all.
 */
export function readMcpTextContent(content: unknown): McpTextContentOutcome {
  if (!Array.isArray(content)) return NONE;

  const textContent = content.find(
    (item: unknown) => item != null && typeof item === 'object' && (item as { type?: unknown }).type === 'text'
  ) as { text?: unknown } | undefined;

  const text = textContent?.text;
  if (typeof text !== 'string' || text.length === 0) return NONE;

  try {
    return { kind: 'json', payload: JSON.parse(text), text };
  } catch {
    return { kind: 'invalid', text };
  }
}

/**
 * Parse the AdCP payload an MCP response carries as text content, or
 * `undefined` when the response has no text item or the text is not JSON.
 *
 * Callers that need to tell "no text" apart from "text that isn't JSON"
 * should use {@link readMcpTextContent} instead.
 */
export function parseMcpTextContentPayload(content: unknown): unknown {
  const outcome = readMcpTextContent(content);
  return outcome.kind === 'json' ? outcome.payload : undefined;
}

/**
 * Parse the AdCP envelope an MCP response carries as text content, but only
 * when `structuredContent` is absent.
 *
 * This mirrors `unwrapMCPResponse`'s precedence: `structuredContent` is the
 * payload when present, and text content is then only a human-readable
 * `_message`. Returns `undefined` for A2A responses, for MCP responses that
 * carry `structuredContent`, and for text that is not JSON.
 */
export function parseMcpTextEnvelope(response: unknown): unknown {
  if (response == null || typeof response !== 'object' || Array.isArray(response)) return undefined;
  const record = response as { structuredContent?: unknown; content?: unknown };
  if (record.structuredContent !== undefined && record.structuredContent !== null) return undefined;
  return parseMcpTextContentPayload(record.content);
}
