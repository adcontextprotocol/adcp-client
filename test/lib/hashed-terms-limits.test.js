/**
 * The edges of the rule in `hashed-terms-older-peers.test.js`: `undefined`
 * members, objects used twice, large answers, sellers that do not serve the
 * release the terms need, and digests nobody declares
 * (adcontextprotocol/adcp-client#4111).
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { ADCP_VERSION, convertRequest, downgradeResponse } = {
  ...require('../../dist/lib/version.js'),
  ...require('../../dist/lib/adapters/version/index.js'),
};
const { withStandIns } = require('../../dist/lib/adapters/version/as-hashed.js');
const { validateResponse } = require('../../dist/lib/validation/schema-validator.js');
const { countValidations } = require('../helpers/count-validations.js');
const objects = require('../helpers/hashed-objects.js');

const { DIGESTS, commercialTerms, formatSnapshot, mediaBuy, rightsGrant } = objects;

const FOUR = ADCP_VERSION.startsWith('4.') ? ADCP_VERSION : undefined;
/** How a caller asks for the 4.0 prerelease. */
const FOUR_ASKED = '4.0-beta.1';
const SERVERS = ['3.3', ...(FOUR ? [FOUR] : [])];
const UNDECLARED_DIGEST = `sha256:${'a'.repeat(64)}`;

const targeting = overlay => commercialTerms({ targeting: overlay });
/** 3.2 accepts both as written; the second only because it ignores the field. */
const readable = targeting({ daypart_targets: [{ days: ['monday'], start_hour: 6, end_hour: 9 }] });
const ignored = targeting({ collection_lists_exclude: [{ agent_url: 'https://lists.example/mcp', list_id: 'kids' }] });
/** 3.3 added the minutes, in an object 3.2 closes. */
const unreadable = targeting({ daypart_targets: [{ days: ['monday'], start_time: '06:30', end_time: '09:30' }] });
/** 4.0 added the postal system. */
const fourOnly = targeting({ geo_postal_areas: [{ country: 'NL', system: 'pc4', values: ['1234'] }] });
/** 4.0 no longer accepts the offset, and 3.2 does not know the minutes. */
const threeThreeOnly = commercialTerms({
  targeting: { daypart_targets: [{ days: ['monday'], start_time: '06:30', end_time: '09:30' }] },
  purchase: { start_time: '2027-01-01T00:00:00-05:00' },
});
const unreadableSnapshot = max_duration_ms =>
  formatSnapshot({ format_kind: 'video_hosted', params: { containers: ['mxf'], max_duration_ms } });
/** 3.3 accepts more URLs in an attestation than 3.2. */
const unreadableGrant = rightsGrant(
  {},
  { attestation: { verify_agent: { agent_url: 'https://agent@rights.example/mcp' } } }
);

const draft = (proposal_id, terms, members) => objects.proposal(terms, { proposal_id, ...members });
const proposed = (...proposals) => ({
  status: 'completed',
  outcome: 'proposed',
  proposals,
  products: [{ product_id: 'product-1', name: 'Product' }],
});
const buys = (...terms) => ({ status: 'completed', media_buys: terms.map((entry, i) => mediaBuy(`buy-${i}`, entry)) });
const commitment = accepted_proposal => ({
  status: 'completed',
  media_buy_id: 'buy-1',
  revision: 1,
  accepted_proposal,
  purchase_bindings: [{ purchase_index: 0, product_id: 'product-1', package_id: 'package-1' }],
  available_actions: [],
});

const answerTo = (tool, answer, { release = '3.2', from = '3.3', served } = {}) =>
  downgradeResponse(tool, answer, {
    fromVersion: from,
    toVersion: release,
    ...(served && { servedReleases: served }),
  });
const accepts = (tool, answer, release) =>
  assert.deepEqual(validateResponse(tool, answer, release).issues ?? [], [], `${tool} at ${release}`);
const driftOf = (drifts, type) => drifts.find(drift => drift.type === type);

