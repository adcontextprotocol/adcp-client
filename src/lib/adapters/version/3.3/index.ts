/**
 * Adapters between AdCP 4.0 (next line) and AdCP 3.3 (this key).
 *
 * AdCP 4.0 dropped the shorthand forms 3.x allows for some lists: a lone value
 * where 4.0 defines only the array. The array is valid in both, so nothing is
 * needed on the way down; on the way up a lone value is wrapped, so a 4.0
 * client or handler reads one shape. Creative asset slots are wrapped for every
 * tool by the translation chain itself (`translate.ts`), as are the forms that
 * can appear in several tools (`forms-4-0.ts`).
 */

import { getMediaBuyDeliveryAdapter } from '../3.1/delivery';
import type { VersionAdapter, VersionDrift } from '../types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function wrapDrift(toolName: string, fields: string[]): VersionDrift {
  return {
    type: 'single_value_wrapped',
    message: `${toolName}: AdCP 4.0 defines ${fields.join(', ')} as an array; the single value was wrapped.`,
    movedFields: fields.map(field => ({ from: field, to: `${field}[0]` })),
  };
}

/** `status_filter: 'active'` becomes `status_filter: ['active']`. */
function statusFilterAdapter(toolName: string): VersionAdapter {
  return {
    toolName,
    upgradeRequest(params) {
      if (!isRecord(params) || typeof params.status_filter !== 'string') return { params };
      return {
        params: { ...params, status_filter: [params.status_filter] },
        drift: wrapDrift(toolName, ['status_filter']),
      };
    },
  };
}

/** Each of a brand's `colors` roles becomes a list. */
const brandIdentityAdapter: VersionAdapter = {
  toolName: 'get_brand_identity',
  adaptResponse(data) {
    if (!isRecord(data) || !isRecord(data.colors)) return { data };
    const single = Object.entries(data.colors).filter(([, value]) => typeof value === 'string');
    if (single.length === 0) return { data };
    const colors = { ...data.colors, ...Object.fromEntries(single.map(([role, value]) => [role, [value]])) };
    return {
      data: { ...data, colors },
      drift: wrapDrift(
        'get_brand_identity',
        single.map(([role]) => `colors.${role}`)
      ),
    };
  },
};

/** The page size limit 3.x sets on the deprecated top-level `max_results`. */
const MAX_PAGE_SIZE = 100;

/**
 * `max_results` was the page size when `pagination` didn't set one. Every 3.x
 * release honors `pagination.max_results`, so nothing is needed on the way down.
 */
const getSignalsAdapter: VersionAdapter = {
  toolName: 'get_signals',
  upgradeRequest(params) {
    if (!isRecord(params) || typeof params.max_results !== 'number') return { params };
    const { max_results, ...rest } = params;
    const pagination = isRecord(params.pagination) ? params.pagination : {};
    if (pagination.max_results !== undefined) return { params };
    return {
      params: { ...rest, pagination: { ...pagination, max_results: Math.min(max_results, MAX_PAGE_SIZE) } },
      drift: {
        type: 'version_fields_renamed',
        message: 'get_signals: AdCP 4.0 takes the page size only in pagination.max_results; max_results was moved.',
        movedFields: [{ from: 'max_results', to: 'pagination.max_results' }],
      },
    };
  },
};

/** 3.1 to 3.3 want `pagination.total` and `total_count` with the same value; 4.0 kept only `total_count`. */
const getCreativeDeliveryAdapter: VersionAdapter = {
  toolName: 'get_creative_delivery',
  adaptResponse: data => copyPaginationCount(data, 'total', 'total_count'),
  downgradeResponse: data => copyPaginationCount(data, 'total_count', 'total'),
};

function copyPaginationCount(data: unknown, from: string, to: string): { data: unknown; drift?: VersionDrift } {
  if (!isRecord(data) || !isRecord(data.pagination)) return { data };
  if (data.pagination[from] === undefined || data.pagination[to] !== undefined) return { data };
  return {
    data: { ...data, pagination: { ...data.pagination, [to]: data.pagination[from] } },
    drift: {
      type: 'version_fields_renamed',
      message: `get_creative_delivery: pagination.${from} was copied to pagination.${to}.`,
      movedFields: [{ from: `pagination.${from}`, to: `pagination.${to}` }],
    },
  };
}

/**
 * The response-wide `currency`, optional since 3.2, belongs to each buy in 4.0.
 * On the way down 3.2 and 3.3 don't need it, and the 3.1 adapter restores it
 * for the releases that do.
 */
const deliveryAdapter: VersionAdapter = {
  ...statusFilterAdapter('get_media_buy_delivery'),
  adaptResponse: getMediaBuyDeliveryAdapter.adaptResponse!,
};

export const v33Adapters: ReadonlyArray<VersionAdapter> = [
  statusFilterAdapter('get_media_buys'),
  deliveryAdapter,
  brandIdentityAdapter,
  getSignalsAdapter,
  getCreativeDeliveryAdapter,
];
