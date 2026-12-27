/**
 * What an AdCP 3.x peer receives doesn't change while the SDK's own types move
 * to AdCP 4.0. The same handler answers and the same application requests are
 * run through this checkout and compared with what a published release sent
 * (`test/fixtures/peer-wire`): for every tool the 3.3 bundle defines, to peers
 * on 3.0, 3.1, 3.2 and 3.3, through the conversion alone and end to end.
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
 * differs (list positions as `[]`), and what the baseline and this checkout
 * sent there. Each one has to occur, so an entry can't outlive its reason.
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
