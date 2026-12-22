import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { GetPropertyListRequest, GetPropertyListResponse } from '../types/tools.generated';
import { GetPropertyListRequestSchema, GetPropertyListResponseSchema } from '../types/schemas.generated';
import type { WebhookEmitter, WebhookEmitParams, WebhookEmitResult } from './webhook-emitter';
import { stripCtxMetadata } from './ctx-metadata/wire-shape';
import {
  assertValidListPage,
  authorizeListRequest,
  emitListChanged,
  listToolError,
  pickOwnFields,
  type ListChangedEvent,
} from './inventory-list-shared';

const PROPERTY_LIST_FIELDS = [
  'list_id',
  'name',
  'description',
  'account',
  'base_properties',
  'filters',
  'brand',
  'webhook_url',
  'cache_duration_hours',
  'created_at',
  'updated_at',
  'property_count',
  'pricing_options',
] as const;

const PROPERTY_LIST_CHANGED_EVENT: ListChangedEvent = {
  event: 'property_list_changed',
  countKeys: ['properties_added', 'properties_removed', 'total_properties'],
  label: 'Property-list',
};

export type PropertyListPage = Pick<
  GetPropertyListResponse,
  'list' | 'identifiers' | 'pagination' | 'resolved_at' | 'cache_valid_until' | 'coverage_gaps'
>;

export interface PropertyListToolOptions<TPrincipal> {
  /** Verify this token's access to this exact list on every request/page. Return null/false to deny access. */
  verifyToken: (input: {
    listId: string;
    token: string;
  }) => TPrincipal | null | false | Promise<TPrincipal | null | false>;
  /** Load an authorized page. Honor resolve:false without resolving identifiers. Cursors must be bound to the list and principal. */
  loadPage: (request: GetPropertyListRequest, principal: TPrincipal) => Promise<PropertyListPage>;
}

/**
 * Register a read-only MCP tool using per-list tokens, independently of normal
 * platform account credentials. Tokens arrive through Authorization: Bearer
 * or x-adcp-auth, never tool arguments. Mount on an MCP endpoint whose HTTP
 * auth layer permits list tokens through to this verifier.
 */
export function registerPropertyListTool<TPrincipal>(server: McpServer, options: PropertyListToolOptions<TPrincipal>) {
  return server.registerTool(
    'get_property_list',
    {
      description: 'Retrieve an authorized property list and a page of resolved identifiers.',
      inputSchema: GetPropertyListRequestSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (request, extra) => {
      const access = await authorizeListRequest(request.list_id, extra, options.verifyToken);
      if (!access) return listToolError('PERMISSION_DENIED', 'Property list access denied.', request.context);
      try {
        const page = await options.loadPage(request as GetPropertyListRequest, access.principal);
        assertValidListPage(request, {
          listId: page.list.list_id,
          entries: page.identifiers,
          pagination: page.pagination,
        });
        const payload = GetPropertyListResponseSchema.parse({
          list: pickOwnFields(page.list, PROPERTY_LIST_FIELDS),
          ...(page.identifiers !== undefined
            ? { identifiers: page.identifiers.map(identifier => ({ type: identifier.type, value: identifier.value })) }
            : {}),
          ...(page.pagination !== undefined
            ? {
                pagination: {
                  has_more: page.pagination.has_more,
                  cursor: page.pagination.cursor,
                  total_count: page.pagination.total_count,
                },
              }
            : {}),
          ...(page.resolved_at !== undefined ? { resolved_at: page.resolved_at } : {}),
          ...(page.cache_valid_until !== undefined ? { cache_valid_until: page.cache_valid_until } : {}),
          ...(page.coverage_gaps !== undefined ? { coverage_gaps: page.coverage_gaps } : {}),
          status: 'completed',
          ...(request.resolve === false ? { identifiers: undefined, pagination: undefined } : {}),
          ...(request.context ? { context: request.context } : {}),
        });
        stripCtxMetadata({ property_list: payload.list });
        return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }], structuredContent: payload };
      } catch {
        // Storage exceptions can contain list tokens or upstream credentials.
        return listToolError('INTERNAL_ERROR', 'Property list could not be loaded.', request.context);
      }
    }
  );
}

export interface PropertyListChangedNotification {
  list_id: string;
  list_name?: string;
  resolved_at: string;
  cache_valid_until?: string;
  change_summary?: { properties_added?: number; properties_removed?: number; total_properties?: number };
}

export type SendPropertyListChangedOptions = Pick<
  WebhookEmitParams,
  'url' | 'delivery_id' | 'retries' | 'attemptAuthorizationContext'
> & { notification: PropertyListChangedNotification };

/** Send a summary-only notification through the SDK's signed, retrying delivery kernel. Reuse delivery_id and notification for retries. */
export async function sendPropertyListChanged(
  emitter: WebhookEmitter,
  options: SendPropertyListChangedOptions
): Promise<WebhookEmitResult> {
  return emitListChanged(emitter, options, PROPERTY_LIST_CHANGED_EVENT);
}
