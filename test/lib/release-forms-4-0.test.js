/**
 * Every field and value AdCP 4.0 retired, row by row as in the 4.0.0-beta.1
 * changeset: what has an equivalent is converted in both directions and
 * reported; what has none is left as sent.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  convertError,
  convertRequest,
  convertResponse,
  downgradeResponse,
  upgradeRequest,
} = require('../../dist/lib/adapters/version/index.js');
const { convertErrorToRelease } = require('../../dist/lib/adapters/version/translate.js');
const { canonicalJsonSha256 } = require('../../dist/lib/utils/jcs.js');
const { validateRequest, validateResponse } = require('../../dist/lib/validation/schema-validator.js');
const { ADCP_VERSION } = require('../../dist/lib/version.js');

const V4 = ADCP_VERSION;

/** Convert, and check that the input is untouched and every change is reported. */
function convert(run, input, expected, { reported = true } = {}) {
  const before = structuredClone(input);
  const result = run(input);
  const value = 'data' in result ? result.data : result.params;
  assert.deepEqual(input, before, 'the input is not mutated');
  assert.deepEqual(value, expected);
  if (reported) {
    assert.ok(result.drifts.length > 0, 'the conversion is reported');
    for (const drift of result.drifts) assert.ok(drift.message && drift.fromVersion && drift.toVersion);
  } else {
    assert.deepEqual(result.drifts, []);
    assert.equal(value, input);
  }
  return result;
}

const up = (tool, from) => data => convertResponse(tool, data, { fromVersion: from, toVersion: V4 });
const down = (tool, to) => data => downgradeResponse(tool, data, { fromVersion: V4, toVersion: to });
const requestUp = (tool, from) => params => upgradeRequest(tool, params, { fromVersion: from, toVersion: V4 });
const requestDown = (tool, to) => params => convertRequest(tool, params, { fromVersion: V4, toVersion: to });

describe('renamed response fields and values', () => {
  const at = '2027-01-01T00:00:00Z';
  /** [tool, 3.x payload, 4.0 payload, releases, options] */
  const ROWS = [
    ...['update_media_buy', 'control_media_buy', 'update_rights'].map(tool => [
      tool,
      { implementation_date: at },
      { effective_at: at },
      ['3.3'],
    ]),
    [
      'list_creatives',
      {
        creatives: [
          { created_date: at, updated_date: at, assignments: { assigned_packages: [{ assigned_date: at }] } },
        ],
        query_summary: { sort_applied: { field: 'created_date' } },
      },
      {
        creatives: [{ created_at: at, updated_at: at, assignments: { assigned_packages: [{ assigned_at: at }] } }],
        query_summary: { sort_applied: { field: 'created_at' } },
      },
      ['3.2', '3.3'],
    ],
    [
      'get_media_buy_delivery',
      { media_buy_deliveries: [{ totals: { ooh_metrics: { postings: [{ occurred_at: '2027-01-01' }] } } }] },
      { media_buy_deliveries: [{ totals: { ooh_metrics: { postings: [{ occurred_date: '2027-01-01' }] } } }] },
      ['3.3'],
    ],
    [
      'create_media_buy',
      { packages: [{ execution_requirements: [{ connection: { connection_type: 'publisher_identity' } }] }] },
      { packages: [{ execution_requirements: [{ connection: { connection_type: 'advertiser_identity' } }] }] },
      ['3.3'],
    ],
  ];
  for (const [tool, older, newer, releases] of ROWS) {
    for (const release of releases) {
      test(`${tool} from and to ${release}`, () => {
        convert(up(tool, release), older, newer);
        convert(down(tool, release), newer, older);
      });
    }
  }
});

describe('values 3.3 accepts under both names', () => {
  const signals = match_keys => ({ signals: [{ name: 's', onboarder: { match_keys } }] });
  const ROWS = [
    ['calibrate_content', { verdict: 'pass' }, { verdict: 'passed' }, ['3.0', '3.1', '3.2']],
    [
      'validate_content_delivery',
      { results: [{ record_id: 'r', verdict: 'pass' }] },
      { results: [{ record_id: 'r', verdict: 'passed' }] },
      ['3.0', '3.1', '3.2'],
    ],
    [
      'get_media_buy_artifacts',
      { artifacts: [{ record_id: 'r', local_verdict: 'pass' }] },
      { artifacts: [{ record_id: 'r', local_verdict: 'passed' }] },
      ['3.0', '3.1', '3.2'],
    ],
    ['get_signals', signals(['email', 'name']), signals(['email', 'full_name']), ['3.1', '3.2']],
  ];
  for (const [tool, older, newer, releases] of ROWS) {
    test(`${tool} is read in the 4.0 name from every release`, () => {
      for (const release of [...releases, '3.3']) convert(up(tool, release), older, newer);
      convert(up(tool, '3.3'), newer, newer, { reported: false });
    });
    test(`${tool} reaches releases before 3.3 in the 3.x name, and 3.3 in either`, () => {
      for (const release of releases) convert(down(tool, release), newer, older);
      convert(down(tool, '3.3'), newer, newer, { reported: false });
      convert(down(tool, '3.3'), older, older, { reported: false });
    });
  }

  test('a match key sent under both names is read once', () => {
    convert(up('get_signals', '3.3'), signals(['name', 'full_name', 'email']), signals(['full_name', 'email']));
  });
});