/**
 * Count the work of a conversion, because times depend on the machine: how
 * often the whole answer is validated, and how often a place in it is written
 * out, which is what the SDK does for each entry it looks at.
 */
function countWork(t, tool, releases) {
  const validations = countValidations(t, tool, ...releases);
  const steps = { count: 0 };
  const replace = String.prototype.replace;
  t.mock.method(String.prototype, 'replace', function (...args) {
    steps.count++;
    return Reflect.apply(replace, this, args);
  });
  return { steps, validations };
}

for (const from of SERVERS) {
  describe(`an AdCP ${from} seller and a 3.2 buyer`, () => {
    describe('members set to undefined, which JSON leaves out', () => {
      const withUndefined = structuredClone(readable);
      withUndefined.purchases[0].targeting_overlay.daypart_targets[0].start_time = undefined;
      const sent = terms => JSON.parse(JSON.stringify(terms));

      test('do not make terms unreadable', () => {
        const { data, refused } = answerTo(
          'request_proposals',
          proposed({ ...draft('a', readable), commercial_terms: withUndefined }),
          { from }
        );
        assert.equal(refused, undefined);
        assert.equal(data.errors, undefined);
        assert.deepEqual(sent(data.proposals[0].commercial_terms), readable);

        const answer = buys(readable);
        answer.media_buys[0].accepted_proposal.commercial_terms = withUndefined;
        const read = answerTo('get_media_buys', answer, { from }).data;
        assert.equal(read.errors, undefined);
        assert.ok(DIGESTS.terms(sent(read.media_buys[0].accepted_proposal)));
      });

      test('do not make a commitment look invalid in the seller’s own release', () => {
        const terms = structuredClone(unreadable);
        terms.purchases[0].pricing = { ...terms.purchases[0].pricing, floor_price: undefined };
        const { data, unaccepted } = answerTo(
          'accept_proposal',
          commitment({ ...objects.accepted(unreadable), commercial_terms: terms }),
          { from }
        );
        accepts('accept_proposal', sent(withStandIns(data, unaccepted)), '3.2');
      });

      test('do not stop a governance check from being sent', () => {
        const check = {
          plan_id: 'plan-1',
          caller: 'https://buyer.example',
          proposal: { ...draft('a', readable), commercial_terms: withUndefined },
        };
        const { params, refusedFields } = convertRequest('check_governance', check, {
          fromVersion: from,
          toVersion: '3.2',
        });
        assert.deepEqual(refusedFields, []);
        assert.ok(DIGESTS.terms(sent(params.proposal)));
      });
    });

    describe('one object used in several places', () => {
      test('build_creative with the same rights in two manifests succeeds, with both exempt', () => {
        const rights = [unreadableGrant];
        const built = () => ({ format_kind: 'image', assets: {}, rights });
        const answer = { status: 'completed', creative_manifests: [built(), built()] };
        accepts('build_creative', answer, '3.3');
        const { data, unaccepted } = answerTo('build_creative', answer, { from });
        assert.deepEqual(data, answer);
        assert.deepEqual(
          unaccepted.map(({ path }) => path),
          [0, 1].map(index => ['creative_manifests', index, 'rights', 0])
        );
        accepts('build_creative', withStandIns(data, unaccepted), '3.2');
      });

      test('a list of creatives names each creative the shared grant was left out of', () => {
        const answer = objects.creativeList([
          objects.listedCreative('creative-1', [rightsGrant()]),
          objects.listedCreative('creative-2', [unreadableGrant]),
          objects.listedCreative('creative-3', [unreadableGrant]),
        ]);
        const { data } = answerTo('list_creatives', answer, { from });
        accepts('list_creatives', data, '3.2');
        assert.deepEqual(
          data.creatives.map(creative => creative.rights?.length),
          [1, undefined, undefined]
        );
        assert.deepEqual(
          data.errors.map(error => [error.field, error.details.creative_id]),
          [
            ['creatives[1].rights', 'creative-2'],
            ['creatives[2].rights', 'creative-3'],
          ]
        );
      });

      test('a created buy names each package the shared snapshot was left out of', () => {
        const formats = [unreadableSnapshot(1)];
        const answer = objects.createdBuy(formats);
        answer.packages = ['package-1', 'package-2'].map(package_id => ({
          package_id,
          product_id: 'product-1',
          formats_to_provide: formats,
        }));
        const { data } = answerTo('create_media_buy', answer, { from });
        accepts('create_media_buy', data, '3.2');
        assert.match(data.message, /packages\[0\]\.formats_to_provide, packages\[1\]\.formats_to_provide/);
      });
    });

    describe('the cost of withholding', () => {
      const repeat = (count, make) => Array.from({ length: count }, (_, index) => make(index));
      const packages = formats => {
        const answer = objects.createdBuy();
        answer.packages = formats.map((formats_to_provide, index) => ({
          package_id: `package-${index}`,
          product_id: 'product-1',
          formats_to_provide,
        }));
        return answer;
      };
      const successor = index =>
        draft(`draft-${index}`, index % 2 ? unreadable : readable, { parent_proposal_id: `source-${index}` });
      const revised = proposals => ({
        source_proposal_id: proposals[0].parent_proposal_id,
        outcome: 'revised',
        proposals,
      });
      for (const [what, tool, make] of [
        ['buys', 'get_media_buys', count => buys(...repeat(count, () => unreadable))],
        [
          'packages of a created buy',
          'create_media_buy',
          count => packages(repeat(count, index => [unreadableSnapshot(index + 1)])),
        ],
        [
          'formats of one package',
          'create_media_buy',
          count => packages([repeat(count, index => unreadableSnapshot(index + 1))]),
        ],
        [
          'creatives',
          'list_creatives',
          count =>
            objects.creativeList(
              repeat(count, index => objects.listedCreative(`creative-${index}`, [structuredClone(unreadableGrant)]))
            ),
        ],
        [
          'drafts',
          'request_proposals',
          count => proposed(...repeat(count, index => draft(`draft-${index}`, index % 2 ? unreadable : readable))),
        ],
        [
          'revised sources',
          'refine_proposals',
          count => ({
            status: 'completed',
            results: repeat(count, index => revised([successor(index)])),
            products: [{ product_id: 'product-1', name: 'Product' }],
          }),
        ],
      ]) {
        test(`grows with the number of ${what}, and no faster`, t => {
          const { steps, validations } = countWork(t, tool, [...new Set(['3.2', '3.3', from])]);
          const work = count => {
            const answer = make(count);
            steps.count = validations.count = 0;
            answerTo(tool, answer, { from });
            return { steps: steps.count, validations: validations.count };
          };
          const few = work(20);
          const many = work(200);
          assert.ok(few.validations > 0 && few.steps > 20, 'the counts work');
          assert.equal(many.validations, few.validations, 'the whole answer is validated as often');
          assert.ok(many.steps < few.steps * 11, `${few.steps} steps for 20, ${many.steps} for 200`);
        });
      }
    });

    test('a large list keeps each readable buy with its own terms', () => {
      const terms = Array.from({ length: 90 }, (_, i) => [unreadable, readable, ignored][i % 3]);
      const answer = buys(...terms);
      const { data } = answerTo('get_media_buys', answer, { from });
      accepts('get_media_buys', data, '3.2');
      data.media_buys.forEach((buy, i) => {
        if (i % 3 === 0) assert.deepEqual(buy, mediaBuy(`buy-${i}`));
        else assert.deepEqual(buy, answer.media_buys[i]);
      });
      assert.deepEqual(
        data.errors.map(error => [error.field, error.details.media_buy_id]),
        terms.flatMap((_, i) => (i % 3 === 0 ? [[`media_buys[${i}].accepted_proposal`, `buy-${i}`]] : []))
      );
    });

    describe('the release to ask for', () => {
      const told = ({ message, recovery, details }) => ({ message, recovery, details });

      test('is one the seller serves', () => {
        const { refused } = answerTo('request_proposals', proposed(draft('a', unreadable)), {
          from,
          served: ['3.2', '3.3'],
        });
        assert.match(refused[0].message, /Retry at AdCP 3\.3 with a new idempotency_key\.$/);
        assert.deepEqual(refused[0].details, { proposal_ids: ['a'], readable_in: '3.3', supported_versions: ['3.3'] });
      });

      test('is not named when no release this seller serves carries the terms', () => {
        const { refused } = answerTo('request_proposals', proposed(draft('a', unreadable)), {
          from,
          served: ['3.1', '3.2'],
        });
        assert.deepEqual(told(refused[0]), {
          message:
            'The seller made a draft proposal (a), but AdCP 3.2 cannot carry its terms as they were hashed. ' +
            'No AdCP release this seller serves can carry it, so do not retry.',
          recovery: 'terminal',
          details: { proposal_ids: ['a'] },
        });

        const some = answerTo('request_proposals', proposed(draft('a', unreadable), draft('b', readable)), {
          from,
          served: ['3.2'],
        }).data;
        assert.deepEqual(
          some.proposals.map(entry => entry.proposal_id),
          ['b']
        );
        assert.match(some.errors[0].message, /No AdCP release this seller serves can carry it\.$/);
        assert.equal(some.errors[0].recovery, 'terminal');
        assert.deepEqual(some.errors[0].details, { proposal_id: 'a' });

        const [error] = answerTo('get_media_buys', buys(unreadable), { from, served: ['3.2'] }).data.errors;
        assert.equal(error.recovery, 'terminal');
        assert.deepEqual(error.details, { media_buy_id: 'buy-0', proposal_id: 'proposal-of-buy-0' });
      });
    });

    describe('digests the schema does not declare', () => {
      const answer = () => proposed(draft('a', unreadable), draft('b', readable));
      for (const [where, holder] of [
        ['a draft', body => body.proposals[0]],
        ['the answer', body => body],
      ]) {
        test(`${where}: a stray content_digest changes nothing about which terms arrive`, () => {
          const body = answer();
          holder(body).content_digest = UNDECLARED_DIGEST;
          const { data, refused } = answerTo('request_proposals', body, { from });
          assert.equal(refused, undefined);
          assert.deepEqual(
            data.proposals.map(entry => entry.proposal_id),
            ['b']
          );
          assert.deepEqual(data.proposals[0].commercial_terms, readable);
          assert.deepEqual(
            data.errors.map(error => error.details.proposal_id),
            ['a']
          );
        });
      }

      for (const [where, holder] of [
        ['the accepted proposal', body => body.accepted_proposal],
        ['the answer', body => body],
      ]) {
        test(`${where}: a stray content_digest keeps a commitment exempt, and only its terms`, () => {
          const body = commitment(objects.accepted(unreadable));
          holder(body).content_digest = UNDECLARED_DIGEST;
          const { data, unaccepted } = answerTo('accept_proposal', body, { from });
          assert.deepEqual(
            unaccepted.map(({ path }) => path),
            [['accepted_proposal', 'commercial_terms']]
          );
          assert.deepEqual(data.accepted_proposal.commercial_terms, unreadable);
          assert.ok(DIGESTS.terms(data.accepted_proposal));
        });
      }
    });

    test('one message covers many omissions, and stays short', () => {
      const answer = objects.createdBuy();
      answer.packages = Array.from({ length: 300 }, (_, i) => ({
        package_id: `package-${i}`,
        product_id: 'product-1',
        formats_to_provide: [unreadableSnapshot(i + 1)],
      }));
      const { data } = answerTo('create_media_buy', answer, { from });
      assert.match(data.message, /^The call succeeded\. 300 parts were left out: packages\[0\]\.formats_to_provide, /);
      assert.match(data.message, / and 295 more\. .* AdCP 3\.3 is needed to read them\.$/);
      assert.ok(data.message.length < 600, `${data.message.length} characters`);

      const drafts = Array.from({ length: 80 }, (_, i) => draft(`draft-${i}`, unreadable));
      const { refused, drifts } = answerTo('request_proposals', proposed(...drafts), { from });
      assert.ok(refused[0].message.length < 600);
      assert.equal(refused[0].details.proposal_ids.length, 80, 'the ids stay complete');
      for (const drift of drifts) assert.ok(drift.message.length < 1000);
    });

    test('terms that break their own release are sent on when 3.2 only ignores what 3.3 added', () => {
      const broken = { ...ignored, start_time: 'soon' };
      const { data } = answerTo('get_media_buys', buys(broken), { from });
      assert.deepEqual(data.media_buys[0].accepted_proposal.commercial_terms, broken);
      assert.equal(data.errors, undefined);
    });

    describe('governance reads', () => {
      const sha = character => `sha256:${character.repeat(64)}`;
      const evaluation = evaluated_by => ({
        reference_digest: sha('b'),
        outcome: 'not_found',
        evaluated_at: '2026-01-01T00:00:00Z',
        evaluated_by,
        action_binding: { action_type: 'https://adcontextprotocol.org/actions/governance-check', action_id: 'check-1' },
      });
      // 3.3 allows a fragment and a user in these URLs.
      const reference = credential_uri => ({
        ...rightsGrant().attestation_refs[0],
        locator: { type: 'credential_uri', credential_uri },
      });
      const entry = (id, credential_uri) => ({
        id,
        type: 'check',
        timestamp: '2026-01-01T00:00:00Z',
        runtime_attestation_binding_digest: sha('c'),
        runtime_attestations: [
          { reference: reference(credential_uri), evaluation: evaluation('https://verifier.example/mcp') },
        ],
      });

      test('an audit log leaves out only the attestations 3.2 cannot carry, and names them', () => {
        const readableEntry = entry('entry-2', 'https://rights.example/credential');
        const answer = {
          status: 'completed',
          plans: [
            {
              plan_id: 'plan-1',
              plan_version: 1,
              status: 'active',
              budget: {},
              governed_actions: [],
              summary: {},
              entries: [entry('entry-1', 'https://rights.example/credential#1'), readableEntry],
            },
          ],
        };
        accepts('get_plan_audit_logs', answer, '3.3');
        const { data, refused } = answerTo('get_plan_audit_logs', answer, { from });
        assert.equal(refused, undefined);
        accepts('get_plan_audit_logs', data, '3.2');
        const { runtime_attestations: _left, ...rest } = answer.plans[0].entries[0];
        assert.deepEqual(data.plans, [{ ...answer.plans[0], entries: [rest, readableEntry] }]);
        assert.match(
          data.message,
          /^plans\[0\]\.entries\[0\]\.runtime_attestations was left out\. .* AdCP 3\.3 is needed/
        );
      });

      const decision = {
        status: 'completed',
        check_id: 'check-1',
        verdict: 'denied',
        explanation: 'Over budget.',
        findings: [{ category_id: 'budget', severity: 'critical', explanation: 'Over budget.' }],
        runtime_attestation_binding_digest: sha('c'),
        runtime_attestation_evaluations: [evaluation('https://agent@verifier.example/mcp')],
      };
      for (const [kind, members] of [
        ['a check of a plan', { plan_id: 'plan-1' }],
        ['an intent check without a plan_id', { check_type: 'intent' }],
      ]) {
        test(`${kind} keeps its decision`, () => {
          const answer = { ...decision, ...members };
          accepts('check_governance', answer, '3.3');
          const { data, refused } = answerTo('check_governance', answer, { from });
          assert.equal(refused, undefined);
          accepts('check_governance', data, '3.2');
          const { runtime_attestation_evaluations: _left, ...rest } = answer;
          const { message, ...sent } = data;
          assert.deepEqual(sent, rest, 'with no errors[], which would make the check read as failed');
          assert.match(message, /^runtime_attestation_evaluations was left out\./);
        });
      }
    });
  });
}

