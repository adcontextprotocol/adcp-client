/**
 * Logic shared by the property-list and collection-list serving helpers
 * (`property-lists.ts`, `collection-lists.ts`): per-list token checks, page
 * invariants, error envelopes and signed change notifications. Internal; the
 * public surface is the helpers in those two modules.
 */
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { ServerNotification, ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { WebhookEmitter, WebhookEmitParams, WebhookEmitResult } from './webhook-emitter';

/** Spec default for `pagination.max_results` on `get_property_list` and `get_collection_list`. */
export const DEFAULT_LIST_PAGE_MAX_RESULTS = 1000;
const LIST_TOKEN_HEADERS = ['authorization', 'x-adcp-auth'] as const;
const BEARER_TOKEN_PATTERN = /^Bearer ([^\s]+)$/i;
const LIST_CHANGE_SIGNING_PROFILE = 'adcp/webhook-signing/v1';
const LIST_CHANGE_SIGNATURE_MARKER = 'rfc9421';

export type ListTokenVerifier<TPrincipal> = (input: {
  listId: string;
  token: string;
}) => TPrincipal | null | false | Promise<TPrincipal | null | false>;

export type ListToolRequestExtra = Pick<
  RequestHandlerExtra<ServerRequest, ServerNotification>,
  'authInfo' | 'requestInfo'
>;

type HeaderValue = string | string[] | undefined;

function headerValues(headers: Record<string, HeaderValue>, name: string): HeaderValue[] {
  return Object.entries(headers)
    .filter(([key]) => key.toLowerCase() === name)
    .map(([, value]) => value);
}

/**
 * The single list token carried by the request, or undefined when it is
 * missing, duplicated or conflicting. A token that differs between the
 * Authorization bearer, x-adcp-auth and the transport's authInfo is a denial,
 * not a choice, so a second credential can never widen access.
 */
function readListToken(extra: ListToolRequestExtra): string | undefined {
  const headers = extra.requestInfo?.headers ?? {};
  for (const name of LIST_TOKEN_HEADERS) {
    const values = headerValues(headers, name);
    if (values.length > 1 || (values.length === 1 && typeof values[0] !== 'string')) return undefined;
  }
  const authorization = headerValues(headers, 'authorization')[0] as string | undefined;
  const bearer = authorization?.match(BEARER_TOKEN_PATTERN)?.[1];
  const adcpToken = headerValues(headers, 'x-adcp-auth')[0] as string | undefined;
  const tokens = [bearer, adcpToken, extra.authInfo?.token].filter((token): token is string => token !== undefined);
  if (!tokens.length || tokens.some(token => !token || token !== tokens[0])) return undefined;
  if (authorization !== undefined && !bearer) return undefined;
  return tokens[0];
}

/**
 * Verify the request's list token for this exact list. Returns the principal,
 * or undefined when access must be denied (verifier errors included).
 */
export async function authorizeListRequest<TPrincipal>(
  listId: string,
  extra: ListToolRequestExtra,
  verifyToken: ListTokenVerifier<TPrincipal>
): Promise<{ principal: TPrincipal } | undefined> {
  const token = readListToken(extra);
  if (token === undefined) return undefined;
  let principal: TPrincipal | null | false;
  try {
    principal = await verifyToken({ listId, token });
  } catch {
    return undefined;
  }
  if (principal === null || principal === false || principal === undefined) return undefined;
  return { principal };
}

interface ListPageRequest {
  list_id: string;
  resolve?: boolean;
  pagination?: { max_results?: number };
}

interface ListPageShape {
  listId: string;
  /** Resolved entries (`identifiers` or `collections`) of this page. */
  entries: readonly unknown[] | undefined;
  pagination?: { has_more: boolean; cursor?: string };
}

/** Reject a loaded page that would break the list's identity, size or cursor contract. */
export function assertValidListPage(request: ListPageRequest, page: ListPageShape): void {
  if (page.listId !== request.list_id) throw new Error('Invalid list identity');
  const resolving = request.resolve !== false;
  if (resolving && !Array.isArray(page.entries)) throw new Error('Missing resolved entries');
  const limit = request.pagination?.max_results ?? DEFAULT_LIST_PAGE_MAX_RESULTS;
  if (resolving && (page.entries?.length ?? 0) > limit) throw new Error('Invalid page size');
  if (page.pagination?.has_more && !page.pagination.cursor) throw new Error('Missing continuation cursor');
  if (!page.pagination?.has_more && page.pagination?.cursor) throw new Error('Unexpected continuation cursor');
}

/** Copy only the named own fields, so storage-only fields never reach the wire. */
export function pickOwnFields(source: object, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    keys.filter(key => Object.hasOwn(source, key)).map(key => [key, (source as Record<string, unknown>)[key]])
  );
}

export function listToolError(code: string, message: string, context?: unknown) {
  const payload = { status: 'failed', errors: [{ code, message }], ...(context !== undefined ? { context } : {}) };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

export interface ListChangedNotificationShape {
  list_id: string;
  list_name?: string;
  resolved_at: string;
  cache_valid_until?: string;
  change_summary?: object;
}

export type ListChangedDelivery = Pick<
  WebhookEmitParams,
  'url' | 'delivery_id' | 'retries' | 'attemptAuthorizationContext'
>;

export interface ListChangedEvent {
  event: 'property_list_changed' | 'collection_list_changed';
  /** The `change_summary` counters the event's schema defines. */
  countKeys: readonly string[];
  /** Prefix for validation errors, e.g. `Property-list`. */
  label: string;
}

function readChangeSummary(
  summary: object | undefined,
  { countKeys, label }: ListChangedEvent
): Record<string, unknown> | undefined {
  if (summary === undefined) return undefined;
  const counts = Object.fromEntries(
    Object.entries(pickOwnFields(summary, countKeys)).filter(([, count]) => count !== undefined)
  );
  for (const count of Object.values(counts)) {
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
      throw new TypeError(`${label} change counts must be nonnegative integers`);
  }
  return counts;
}

/** Validate a list-change summary and send it through the signed, retrying webhook kernel. */
export async function emitListChanged(
  emitter: WebhookEmitter,
  options: ListChangedDelivery & { notification: ListChangedNotificationShape },
  listEvent: ListChangedEvent
): Promise<WebhookEmitResult> {
  const { notification, ...delivery } = options;
  const dateTime = z.string().datetime({ offset: true });
  if (
    !notification.list_id ||
    !dateTime.safeParse(notification.resolved_at).success ||
    (notification.cache_valid_until !== undefined && !dateTime.safeParse(notification.cache_valid_until).success)
  ) {
    throw new TypeError(`${listEvent.label} notifications require a list_id and valid timestamps`);
  }
  const summary = readChangeSummary(notification.change_summary, listEvent);
  return emitter.emit({
    ...delivery,
    authentication: null,
    signingProfile: LIST_CHANGE_SIGNING_PROFILE,
    payload: {
      event: listEvent.event,
      list_id: notification.list_id,
      resolved_at: notification.resolved_at,
      ...(notification.list_name !== undefined ? { list_name: notification.list_name } : {}),
      ...(notification.cache_valid_until !== undefined ? { cache_valid_until: notification.cache_valid_until } : {}),
      ...(summary !== undefined ? { change_summary: summary } : {}),
      signature: LIST_CHANGE_SIGNATURE_MARKER,
    },
  });
}
