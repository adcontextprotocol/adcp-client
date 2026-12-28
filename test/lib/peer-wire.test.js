/**
 * What an AdCP 3.x peer receives doesn't change while the SDK's own types move
 * to AdCP 4.0. The same handler answers and the same application requests are
 * run through this checkout and compared with what a published release sent
 * (`test/fixtures/peer-wire`): for every tool the 3.3 bundle defines, to peers
 * on 3.0, 3.1, 3.2 and 3.3, through the conversion alone and end to end.
 *
 * Most inputs are in the 3.3 form, because the baseline has to understand them
 * too. The fields and values AdCP 4.0 renamed (`release-renames-4-0.ts`) are
 * also given in their 4.0 names, for one tool each where a rename covers many.
 * What this file doesn't cover:
 *
 * - The other direction: a 3.x peer's answer or request, read in the 4.0 form.
 *   See `release-forms-4-0.test.js` and `release-conversions-e2e.test.js`.
 * - Most of the other forms AdCP 4.0 narrowed (UTC timestamps, the delivery
 *   currency, brand colors, audience values, re-quote details). See
 *   `release-forms-4-0.test.js`.
 * - Peers on AdCP 4.0, pinned clients and servers, webhooks and resumed tasks.
 *   See `release-conversions-e2e.test.js`.
 * - Whether digests still match what they cover: payloads here are not signed.
 *   See `digest-conversions.test.js` and `hashed-terms-older-peers.test.js`.
 */

process.env.NODE_ENV = 'test';

const { after, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');

const { KINDS, changes, loadSdk, plain, receive } = require('../helpers/peer-wire.js');

const FIXTURES = path.join(__dirname, '../fixtures/peer-wire');
const baseline = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'baseline.json'), 'utf8'));
const { cases } = JSON.parse(gunzipSync(fs.readFileSync(path.join(FIXTURES, 'cases.json.gz')), 'utf8'));

/**
 * Differences 3.x peers are meant to see. `matches` gets the place that
 * differs (list positions as `[]`), what the baseline and this checkout sent
 * there, the fields that now refuse the request, and the drafts that now fail
 * the answer, if any. Each one has to occur, so an entry can't outlive its reason.
 */
const BEFORE_3_3 = ['3.0', '3.1', '3.2'];
const INTENDED = [
  {
    name: 'passed verdict reaches 3.0 to 3.2 as pass',
    reason: 'The 4.0 types let a handler write only `passed`, which those releases reject.',
    matches: ({ place, release, baseline: before, now }) =>
      /\/(?:local_)?verdict$/.test(place) && BEFORE_3_3.includes(release) && before === 'as written' && now === 'pass',
  },
  {
    name: 'full_name match key reaches 3.1 and 3.2 as name',
    reason: 'The 4.0 types let a handler write only `full_name`, which those releases reject.',
    matches: ({ place, release, now }) =>
      place === '/signals[]/onboarder/match_keys[]' && ['3.1', '3.2'].includes(release) && now === 'name',
  },
  {
    name: 'RATE_LIMITED scope all reaches 3.0 to 3.2 as global',
    reason: 'The 4.0 types let a handler write only `all`, which those releases do not define.',
    matches: ({ place, release, now }) =>
      place.endsWith('/details/scope') && BEFORE_3_3.includes(release) && now === 'global',
  },
  {
    name: 'creative delivery total is sent beside total_count',
    reason: '3.x wants both with the same value, 3.0 defines only `total`, and the 4.0 types have only `total_count`.',
    matches: ({ tool, place, baseline: before }) =>
      tool === 'get_creative_delivery' && place === '/pagination/total' && before === 'as written',
  },
  {
    name: 'a list of one asset reaches 3.0 as the asset',
    reason: 'The 4.0 types make every slot a list, and a 3.0 slot holds one asset.',
    matches: ({ place, release, now }) =>
      /\/(?:component_)?assets\/[^/]+$/.test(place) && release === '3.0' && typeof now?.asset_type === 'string',
  },
  {
    name: 'a plan that never existed has version 0',
    reason: 'Every 3.x release requires a version on each plan, and 4.0 leaves it out when there is none.',
    matches: ({ tool, place, baseline: before, now }) =>
      tool === 'sync_plans' && place === '/plans[]/version' && before === 'as written' && now === 0,
  },
  {
    name: 'why a plan failed moves to the answer before 3.3',
    reason: 'A 3.0 to 3.2 plan takes no `errors`, which 4.0 added. The answer does.',
    matches: ({ tool, place, release, now }) =>
      tool === 'sync_plans' &&
      BEFORE_3_3.includes(release) &&
      ((place === '/plans[]/errors' && now === 'removed') || (place === '/errors[]' && now?.field === 'plans[1]')),
  },
  {
    name: 'reporting coverage exemptions are removed before 3.3',
    // On 3.0 and 3.1 only the conversion alone shows it. Callers there receive
    // what they did: `get_reporting_status` is not defined for them, and the
    // whole `reporting_revision` of a delivery answer is removed.
    reason:
      '3.3 gained the fields after 3.3.0, which the baseline was generated from, so it sent them on as unknown ' +
      'fields. 3.2 forbids unknown fields in `coverage`.',
    matches: ({ place, release, baseline: before, now }) =>
      /\/coverage\/not_owed_(?:media_buy|package)_ids$/.test(place) &&
      BEFORE_3_3.includes(release) &&
      before === 'as written' &&
      now === 'removed',
  },
  {
    name: 'the channels a rights grant is limited to reach 3.0 to 3.2',
    reason:
      'They were removed, so the peer never learned of the limit, and on 3.2 the grant no longer matched its digest. ' +
      'Every release accepts other fields in a rights constraint. `acquire_rights` and mutating requests are not in ' +
      'these payloads with a grant that keeps them.',
    matches: ({ place, release, baseline: before, now }) =>
      /\/rights\[\]\/(?:excluded_)?channels$/.test(place) &&
      BEFORE_3_3.includes(release) &&
      before === 'removed' &&
      now === 'as written',
  },
  {
    name: 'an accepted proposal 3.2 cannot carry as hashed is left out, and named in errors',
    reason:
      'It was sent without the fields, values and dayparts 3.3 added, under the digest of the terms with them. ' +
      'The three accepted_proposal members go together, because the 3.2 schema requires all or none.',
    matches: ({ tool, place, release, now }) =>
      tool === 'get_media_buys' &&
      release === '3.2' &&
      (/^\/media_buys\[\]\/accepted_proposal(?:_id|_terms_digest)?$/.test(place)
        ? now === 'removed'
        : place === '/errors[]'
          ? now?.details?.readable_in === '3.3'
          : place.startsWith('/media_buys[]/accepted_proposal/')),
  },
  {
    name: 'check_governance is refused when 3.2 cannot carry the proposal as hashed',
    reason:
      'A 3.2 governance agent was asked to check terms that differ from the ones its digest names. The client now ' +
      'refuses the call before sending it, as it does a state-changing one.',
    matches: ({ tool, release, refused }) =>
      tool === 'check_governance' && release === '3.2' && refused?.join() === 'proposal.commercial_terms',
  },
  {
    name: 'committed terms 3.2 cannot carry are sent as they were hashed',
    reason:
      'They were sent changed, under the digest of the original. What was agreed cannot be left out, because the ' +
      '3.2 answer requires the terms, so a strictly validating 3.2 buyer sees an error there and keeps the ids.',
    matches: ({ tool, place, release, now }) =>
      ['accept_proposal', 'buy_products', 'refine_proposals'].includes(tool) &&
      release === '3.2' &&
      /^\/(?:accepted_proposal|results\[\]\/proposal)\/commercial_terms\//.test(place) &&
      now === 'as written',
  },
  {
    name: 'request_proposals fails when 3.2 can carry none of the drafts',
    reason:
      'The only draft in the answer was sent changed, under the digest of the original. The whole answer is now a ' +
      'VERSION_UNSUPPORTED error that names the draft, so every place in it differs.',
    matches: ({ tool, release, unreadable }) =>
      tool === 'request_proposals' && release === '3.2' && unreadable?.length > 0,
  },
];

