/**
 * The AdCP 4.0 to 3.3 renames, as data.
 *
 * 4.0.0-beta.1 renames these fields and values without changing what they
 * mean, so a 4.0 payload reaches a 3.x peer under the 3.x names and the other
 * way round. The listing renames (adcontextprotocol/adcp#9543) are not here:
 * they arrive in a later 4.0 prerelease and follow the release's schemas (see
 * `listing-renames-4-0.ts`).
 */

import type { ReleaseFieldRename, ReleaseRenameMap, ReleaseValueRename } from './renames';

/** `effective_at` replaces `implementation_date` on the responses that change an agreement. */
const EFFECTIVE_AT: ReleaseFieldRename[] = ['control_media_buy', 'update_media_buy', 'update_rights'].map(tool => ({
  tool,
  direction: 'response',
  newer: 'effective_at',
  older: 'implementation_date',
}));

/** `created_date` / `updated_date` / `assigned_date` held timestamps; 4.0 names them `*_at`. */
const CREATIVE_TIMESTAMPS: ReleaseFieldRename[] = [
  ['creatives[].created_at', 'creatives[].created_date'],
  ['creatives[].updated_at', 'creatives[].updated_date'],
  [
    'creatives[].assignments.assigned_packages[].assigned_at',
    'creatives[].assignments.assigned_packages[].assigned_date',
  ],
].map(([newer, older]) => ({ tool: 'list_creatives', direction: 'response', newer: newer!, older: older! }));

/** An out-of-home posting's calendar date was called `occurred_at`. */
const POSTING_DATES: ReleaseFieldRename[] = ['get_media_buy_delivery', 'get_creative_delivery'].map(tool => ({
  tool,
  direction: 'response',
  newer: '**.postings[].occurred_date',
  older: '**.postings[].occurred_at',
}));

const CREATIVE_FIELD_VALUES: ReleaseValueRename[] = (
  [
    ['request', 'sort.field'],
    ['request', 'fields[]'],
    ['response', 'query_summary.sort_applied.field'],
  ] as const
).flatMap(([direction, path]) => [
  { tool: 'list_creatives', direction, path, newer: 'created_at', older: 'created_date' },
  { tool: 'list_creatives', direction, path, newer: 'updated_at', older: 'updated_date' },
]);

/** The page, channel or profile the ads run as (adcontextprotocol/adcp#9744). */
const CONNECTION_TYPES: ReleaseValueRename[] = (['request', 'response'] as const).map(direction => ({
  tool: '*',
  direction,
  path: '**.connection_type',
  newer: 'advertiser_identity',
  older: 'publisher_identity',
}));

/** 3.3 added these beside the value they replace; 4.0 removed the old one. */
const PASSED_VERDICTS: ReleaseValueRename[] = (
  [
    ['calibrate_content', 'verdict'],
    ['validate_content_delivery', 'results[].verdict'],
    ['get_media_buy_artifacts', 'artifacts[].local_verdict'],
  ] as const
).map(([tool, path]) => ({
  tool,
  direction: 'response',
  path,
  newer: 'passed',
  older: 'pass',
  olderAcceptsNewer: true,
}));

const MATCH_KEYS: ReleaseValueRename = {
  tool: '*',
  direction: 'response',
  path: '**.onboarder.match_keys[]',
  newer: 'full_name',
  older: 'name',
  olderAcceptsNewer: true,
};

export const RELEASE_RENAMES_4_0: ReleaseRenameMap = {
  newer: '4.0',
  older: '3.3',
  renames: [...EFFECTIVE_AT, ...CREATIVE_TIMESTAMPS, ...POSTING_DATES],
  values: [...CREATIVE_FIELD_VALUES, ...CONNECTION_TYPES, ...PASSED_VERDICTS, MATCH_KEYS],
};