describe('forms 4.0 narrowed', () => {
  test('audience.value becomes a list', () => {
    const products = value => ({
      products: [{ audience_evidence: [{ audience: { dimension: 'https://d.example/x', value } }] }],
    });
    for (const value of ['a', 7, false]) {
      convert(up('get_products', '3.3'), products(value), products([value]));
      convert(up('get_products', '3.2'), products(value), products([value]));
    }
    // 3.2 and 3.3 accept the list.
    convert(down('get_products', '3.3'), products(['a']), products(['a']), { reported: false });
  });

  test('demographics: true becomes { age: true } in answers and requests', () => {
    convert(
      up('get_products', '3.3'),
      { products: [{ overlay_support: { demographics: true } }] },
      { products: [{ overlay_support: { demographics: { age: true } } }] }
    );
    convert(
      requestUp('get_products', '3.2'),
      { filters: { required_overlay_support: { demographics: true } } },
      { filters: { required_overlay_support: { demographics: { age: true } } } }
    );
  });

  test('brand color roles become lists', () => {
    convert(
      up('get_brand_identity', '3.3'),
      { colors: { primary: '#000000', accent: ['#ffffff'], house_teal: '#008080' } },
      { colors: { primary: ['#000000'], accent: ['#ffffff'], house_teal: '#008080' } }
    );
  });

  test('creative asset slots become lists', () => {
    const asset = { asset_type: 'text', content: 'x' };
    convert(
      up('list_creatives', '3.3'),
      { creatives: [{ assets: { headline: asset } }] },
      { creatives: [{ assets: { headline: [asset] } }] }
    );
  });

  test('AdCP 3.0 gets the one asset of a slot, where every later release takes the list', () => {
    const asset = { asset_type: 'text', content: 'x' };
    const manifest = headline => ({ creative_manifest: { assets: { headline } } });
    convert(requestDown('preview_creative', '3.0'), manifest([asset]), manifest(asset));
    convert(down('build_creative', '3.0'), manifest([asset]), manifest(asset));
    convert(requestDown('preview_creative', '3.1'), manifest([asset]), manifest([asset]), { reported: false });
    // Two assets, and an asset 3.0 doesn't define, have no 3.0 form.
    for (const slot of [[asset, asset], [{ asset_type: 'card', title: 'x' }]]) {
      const sent = manifest(slot);
      convert(requestDown('preview_creative', '3.0'), sent, sent, { reported: false });
    }
  });

  test('a lone status_filter becomes a list, and a list is sent to 3.x as it is', () => {
    for (const tool of ['get_media_buys', 'get_media_buy_delivery']) {
      convert(requestUp(tool, '3.0'), { status_filter: 'active' }, { status_filter: ['active'] });
      convert(
        requestDown(tool, '3.0'),
        { status_filter: ['active'] },
        { status_filter: ['active'] },
        { reported: false }
      );
    }
  });
});