const used = new Set();
const intended = difference => {
  const entry = INTENDED.find(({ matches }) => matches(difference));
  if (entry) used.add(entry.name);
  return entry !== undefined;
};

/** A message that reads like a diff, for the first few differences. */
const describeDifference = ({ kind, tool, name, release, place, baseline: before, now }) =>
  `${kind} ${tool} (${name}) to ${release} at ${place}: ` +
  `${JSON.stringify(before)?.slice(0, 120)} -> ${JSON.stringify(now)?.slice(0, 120)}`;

test('every intended difference says why', () => {
  for (const { name, reason } of INTENDED) assert.ok(reason.length > 20, name);
});

describe(`3.x peers receive what ${baseline.package}@${baseline.version} sent them`, () => {
  for (const kind of KINDS) {
    test(kind, async () => {
      const ours = cases.filter(entry => entry.kind === kind);
      assert.ok(new Set(ours.map(entry => entry.tool)).size > 60, 'nearly every tool is covered');
      const sdk = loadSdk(path.join(__dirname, '../..'));
      const applicationRelease = require('../../dist/lib/version.js').ADCP_VERSION;
      const results = receive(sdk, ours, { applicationRelease });
      const unexpected = [];
      for (const entry of ours) {
        const { value } = await results.next();
        for (const [release, payload] of Object.entries(value)) {
          const before = new Map(entry.received[release].map(([at, sent]) => [at, sent]));
          const now = new Map(changes(entry.input, plain(payload)).map(([at, sent]) => [at, sent]));
          for (const at of new Set([...before.keys(), ...now.keys()])) {
            if (before.has(at) === now.has(at) && JSON.stringify(before.get(at)) === JSON.stringify(now.get(at)))
              continue;
            const difference = {
              kind,
              tool: entry.tool,
              name: entry.name,
              release,
              place: at.replace(/\/\d+(?=\/|$)/g, '[]'),
              baseline: before.has(at) ? (before.get(at) ?? 'removed') : 'as written',
              now: now.has(at) ? (now.get(at) ?? 'removed') : 'as written',
              refused: payload?.refused,
              unreadable: (payload?.adcp_error ?? payload?.errors?.[0])?.details?.proposal_ids,
            };
            if (!intended(difference)) unexpected.push(difference);
          }
        }
      }
      await results.return();
      assert.equal(
        unexpected.length,
        0,
        `${unexpected.length} differences, in ${new Set(unexpected.map(entry => entry.tool)).size} tools:\n` +
          unexpected.slice(0, 12).map(describeDifference).join('\n')
      );
    });
  }

  after(() =>
    assert.deepEqual(
      INTENDED.map(({ name }) => name).filter(name => !used.has(name)),
      []
    )
  );
});