describe('a field sent undeclared', () => {
  test('is only reported when it reaches the buyer', () => {
    const answer = objects.creativeList([objects.listedCreative('creative-1', [rightsGrant({ channels: ['ctv'] })])]);
    for (const from of SERVERS) {
      for (const release of ['3.0', '3.1', '3.2']) {
        const { data, drifts } = answerTo('list_creatives', answer, { from, release });
        const reported = driftOf(drifts, 'version_undeclared_fields_sent')?.undeclaredFields;
        const arrives = data.creatives[0].rights?.[0].channels !== undefined;
        assert.equal(arrives, release === '3.2');
        assert.deepEqual(reported, arrives ? ['creatives[0].rights[0].channels'] : undefined, `${from} to ${release}`);
      }
    }
    // Acquired rights keep the limit down to 3.0, so there it is reported.
    for (const release of ['3.0', '3.1', '3.2']) {
      const { drifts } = answerTo('acquire_rights', objects.acquiredRights(rightsGrant({ channels: ['ctv'] })), {
        release,
      });
      assert.deepEqual(driftOf(drifts, 'version_undeclared_fields_sent').undeclaredFields, [
        'rights_constraint.channels',
      ]);
    }
  });
});

test('a limit in a read that fails as a whole is not reported as sent', () => {
  const { content_digest: _digest, attestation_refs: _refs, ...undigested } = rightsGrant({ channels: ['ctv'] });
  const previewOf = rights => ({
    status: 'completed',
    response_type: 'variant',
    variant_id: 'variant-1',
    previews: [],
    manifest: { format_kind: 'image', assets: {}, rights },
  });
  const sent = answerTo('preview_creative', previewOf([undigested]));
  assert.deepEqual(driftOf(sent.drifts, 'version_undeclared_fields_sent').undeclaredFields, [
    'manifest.rights[0].channels',
  ]);
  // Neither is the one in a grant 3.2 could have had as it was hashed.
  const { refused, drifts } = answerTo(
    'preview_creative',
    previewOf([undigested, rightsGrant({ channels: ['ctv'] }), unreadableGrant])
  );
  assert.equal(refused.length, 1);
  assert.equal(driftOf(drifts, 'version_undeclared_fields_sent'), undefined);
});