describe('fields that moved', () => {
  test('get_signals max_results is read as the page size', () => {
    for (const release of ['3.0', '3.3']) {
      convert(requestUp('get_signals', release), { max_results: 5 }, { pagination: { max_results: 5 } });
      convert(
        requestUp('get_signals', release),
        { max_results: 5, pagination: { cursor: 'c' } },
        { pagination: { cursor: 'c', max_results: 5 } }
      );
      // 3.x caps the page at 100; a pagination size wins over max_results.
      convert(requestUp('get_signals', release), { max_results: 500 }, { pagination: { max_results: 100 } });
      const both = { max_results: 5, pagination: { max_results: 10 } };
      convert(requestUp('get_signals', release), both, both, { reported: false });
    }
    const paged = { pagination: { max_results: 5 } };
    convert(requestDown('get_signals', '3.0'), paged, paged, { reported: false });
  });

  test('get_creative_delivery pagination.total and total_count', () => {
    const page = counts => ({ pagination: { limit: 10, offset: 0, has_more: false, ...counts } });
    convert(up('get_creative_delivery', '3.0'), page({ total: 3 }), page({ total: 3, total_count: 3 }));
    convert(up('get_creative_delivery', '3.3'), page({ total: 3 }), page({ total: 3, total_count: 3 }));
    convert(down('get_creative_delivery', '3.3'), page({ total_count: 3 }), page({ total: 3, total_count: 3 }));
    convert(down('get_creative_delivery', '3.0'), page({ total_count: 3 }), page({ total: 3 }));
  });

  test('the delivery response currency is read per media buy, and restored where 3.x requires it', () => {
    convert(
      up('get_media_buy_delivery', '3.3'),
      { currency: 'EUR', media_buy_deliveries: [{ media_buy_id: 'a' }, { media_buy_id: 'b', currency: 'USD' }] },
      {
        currency: 'EUR',
        media_buy_deliveries: [
          { media_buy_id: 'a', currency: 'EUR' },
          { media_buy_id: 'b', currency: 'USD' },
        ],
      }
    );
    for (const release of ['3.0', '3.1']) {
      const { data } = down(
        'get_media_buy_delivery',
        release
      )({
        media_buy_deliveries: [{ media_buy_id: 'a', currency: 'EUR' }],
      });
      assert.equal(data.currency, 'EUR');
    }
  });
});

describe('sync_plans', () => {
  const reason = { code: 'INVALID_REQUEST', message: 'No budget' };
  const row = { plan_id: 'new', status: 'error' };
  const kept = { plan_id: 'kept', status: 'active', version: 3 };
  const answer = (plans, errors) => ({ status: 'completed', plans, ...(errors && { errors }) });
  /** What a caller of `release` receives for a plan that failed: only 3.3 takes the reasons on the plan. */
  const received = (release, version, field = 'plans[1]') =>
    release === '3.3'
      ? answer([kept, { ...row, version, errors: [reason] }])
      : answer([kept, { ...row, version }], [{ ...reason, field }]);

  for (const release of ['3.0', '3.1', '3.2', '3.3']) {
    test(`a plan that never existed reaches ${release} with version 0 and why it failed`, () => {
      const input = answer([kept, { ...row, errors: [reason] }]);
      const expected = received(release, 0);
      const { drifts } = convert(down('sync_plans', release), input, expected);
      assert.deepEqual(drifts.find(drift => drift.type === 'version_required_fields_added')?.addedFields, [
        'plans[1].version',
      ]);
      assert.deepEqual(
        drifts.find(drift => drift.type === 'plan_errors_moved')?.movedFields,
        release === '3.3' ? undefined : [{ from: 'plans[1].errors[0]', to: 'errors[0]' }]
      );
      assert.equal(validateResponse('sync_plans', input, V4).valid, true);
      assert.equal(validateResponse('sync_plans', expected, release).valid, true);
      assert.equal(validateResponse('sync_plans', input, release).valid, false, 'what was sent before');
    });

    test(`${release}: the version a handler gives is kept, and an active plan never gets one`, () => {
      const run = down('sync_plans', release);
      assert.deepEqual(run(answer([kept, { ...row, version: 7, errors: [reason] }])).data, received(release, 7));
      const incomplete = answer([{ plan_id: 'p', status: 'active' }]);
      convert(run, incomplete, incomplete, { reported: false });
      assert.equal(validateResponse('sync_plans', incomplete, release).valid, false);
    });

    test(`${release}: a seller's version 0 is left as it is`, () => {
      const sent = answer([{ ...row, version: 0 }]);
      convert(up('sync_plans', release), sent, sent, { reported: false });
    });
  }

  test('reasons moved off a plan follow the errors the answer has, and name the field within the plan', () => {
    const own = { code: 'STALE', message: 'Old' };
    const reasons = [reason, { ...reason, field: 'budget.total' }, { ...reason, field: 'plans[4].budget' }];
    const { data, drifts } = down('sync_plans', '3.2')(answer([kept, { ...row, errors: reasons }], [own]));
    assert.deepEqual(
      data.errors.map(({ field }) => field),
      [undefined, 'plans[1]', 'plans[1].budget.total', 'plans[4].budget']
    );
    assert.equal(drifts.find(drift => drift.type === 'plan_errors_moved').movedFields[2].to, 'errors[3]');
    assert.equal(validateResponse('sync_plans', data, '3.2').valid, true);
  });
});

