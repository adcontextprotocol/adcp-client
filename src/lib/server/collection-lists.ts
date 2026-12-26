import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CollectionListChangedWebhook } from '../types/core.generated';
import type { GetCollectionListRequest, GetCollectionListResponse } from '../types/tools.generated';
import { GetCollectionListRequestSchema, GetCollectionListResponseSchema } from '../types/schemas.generated';
import type { WebhookEmitter, WebhookEmitParams, WebhookEmitResult } from './webhook-emitter';
import { stripCtxMetadata } from './ctx-metadata/wire-shape';
import {
  assertValidListPage,
  authorizeListRequest,
  emitListChanged,
  listToolError,
  pickOwnFields,
  type ListChangedEvent,
} from './list-serving-shared';

const COLLECTION_LIST_FIELDS = [
  'list_id',
  'name',
  'description',
  'account',
  'base_collections',
  'filters',
  'brand',
  'webhook_url',
  'cache_duration_hours',
  'created_at',
  'updated_at',
  'collection_count',
] as const;

const RESOLVED_COLLECTION_FIELDS = [
  'collection_rid',
  'publisher_domain',
  'collection_id',
  'name',
  'genre',
  'genre_taxonomy',
  'kind',
] as const;

const COLLECTION_LIST_CHANGED_EVENT: ListChangedEvent = {
  event: 'collection_list_changed',
  countKeys: ['collections_added', 'collections_removed', 'total_collections'],
  label: 'Collection-list',
};

type ResolvedCollectionEntry = NonNullable<GetCollectionListResponse['collections']>[number];
type DistributionIdentifier = NonNullable<ResolvedCollectionEntry['distribution_ids']>[number];

export type CollectionListPage = Pick<
  GetCollectionListResponse,
  'list' | 'collections' | 'pagination' | 'resolved_at' | 'cache_valid_until' | 'coverage_gaps'
>;

export interface CollectionListToolOptions<TPrincipal> {
  /** Verify this token's access to this exact list on every request/page. Return null/false to deny access. */
  verifyToken: (input: {
    listId: string;
    token: string;
  }) => TPrincipal | null | false | Promise<TPrincipal | null | false>;
  /** Load an authorized page. Honor resolve:false without resolving collections. Cursors must be bound to the list and principal. */
  loadPage: (request: GetCollectionListRequest, principal: TPrincipal) => Promise<CollectionListPage>;
}

function toWireDistributionId(identifier: DistributionIdentifier): DistributionIdentifier {
  return { type: identifier.type, value: identifier.value };
}

function toWireCollection(collection: ResolvedCollectionEntry): Record<string, unknown> {
  return {
    ...pickOwnFields(collection, RESOLVED_COLLECTION_FIELDS),
    ...(collection.distribution_ids !== undefined
      ? { distribution_ids: collection.distribution_ids.map(toWireDistributionId) }
      : {}),
    ...(collection.content_rating !== undefined
      ? { content_rating: { system: collection.content_rating.system, rating: collection.content_rating.rating } }
      : {}),
  };
}

/** Undefined dimensions are allowed by the generated type but not by the wire schema, so they are dropped. */
function toWireCoverageGaps(gaps: NonNullable<CollectionListPage['coverage_gaps']>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(gaps)
      .filter((entry): entry is [string, DistributionIdentifier[]] => entry[1] !== undefined)
      .map(([dimension, identifiers]) => [dimension, identifiers.map(toWireDistributionId)])
  );
}

/** Project a loaded page onto the wire response; fields outside the spec never leave storage. */
function toWireCollectionListPage(page: CollectionListPage, request: GetCollectionListRequest) {
  return GetCollectionListResponseSchema.parse({
    list: pickOwnFields(page.list, COLLECTION_LIST_FIELDS),
    ...(page.collections !== undefined ? { collections: page.collections.map(toWireCollection) } : {}),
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
    ...(page.coverage_gaps !== undefined ? { coverage_gaps: toWireCoverageGaps(page.coverage_gaps) } : {}),
    status: 'completed',
    ...(request.resolve === false ? { collections: undefined, pagination: undefined } : {}),
    ...(request.context ? { context: request.context } : {}),
  });
}

/**
 * Register a read-only MCP `get_collection_list` tool using per-list tokens,
 * independently of normal platform account credentials. The collection-list
 * counterpart of `registerPropertyListTool`, with the same token rules:
 * tokens arrive through Authorization: Bearer or x-adcp-auth, never tool
 * arguments; conflicting credentials are denied; the verifier runs before
 * storage on every page. Mount on an MCP endpoint whose HTTP auth layer
 * permits list tokens through to this verifier.
 *
 * Returned collections keep only the fields `get_collection_list` defines, so
 * storage-only fields on the loaded page never reach the caller.
 */
export function registerCollectionListTool<TPrincipal>(
  server: McpServer,
  options: CollectionListToolOptions<TPrincipal>
) {
  return server.registerTool(
    'get_collection_list',
    {
      description: 'Retrieve an authorized collection list and a page of resolved collections.',
      inputSchema: GetCollectionListRequestSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (request, extra) => {
      const access = await authorizeListRequest(request.list_id, extra, options.verifyToken);
      if (!access) return listToolError('PERMISSION_DENIED', 'Collection list access denied.', request.context);
      try {
        const listRequest = request as GetCollectionListRequest;
        const page = await options.loadPage(listRequest, access.principal);
        assertValidListPage(listRequest, {
          listId: page.list.list_id,
          entries: page.collections,
          pagination: page.pagination,
        });
        const payload = toWireCollectionListPage(page, listRequest);
        stripCtxMetadata({ collection_list: payload.list });
        return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }], structuredContent: payload };
      } catch {
        // Storage exceptions can contain list tokens or upstream credentials.
        return listToolError('INTERNAL_ERROR', 'Collection list could not be loaded.', request.context);
      }
    }
  );
}

/** The summary a `collection_list_changed` webhook carries; the helper adds the envelope fields. */
export type CollectionListChangedNotification = Pick<
  CollectionListChangedWebhook,
  'list_id' | 'list_name' | 'resolved_at' | 'cache_valid_until' | 'change_summary'
>;

export type SendCollectionListChangedOptions = Pick<
  WebhookEmitParams,
  'url' | 'delivery_id' | 'retries' | 'attemptAuthorizationContext'
> & { notification: CollectionListChangedNotification };

/**
 * Send a summary-only `collection_list_changed` notification through the SDK's
 * signed, retrying delivery kernel. The collection-list counterpart of
 * `sendPropertyListChanged`: RFC 9421 signing, the `signature: 'rfc9421'`
 * compatibility marker, and an emitter-bound `idempotency_key`. Receivers
 * refresh through `get_collection_list`. Reuse delivery_id and notification
 * for retries.
 *
 * @throws TypeError when `list_id` is empty, a timestamp is not an RFC 3339
 * date-time, or a change count is not a nonnegative integer.
 */
export async function sendCollectionListChanged(
  emitter: WebhookEmitter,
  options: SendCollectionListChangedOptions
): Promise<WebhookEmitResult> {
  return emitListChanged(emitter, options, COLLECTION_LIST_CHANGED_EVENT);
}