describe('forms only one of 3.3 and 4.0 has', { skip: !FOUR && 'this line has no 4.0' }, () => {
  const all = ['3.2', '3.3', FOUR];

  test('terms in a 4.0-only form name 4.0, not 3.3', () => {
    const { refused } = answerTo('request_proposals', proposed(draft('a', fourOnly)), { from: FOUR, served: all });
    assert.match(refused[0].message, /Retry at AdCP 4\.0-beta\.1 with a new idempotency_key\.$/);
    assert.deepEqual(refused[0].details, {
      proposal_ids: ['a'],
      readable_in: FOUR_ASKED,
      supported_versions: [FOUR_ASKED],
    });
    const none = answerTo('request_proposals', proposed(draft('a', fourOnly)), { from: FOUR, served: ['3.2', '3.3'] });
    assert.equal(none.refused[0].recovery, 'terminal');
    assert.equal(none.refused[0].details.readable_in, undefined);
  });

  test('a request with such terms names the lowest release that carries them', () => {
    for (const [terms, release] of [
      [fourOnly, '4.0'],
      [threeThreeOnly, '3.3'],
      [unreadable, '3.3'],
    ]) {
      const check = { plan_id: 'plan-1', caller: 'https://buyer.example', proposal: draft('a', terms) };
      const { refusedFields } = convertRequest('check_governance', check, { fromVersion: FOUR, toVersion: '3.2' });
      assert.deepEqual(
        refusedFields.map(({ path, introducedIn }) => [path, introducedIn]),
        [['proposal.commercial_terms', release]]
      );
      assert.ok(refusedFields[0].suggestion.endsWith(`an agent that supports AdCP ${release}.`));
    }
  });

  test('each draft names its own release, and the refusal the one that carries the most', () => {
    const answer = proposed(draft('a', threeThreeOnly), draft('b', fourOnly), draft('c', fourOnly));
    const { refused, data } = answerTo('request_proposals', answer, { from: FOUR, served: all });
    assert.deepEqual(data, { errors: refused });
    assert.match(refused[0].message, /Retry at AdCP 4\.0-beta\.1 with a new idempotency_key to get b, c\./);
    assert.deepEqual(refused[0].details, {
      proposal_ids: ['a', 'b', 'c'],
      readable_in: FOUR_ASKED,
      supported_versions: [FOUR_ASKED],
    });

    const some = answerTo('request_proposals', proposed(...answer.proposals, draft('d', readable)), {
      from: FOUR,
      served: all,
    }).data;
    assert.deepEqual(
      some.errors.map(error => [
        error.details.proposal_id,
        error.details.readable_in,
        error.details.supported_versions,
      ]),
      [
        ['a', '3.3', ['3.3']],
        ['b', FOUR_ASKED, [FOUR_ASKED]],
        ['c', FOUR_ASKED, [FOUR_ASKED]],
      ]
    );
    for (const error of some.errors) assert.ok(error.message.includes(`AdCP ${error.details.readable_in} is needed`));
  });

  test('a commitment is exempt in either form', () => {
    for (const terms of [threeThreeOnly, fourOnly]) {
      const answer = commitment(objects.accepted(terms));
      const { data, unaccepted } = answerTo('accept_proposal', answer, { from: FOUR });
      assert.deepEqual(data, answer);
      assert.deepEqual(
        unaccepted.map(({ path }) => path),
        [['accepted_proposal', 'commercial_terms']]
      );
      accepts('accept_proposal', withStandIns(data, unaccepted), '3.2');
    }
  });

  test('a ledger page leaves out only the adjustment 3.2 cannot carry, and names it', () => {
    const perBuy = [
      { media_buy_id: 'buy-1', control_total_deltas: [{ name: 'spend', value: '5', value_type: 'integer' }] },
    ];
    const [plain, split] = [{}, { media_buy_deltas: perBuy }].map((members, index) =>
      objects.reportingAdjustment(`adjustment-${index}`, members)
    );
    const answer = objects.reportingStatus([split, plain]);
    accepts('get_reporting_status', answer, FOUR);
    const { data, refused, unaccepted } = answerTo('get_reporting_status', answer, { from: FOUR, served: all });
    assert.equal(refused, undefined);
    assert.equal(unaccepted, undefined);
    accepts('get_reporting_status', data, '3.2');
    const { errors, ...page } = data;
    // The count is the ledger's own: the buyer is told of both.
    assert.deepEqual(page, { ...answer, adjustments: [plain] });
    assert.ok(DIGESTS.adjustment(page.adjustments[0]));
    assert.deepEqual(
      errors.map(({ code, field, details }) => [code, field, details]),
      [
        [
          'VERSION_UNSUPPORTED',
          'adjustments',
          {
            reporting_adjustment_id: 'adjustment-1',
            readable_in: '3.3',
            supported_versions: ['3.3', FOUR_ASKED],
          },
        ],
      ]
    );
    const only = answerTo('get_reporting_status', objects.reportingStatus([split]), { from: FOUR, served: all });
    assert.equal(only.refused, undefined);
    assert.equal(only.data.adjustments?.length ?? 0, 0);
    assert.equal(only.data.errors.length, 1);
  });

  test('a list withholds terms in either form', () => {
    const { data } = answerTo('get_media_buys', buys(threeThreeOnly, fourOnly), { from: FOUR, served: all });
    assert.deepEqual(
      data.errors.map(error => [error.details.media_buy_id, error.details.readable_in]),
      [
        ['buy-0', '3.3'],
        ['buy-1', FOUR_ASKED],
      ]
    );
  });
});