describe('webhook_url: null on a list update', () => {
  for (const tool of ['update_property_list', 'update_collection_list']) {
    for (const release of ['3.0', '3.1', '3.2', '3.3']) {
      test(`${tool} is not sent to ${release}, which has no value for it`, () => {
        const request = { list_id: 'l', idempotency_key: 'update-list-0001', webhook_url: null };
        for (const webhook_url of [null, '']) {
          assert.equal(validateRequest(tool, { ...request, webhook_url }, release).valid, false);
        }
        assert.equal(validateRequest(tool, request, V4).valid, true);
        const { refusedFields } = requestDown(tool, release)(request);
        assert.deepEqual(
          refusedFields.map(({ path, value, introducedIn }) => ({ path, value, introducedIn })),
          [{ path: 'webhook_url', value: 'webhook_url: null', introducedIn: '4.0' }]
        );
        for (const webhook_url of ['', 'https://buyer.example/hook', undefined]) {
          assert.deepEqual(requestDown(tool, release)({ ...request, webhook_url }).refusedFields, []);
        }
      });
    }
  }
});

describe('errors', () => {
  const requote = envelope_field => ({ code: 'REQUOTE_REQUIRED', message: 'm', details: { envelope_field } });
  const limited = scope => ({ code: 'RATE_LIMITED', message: 'm', details: { scope } });
  const connection = connection_type => ({
    code: 'AUTHORIZATION_REQUIRED',
    message: 'm',
    details: { missing_connections: [{ connection_type }] },
  });
  const errorUp = from => error => convertError('create_media_buy', error, { fromVersion: from, toVersion: V4 });
  const errorDown = to => error => convertErrorToRelease('create_media_buy', error, { fromVersion: V4, toVersion: to });

  test('are read in the 4.0 names and forms', () => {
    convert(errorUp('3.3'), connection('publisher_identity'), connection('advertiser_identity'));
    convert(errorUp('3.0'), limited('global'), limited('all'));
    convert(errorUp('3.3'), limited('global'), limited('all'));
    convert(errorUp('3.2'), requote('packages[0].budget'), requote(['packages[0].budget']));
  });

  test('reach 3.x callers in the names their release defines', () => {
    convert(errorDown('3.3'), connection('advertiser_identity'), connection('publisher_identity'));
    convert(errorDown('3.1'), connection('advertiser_identity'), connection('publisher_identity'));
    convert(errorDown('3.2'), limited('all'), limited('global'));
    convert(errorDown('3.3'), limited('all'), limited('all'), { reported: false });
    convert(errorDown('3.3'), requote(['a']), requote(['a']), { reported: false });
  });

  test('inside a result are converted too', () => {
    const body = error => ({ status: 'failed', errors: [error], adcp_error: error });
    convert(up('create_media_buy', '3.2'), body(limited('global')), body(limited('all')));
    convert(up('create_media_buy', '3.3'), body(requote('a')), body(requote(['a'])));
    convert(
      down('create_media_buy', '3.3'),
      body(connection('advertiser_identity')),
      body(connection('publisher_identity'))
    );
  });
});

describe('timestamps', () => {
  test('an offset is written in UTC without changing the instant', () => {
    for (const [sent, utc] of [
      ['2027-01-01T00:30:00+02:00', '2026-12-31T22:30:00Z'],
      ['2027-01-01T00:30:00.123456-05:30', '2027-01-01T06:00:00.123456Z'],
      ['2027-01-01t00:30:00z', '2027-01-01T00:30:00Z'],
    ]) {
      assert.equal(new Date(sent).getTime(), new Date(utc).getTime());
      const { drifts } = convert(requestUp('create_media_buy', '3.3'), { end_time: sent }, { end_time: utc });
      assert.deepEqual(drifts[0].movedFields, [{ from: `end_time=${sent}`, to: `end_time=${utc}` }]);
      convert(up('list_creatives', '3.3'), { creatives: [{ created_at: sent }] }, { creatives: [{ created_at: utc }] });
    }
  });

  test('only what the schema calls a timestamp changes', () => {
    const sent = '2027-01-01T00:30:00+02:00';
    const params = {
      brand: { domain: 'a.example' },
      name: sent,
      po_number: sent,
      context: { at: sent },
      ext: { at: sent },
    };
    convert(requestUp('create_media_buy', '3.3'), params, params, { reported: false });
    // Not a real time: left for validation to report.
    for (const end_time of ['2027-02-30T00:00:00+02:00', '2027-01-01T00:00:60+00:00', '2027-01-01 noon']) {
      convert(requestUp('create_media_buy', '3.3'), { end_time }, { end_time }, { reported: false });
    }
  });

  test('digest-covered objects stay as sent, except in a copy made for validation', () => {
    const commercial_terms = { start_time: '2027-01-01T00:30:00+02:00' };
    const proposal = { commercial_terms, terms_digest: canonicalJsonSha256(commercial_terms) };
    const { data } = up('refine_proposals', '3.3')({ results: [{ outcome: 'countered', proposal }] });
    assert.deepEqual(data.results[0].proposal, proposal);
    assert.equal(canonicalJsonSha256(data.results[0].proposal.commercial_terms), proposal.terms_digest);
    const copy = convertResponse(
      'request_proposals',
      { proposals: [proposal] },
      { fromVersion: '3.3', toVersion: V4, forValidation: true }
    );
    assert.equal(copy.data.proposals[0].commercial_terms.start_time, '2026-12-31T22:30:00Z');
  });
});

