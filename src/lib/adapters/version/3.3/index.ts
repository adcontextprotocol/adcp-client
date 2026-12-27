/**
 * Adapters between AdCP 4.0 (next line) and AdCP 3.3 (this key).
 *
 * AdCP 4.0 dropped the shorthand forms 3.x allows for some lists: a lone value
 * where 4.0 defines only the array. The array is valid in both, so nothing is
 * needed on the way down; on the way up a lone value is wrapped, so a 4.0
 * client or handler reads one shape. Creative asset slots are wrapped for every
 * tool by the translation chain itself (`translate.ts`), and so are the forms
 * below that any tool's payload can hold. Fields and values with a new name are
 * in `release-renames-4-0.ts`.
 */

import type { Direction } from '../../../validation/schema-loader';
import { getMediaBuyDeliveryAdapter } from '../3.1/delivery';
import { atAnyDepth, isRecord } from '../renames';
import { mapPayloadStrings } from '../schema-projection';
import type { VersionAdapter, VersionDrift } from '../types';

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

/** The roles the schema defines. A seller's own role may have any form. */
const COLOR_ROLES: ReadonlySet<string> = new Set(['primary', 'secondary', 'accent', 'background', 'text']);

/** Each of a brand's `colors` roles becomes a list. */
const brandIdentityAdapter: VersionAdapter = {
  toolName: 'get_brand_identity',
  adaptResponse(data) {
    if (!isRecord(data) || !isRecord(data.colors)) return { data };
    const single = Object.entries(data.colors).filter(
      ([role, value]) => COLOR_ROLES.has(role) && typeof value === 'string'
    );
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
 * `webhook_url: null` removes a list's webhook in 4.0. The 3.x text says to send
 * an empty string, which the 3.x schemas refuse as they refuse `null`.
 */
function listWebhookAdapter(toolName: string): VersionAdapter {
  return {
    toolName,
    adaptRequest(params) {
      if (!isRecord(params) || params.webhook_url !== null) return { params };
      return {
        params,
        refused: [
          {
            path: 'webhook_url',
            value: 'webhook_url: null',
            suggestion:
              'AdCP 3.x has no value for removing a webhook that its schema accepts. Its text says to send an empty ' +
              "string: if this seller takes one, send webhook_url: '', which a client with " +
              "validation.requests: 'strict' refuses. Leave webhook_url out to keep the webhook.",
          },
        ],
      };
    },
  };
}

/** A plan's version counts its accepted syncs, so 0 says that there is none yet. */
const NO_PLAN_VERSION = 0;

/**
 * 3.x requires `version` on every plan of a `sync_plans` answer. 4.0 leaves it
 * out of an `error` row when the plan never existed. An `active` row without
 * one is the handler's mistake and stays invalid.
 */
const syncPlansAdapter: VersionAdapter = {
  toolName: 'sync_plans',
  // 3.3 allows other fields on a plan, and these say why it failed. The 3.2 step moves them.
  keepUndeclared: /^plans\[\d+\]\.errors$/,
  downgradeResponse(data) {
    if (!isRecord(data) || !Array.isArray(data.plans)) return { data };
    const added: string[] = [];
    const plans = data.plans.map((plan: unknown, index) => {
      if (!isRecord(plan) || plan.status !== 'error' || plan.version !== undefined) return plan;
      added.push(`plans[${index}].version`);
      return { ...plan, version: NO_PLAN_VERSION };
    });
    if (added.length === 0) return { data };
    return {
      data: { ...data, plans },
      drift: {
        type: 'version_required_fields_added',
        message:
          `sync_plans: AdCP 3.x requires a version on every plan; ${added.join(', ')} was set to ` +
          `${NO_PLAN_VERSION}, because the plan has none yet.`,
        addedFields: added,
      },
    };
  },
};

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
  syncPlansAdapter,
  listWebhookAdapter('update_property_list'),
  listWebhookAdapter('update_collection_list'),
];

type Move = { from: string; to: string };

/**
 * The audience of an evidence record as 4.0 reads it. The record's
 * `content_digest` covers it, so this is the one covered object that is
 * changed: with a lone value, a 4.0 reader could not use it at all. Returns the
 * record itself when its value is a list, a range or absent.
 */
export function withAudienceList(record: Record<string, unknown>): Record<string, unknown> {
  // `core/audience-characteristic.json`, the audience of an evidence record.
  const audience = record.audience;
  if (!isRecord(audience) || typeof audience.dimension !== 'string' || !isScalar(audience.value)) return record;
  return { ...record, audience: { ...audience, value: [audience.value] } };
}

export const AUDIENCE_LIST_MOVE: Move = { from: '**.audience.value', to: '**.audience.value[0]' };

/** A lone audience value, `demographics: true` and a lone re-quote field become lists and objects. */
export function expandShorthands<T>(payload: T): { value: T; moved: Move[] } {
  const moved = new Map<string, Move>();
  const report = (from: string, to: string): void => void moved.set(from, { from, to });
  const value = atAnyDepth(payload, node => {
    if (!isRecord(node)) return node;
    let next = withAudienceList(node);
    if (next !== node) report(AUDIENCE_LIST_MOVE.from, AUDIENCE_LIST_MOVE.to);
    // `true` was the 3.2 shorthand for `{ age: true }`, in overlay support and requirements.
    if (node.demographics === true) {
      next = { ...next, demographics: { age: true } };
      report('**.demographics=true', '**.demographics.age=true');
    }
    const { code, details } = node;
    if (code === 'REQUOTE_REQUIRED' && isRecord(details) && typeof details.envelope_field === 'string') {
      next = { ...next, details: { ...details, envelope_field: [details.envelope_field] } };
      report('**.details.envelope_field', '**.details.envelope_field[0]');
    }
    return next;
  }) as T;
  return { value, moved: [...moved.values()] };
}

function isScalar(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

/**
 * `RATE_LIMITED` with `scope: 'global'` became `'all'` in 3.3, which accepts
 * both; 4.0 accepts only `'all'` and 3.2 only `'global'`.
 */
export function renameRateLimitScope<T>(payload: T, to: 'all' | 'global'): { value: T; moved: Move[] } {
  const from = to === 'all' ? 'global' : 'all';
  let renamed = false;
  const value = atAnyDepth(payload, node => {
    if (!isRecord(node) || node.code !== 'RATE_LIMITED' || !isRecord(node.details) || node.details.scope !== from) {
      return node;
    }
    renamed = true;
    return { ...node, details: { ...node.details, scope: to } };
  }) as T;
  return { value, moved: renamed ? [{ from: `**.details.scope=${from}`, to: `**.details.scope=${to}` }] : [] };
}

/**
 * Write timestamps in UTC, as 4.0 requires (`core/timestamp.json`); 3.x also
 * allows a numeric offset. The instant doesn't change.
 */
export function timestampsInUtc<T>(
  toolName: string,
  direction: Direction,
  payload: T,
  version: string
): { value: T; drift?: VersionDrift } {
  const moved: Move[] = [];
  const value = payloadTimestamps(toolName, direction, payload, version, (path, sent) => {
    const utc = timestampInUtc(sent);
    if (utc !== sent) moved.push({ from: `${path}=${sent}`, to: `${path}=${utc}` });
    return utc;
  });
  if (moved.length === 0) return { value: payload };
  return {
    value,
    drift: {
      type: 'timestamps_in_utc',
      message: `${toolName}: AdCP 4.0 timestamps are in UTC; ${moved.length} with a numeric offset were converted.`,
      movedFields: moved,
    },
  };
}

/** RFC 3339 date-time as AdCP 3.x accepts it: any case, any offset. */
const DATE_TIME = /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2}:\d{2})(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
/** The form AdCP 4.0 requires. */
const UTC_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** `core/timestamp.json` in every release that has it. */
const TIMESTAMP_PATTERN = '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$';

/**
 * The same instant as `YYYY-MM-DDTHH:MM:SS[.fraction]Z`, every fraction digit
 * kept. A string that isn't a real date-time is returned as is.
 */
export function timestampInUtc(value: string): string {
  if (UTC_DATE_TIME.test(value)) return value;
  const match = DATE_TIME.exec(value);
  if (!match) return value;
  const [, date, time, fraction = '', zone] = match;
  const local = new Date(`${date}T${time}Z`);
  // A leap second, or a day the month doesn't have, has no exact Date.
  if (Number.isNaN(local.getTime()) || local.toISOString() !== `${date}T${time}.000Z`) return value;
  const offset = /^[Zz]$/.test(zone!) ? 0 : minutes(zone!);
  const utc = new Date(local.getTime() - offset * 60_000);
  if (Number.isNaN(utc.getTime()) || utc.getUTCFullYear() < 0 || utc.getUTCFullYear() > 9999) return value;
  return `${utc.toISOString().slice(0, 19)}${fraction}Z`;
}

function minutes(zone: string): number {
  const sign = zone.startsWith('-') ? -1 : 1;
  return sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6)));
}

/** Copy-on-write: pass every timestamp the `version` schema declares through `map`. */
function payloadTimestamps<T>(
  toolName: string,
  direction: Direction,
  payload: T,
  version: string,
  map: (path: string, value: string) => string
): T {
  return mapPayloadStrings(toolName, direction, payload, version, {
    matches: value => !UTC_DATE_TIME.test(value) && DATE_TIME.test(value),
    declared: schema => schema.pattern === TIMESTAMP_PATTERN,
    map,
  });
}
