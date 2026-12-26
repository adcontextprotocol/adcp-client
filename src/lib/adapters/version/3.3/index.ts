/**
 * Adapters between AdCP 4.0 (next line) and AdCP 3.3 (this key).
 *
 * AdCP 4.0 dropped the shorthand forms 3.x allows for some lists: a lone value
 * where 4.0 defines only the array. The array is valid in both, so nothing is
 * needed on the way down; on the way up a lone value is wrapped, so a 4.0
 * client or handler reads one shape. Creative asset slots are wrapped for every
 * tool by the translation chain itself (`translate.ts`).
 */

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

export const v33Adapters: ReadonlyArray<VersionAdapter> = [
  statusFilterAdapter('get_media_buys'),
  statusFilterAdapter('get_media_buy_delivery'),
  brandIdentityAdapter,
];