test('a term an older seller cannot honor is refused inside a digest-covered object too', () => {
  const right = { rights_id: 'r', rights_agent: {}, uses: [], excluded_channels: ['ctv'], content_digest: 'sha256:x' };
  const params = { creatives: [{ creative_id: 'c', rights: [right] }] };
  for (const from of ['3.3', V4]) {
    const { refusedFields } = convertRequest('sync_creatives', params, { fromVersion: from, toVersion: '3.2' });
    assert.deepEqual(
      refusedFields.map(field => field.path),
      ['creatives[0].rights[0].excluded_channels'],
      `from ${from}`
    );
  }
  const kept = convertRequest('sync_creatives', params, { fromVersion: V4, toVersion: '3.3' });
  assert.deepEqual(kept.refusedFields, []);
  assert.equal(kept.params, params);
});

/** The rows with no 4.0 equivalent, and why a conversion would invent something. */
const NO_EQUIVALENT = [
  [
    'get_products',
    { products: [{ format_ids: [{ agent_url: 'https://c.example', id: 'f' }] }] },
    'a named format does not say its format kind',
  ],
  ['get_media_buys', { media_buys: [{ valid_actions: ['pause'] }] }, 'a flat name has no mode or terms'],
  ['get_media_buy_delivery', { aggregated_totals: { impressions: 1 } }, 'the total may span currencies'],
  [
    'get_media_buys',
    { media_buys: [{ available_actions: [{ action: 'pause', terms_ref: 't' }] }] },
    'a 3.x terms_ref may name anything',
  ],
  [
    'request_proposals',
    { outcome: 'products_available', purchase_continuation: { kind: 'legacy_create' } },
    'no proposal exists',
  ],
  [
    'list_creative_formats',
    { formats: [{ input_format_ids: [], output_format_ids: [], pricing_options: [], canonical_parameters: {} }] },
    'they belong to other tasks',
  ],
  ['get_adcp_capabilities', { adcp: { major_versions: [3] } }, 'a major does not name a release'],
  ['identity_match', { tmpx: 'token' }, 'the token does not name its provider'],
];

describe('retired fields with no equivalent are left as the seller sent them', () => {
  for (const [tool, data, reason] of NO_EQUIVALENT) {
    test(`${tool} ${Object.keys(data)[0]}: ${reason}`, () => convert(up(tool, '3.3'), data, data, { reported: false }));
  }
  test('create_media_buy plan_id: governance_context is a signed token, not a plan', () => {
    convert(requestUp('create_media_buy', '3.3'), { plan_id: 'p' }, { plan_id: 'p' }, { reported: false });
  });
  test('VERSION_UNSUPPORTED supported_majors: a major does not name a release', () => {
    const error = { code: 'VERSION_UNSUPPORTED', message: 'm', details: { supported_majors: [3] } };
    const { data, drifts } = convertError('get_products', error, { fromVersion: '3.3', toVersion: V4 });
    assert.equal(data, error);
    assert.deepEqual(drifts, []);
  });
});

test('converted answers are valid AdCP 4.0', () => {
  for (const [tool, sent] of [
    ['calibrate_content', { status: 'completed', verdict: 'pass' }],
    [
      'validate_content_delivery',
      {
        status: 'completed',
        summary: { total_records: 1, passed_records: 1, failed_records: 0 },
        results: [{ record_id: 'r1', verdict: 'pass' }],
      },
    ],
  ]) {
    const { data } = up(tool, '3.3')(sent);
    const outcome = validateResponse(tool, data, V4);
    assert.equal(outcome.valid, true, JSON.stringify(outcome.issues));
  }
});
