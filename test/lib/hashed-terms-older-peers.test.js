/**
 * What a digest covers reaches an older AdCP 3.x peer exactly as it was hashed,
 * or is withheld and the peer is told (`src/lib/adapters/version/as-hashed.ts`,
 * adcontextprotocol/adcp-client#4111).
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

const { ADCP_VERSION, convertRequest, downgradeResponse, projectResponseForRelease } = {
  ...require('../../dist/lib/version.js'),
  ...require('../../dist/lib/adapters/version/index.js'),
};
const { projectTaskResultForRelease } = require('../../dist/lib/server/decisioning/runtime/task-result-release.js');
const { createAdcpServer } = require('../../dist/lib/server/legacy/v5');
const { createIdempotencyStore, memoryBackend } = require('../../dist/lib/server/index.js');
const { validateRequest, validateResponse } = require('../../dist/lib/validation/schema-validator.js');
const { additions } = require('../helpers/schema-additions.js');
const objects = require('../helpers/hashed-objects.js');

const { DIGESTS, commercialTerms, mediaBuy, rightsGrant, formatSnapshot, manifest, policyProfile } = objects;

/** The releases a seller answers from. Both are the same on a line whose own release is 3.3. */
const SERVERS = [...new Set(['3.3', ADCP_VERSION.startsWith('3.3') ? '3.3' : ADCP_VERSION])];

const LIST = { agent_url: 'https://lists.example/mcp', list_id: 'kids' };
const targeting = overlay => commercialTerms({ targeting: overlay });
const daypart = targeting({ daypart_targets: [{ days: ['monday'], start_time: '06:30', end_time: '09:30' }] });
const exclusion = targeting({ collection_lists_exclude: [LIST] });
const plainTerms = commercialTerms();
const video = params => formatSnapshot({ format_kind: 'video_hosted', params });

/** A strict peer of `release` accepts the answer. */
function assertReadable(tool, answer, release) {
  const outcome = validateResponse(tool, answer, release);
  assert.deepEqual(outcome.issues ?? [], [], `${tool} to ${release}`);
}

const answerTo = (tool, answer, release, from = '3.3') =>
  downgradeResponse(tool, answer, { fromVersion: from, toVersion: release });

const buys = (...terms) => ({
  status: 'completed',
  media_buys: terms.map((entry, index) => mediaBuy(`buy-${index}`, entry)),
});

for (const from of SERVERS) {
  describe(`answers of an AdCP ${from} seller`, () => {
    test('a list of buys keeps terms 3.2 accepts as they were hashed, and leaves out the ones it does not', () => {
      const { data, drifts } = answerTo('get_media_buys', buys(daypart, exclusion, plainTerms), '3.2', from);
      assertReadable('get_media_buys', data, '3.2');
      const [first, second, third] = data.media_buys;
      assert.deepEqual(first, mediaBuy('buy-0'), 'the buy itself stays');
      for (const [buy, terms] of [
        [second, exclusion],
        [third, plainTerms],
      ]) {
        assert.deepEqual(buy.accepted_proposal.commercial_terms, terms);
        assert.ok(DIGESTS.terms(buy.accepted_proposal));
        assert.equal(buy.accepted_proposal_terms_digest, buy.accepted_proposal.terms_digest);
      }
      const [error, ...others] = data.errors;
      assert.deepEqual(others, []);
      assert.match(error.message, /accepted_proposal was left out\. .* AdCP 3\.2 does not define.* AdCP 3\.3\./);
      assert.deepEqual(
        { ...error, message: undefined },
        {
          code: 'VERSION_UNSUPPORTED',
          message: undefined,
          field: 'media_buys[0].accepted_proposal',
          details: { media_buy_id: 'buy-0', proposal_id: 'proposal-of-buy-0', readable_in: '3.3' },
        }
      );
      // The seller learns what was withheld, and is not told that anything sent was removed.
      const said = type => drifts.filter(drift => drift.type === type);
      assert.deepEqual(
        said('version_hashed_terms_withheld').map(drift => drift.strippedFields),
        [['media_buys[0].accepted_proposal.commercial_terms']]
      );
      assert.deepEqual(
        said('version_undeclared_fields_sent').map(drift => drift.undeclaredFields),
        [['media_buys[1].accepted_proposal.commercial_terms.purchases[0].targeting_overlay.collection_lists_exclude']]
      );
      assert.deepEqual(said('version_downgrade_fields_dropped'), []);
    });

    test('buyers on 3.0 and 3.1, which have no terms digest, get what they always did', () => {
      for (const release of ['3.0', '3.1']) {
        const { data } = answerTo('get_media_buys', buys(daypart), release, from);
        assertReadable('get_media_buys', data, release);
        assert.equal(data.media_buys[0].accepted_proposal, undefined);
        assert.equal(data.errors, undefined);
        assert.equal(data.message, undefined);
      }
    });

    test('a proposal whose terms 3.2 accepts arrives as it was hashed', () => {
      const draft = objects.proposal(exclusion);
      const answer = {
        status: 'completed',
        outcome: 'proposed',
        proposals: [draft],
        products: [{ product_id: 'product-1', name: 'Product' }],
      };
      const { data } = answerTo('request_proposals', answer, '3.2', from);
      assertReadable('request_proposals', data, '3.2');
      assert.deepEqual(data.proposals[0], draft);
      assert.ok(DIGESTS.terms(data.proposals[0]));
    });

    test('acquired rights arrive with their channel limits, on 3.2 as they were hashed', () => {
      const grant = rightsGrant({ channels: ['display', 'ctv'], excluded_channels: ['ctv'] });
      for (const release of ['3.0', '3.1', '3.2']) {
        const { data, drifts } = answerTo('acquire_rights', objects.acquiredRights(grant), release, from);
        assertReadable('acquire_rights', data, release);
        assert.deepEqual(data.rights_constraint.channels, ['display', 'ctv']);
        assert.deepEqual(data.rights_constraint.excluded_channels, ['ctv']);
        assert.equal(data.rights_id, 'rights-1');
        assert.ok(!drifts.some(drift => drift.strippedFields?.some(field => /channels/.test(field))));
        if (release === '3.2') {
          assert.deepEqual(data.rights_constraint, grant);
          assert.ok(DIGESTS.rights(data.rights_constraint));
        } else {
          assert.equal(data.rights_constraint.content_digest, undefined, `${release} has no digest to match`);
        }
      }
    });

    test('a created buy reports its success and ids when a format snapshot cannot be sent', () => {
      const readable = video({ containers: ['mp4'], loudness: { target_lufs: -23 } });
      const both = objects.createdBuy([video({ containers: ['mxf'] }), readable]);
      const { data } = answerTo('create_media_buy', both, '3.2', from);
      assertReadable('create_media_buy', data, '3.2');
      assert.equal(data.media_buy_id, 'buy-1');
      assert.equal(data.status, 'completed');
      assert.equal(data.errors, undefined);
      assert.deepEqual(data.packages[0].formats_to_provide, [readable]);
      assert.ok(DIGESTS.snapshot(data.packages[0].formats_to_provide[0]));
      assert.match(data.message, /^The call succeeded\. An entry of packages\[0\]\.formats_to_provide was left out\./);
      assert.match(data.message, /AdCP 3\.3\.$/);

      const only = answerTo('create_media_buy', objects.createdBuy([video({ containers: ['mxf'] })]), '3.2', from);
      assertReadable('create_media_buy', only.data, '3.2');
      assert.deepEqual(
        only.data.packages,
        [{ package_id: 'package-1', product_id: 'product-1' }],
        'a list may not be empty'
      );

      const said = answerTo('create_media_buy', { ...both, message: 'Created.' }, '3.2', from).data.message;
      assert.match(said, /^Created\. The call succeeded\./, 'the seller’s own message stays');
    });

    test('an updated buy reports its success and revision when a format snapshot cannot be sent', () => {
      const answer = {
        status: 'completed',
        media_buy_id: 'buy-1',
        revision: 2,
        affected_packages: [{ package_id: 'package-1', formats_to_provide: [video({ containers: ['mxf'] })] }],
      };
      const { data } = answerTo('update_media_buy', answer, '3.2', from);
      assertReadable('update_media_buy', data, '3.2');
      assert.equal(data.revision, 2);
      assert.match(data.message, /^The call succeeded\. affected_packages\[0\]\.formats_to_provide was left out\./);
    });

    test('an acceptance profile 3.2 cannot carry fails one read, and is left out of a list', () => {
      const unreadable = policyProfile(objects.restrictedAttributes(['sex_gender']));
      const one = answerTo(
        'get_content_standards',
        { status: 'completed', ...objects.standards('standards-1', unreadable) },
        '3.2',
        from
      );
      assert.equal(one.refused[0].code, 'VERSION_UNSUPPORTED');
      assert.deepEqual(one.data, { errors: one.refused });

      const answer = {
        status: 'completed',
        standards: [objects.standards('standards-1', unreadable), objects.standards('standards-2', policyProfile())],
      };
      const { data } = answerTo('list_content_standards', answer, '3.2', from);
      assertReadable('list_content_standards', data, '3.2');
      const [first, second] = data.standards.map(entry => entry.policies[0]);
      assert.equal(first.acceptance_profile, undefined);
      assert.equal(first.policy, 'No misleading claims.');
      assert.deepEqual(second.acceptance_profile, policyProfile());
      assert.ok(DIGESTS.profile(second.acceptance_profile));
      // 3.2 allows no `errors` beside `standards`.
      assert.match(data.message, /^standards\[0\]\.policies\[0\]\.acceptance_profile was left out\./);

      // A profile that travels without its digest is converted as before.
      const { content_digest: _digest, ...undigested } = unreadable;
      const converted = answerTo(
        'get_content_standards',
        { status: 'completed', ...objects.standards('standards-1', undigested) },
        '3.2',
        from
      );
      assert.equal(converted.refused, undefined);
      assert.deepEqual(
        converted.data.policies[0].acceptance_profile.rules[0].requirements[0].restricted_attributes,
        []
      );
    });

    test('a served manifest arrives as it was hashed, or is left out by name', () => {
      const readable = manifest({ main: [{ asset_type: 'html', content: '<p>', width: 300, height: 250 }] });
      const unreadable = manifest({
        main: [
          { asset_type: 'video_brief', segments: [{ order: 1, duration_ms: 5000, prompt: 'Open on the product.' }] },
        ],
      });
      const { data } = answerTo('get_creative_delivery', objects.creativeDelivery([readable, unreadable]), '3.2', from);
      assertReadable('get_creative_delivery', data, '3.2');
      const [first, second] = data.creatives[0].variants;
      assert.deepEqual(first.manifest, readable);
      assert.ok(DIGESTS.manifest(first.manifest));
      assert.deepEqual(second, { variant_id: 'variant-1' });
      assert.equal(data.errors[0].field, 'creatives[0].variants[1].manifest');
    });

    test('a preview of a manifest 3.2 cannot carry fails', () => {
      const answer = {
        status: 'completed',
        response_type: 'variant',
        variant_id: 'variant-1',
        previews: [],
        manifest: manifest({
          main: [{ asset_type: 'video_brief', segments: [{ order: 1, duration_ms: 5, prompt: 'x' }] }],
        }),
      };
      const { refused } = answerTo('preview_creative', answer, '3.2', from);
      assert.deepEqual(
        refused.map(({ code, field }) => [code, field]),
        [['VERSION_UNSUPPORTED', 'manifest']]
      );
    });

    test('a buyer on 3.3 gets every part as it was hashed', () => {
      const { data } = answerTo('get_media_buys', buys(daypart, exclusion), '3.3', from);
      assert.deepEqual(data.media_buys, buys(daypart, exclusion).media_buys);
      assert.equal(data.errors, undefined);
    });

    test('a field no release defines is sent on as before, also in an object 3.2 closes', () => {
      const terms = commercialTerms({ brand: { domain: 'advertiser.example', house_style: 'plain' } });
      const { data } = answerTo('get_media_buys', buys(terms), '3.2', from);
      assert.deepEqual(data.media_buys[0].accepted_proposal.commercial_terms, terms);
      assert.ok(DIGESTS.terms(data.media_buys[0].accepted_proposal));
      assert.equal(data.errors, undefined);
    });

    test('terms that break their own release are only withheld for what 3.3 added', () => {
      const broken = commercialTerms({ start_time: 'soon' });
      const kept = answerTo('get_media_buys', buys(broken), '3.2', from).data;
      assert.deepEqual(kept.media_buys[0].accepted_proposal.commercial_terms, broken);
      const both = { ...broken, purchases: daypart.purchases };
      const { data } = answerTo('get_media_buys', buys(both), '3.2', from);
      assert.equal(data.media_buys[0].accepted_proposal, undefined);
      assert.equal(data.errors[0].details.media_buy_id, 'buy-0');
    });

    test('the input is never changed', () => {
      const answer = buys(daypart, exclusion);
      const before = structuredClone(answer);
      answerTo('get_media_buys', answer, '3.2', from);
      assert.deepEqual(answer, before);
    });
  });
}

test('get_products proposals carry no digest, so they are converted as before', () => {
  const answer = {
    status: 'completed',
    products: [],
    proposals: [
      {
        proposal_id: 'proposal-1',
        name: 'Plan',
        allocations: [{ product_id: 'product-1', allocation_percentage: 100 }],
        forecast: { points: [], demographic_system: 'videoamp' },
      },
    ],
  };
  const { data, drifts } = answerTo('get_products', answer, '3.2');
  assert.equal(data.proposals[0].forecast.demographic_system, undefined);
  assert.deepEqual(
    drifts.map(drift => drift.type),
    ['version_downgrade_fields_dropped']
  );
});

// ---------------------------------------------------------------- everything 3.3 added

/**
 * Every field, value and form AdCP 3.3 added inside an object a digest covers,
 * with an example of it and whether 3.2 accepts it. A 3.3 patch that adds
 * another fails the test below until it has an example here.
 */
const SENT = 'as hashed';
const WITHHELD = 'withheld';

const inTerms = (outcome, terms) => ({ outcome, carrier: 'terms', value: terms });
const inTargeting = (outcome, overlay) => inTerms(outcome, targeting(overlay));
const inPricing = (outcome, pricing) =>
  inTerms(
    outcome,
    commercialTerms({
      purchase: {
        pricing: { pricing_option_id: 'price-1', pricing_model: 'cpm', currency: 'USD', fixed_price: 10, ...pricing },
      },
    })
  );
const inMetric = (outcome, metric_id) =>
  inTerms(
    outcome,
    commercialTerms({
      reporting_commitments: [{ purchase_index: 0, metrics: [{ scope: 'standard', metric_id }] }],
    })
  );
const inFormat = (outcome, format) => ({ outcome, carrier: 'snapshot', value: formatSnapshot(format) });
const inVideo = (outcome, params) => inFormat(outcome, { format_kind: 'video_hosted', params });
const inTracker = (outcome, event) =>
  inFormat(outcome, {
    format_kind: 'image',
    format_option_id: 'option-1',
    params: {},
    tracker_execution_contract: {
      complete: true,
      honored: [
        {
          selector_id: 'selector-1',
          asset_type: 'pixel_tracker',
          event,
          method: 'img',
          execution_actor: 'seller',
          firing_paths: ['client'],
        },
      ],
    },
  });
const inGrant = (outcome, ...grant) => ({ outcome, carrier: 'rights', value: rightsGrant(...grant) });
const inAttestation = attestation => inGrant(WITHHELD, {}, { attestation });
const inAsset = (outcome, asset, slot = 'main') => ({
  outcome,
  carrier: 'manifest',
  value: manifest({ [slot]: [asset] }),
});
const sized = asset => ({
  height: inAsset(SENT, { ...asset, width: 300, height: 250 }),
  sizes: inAsset(SENT, { ...asset, sizes: [{ width: 300, height: 250 }] }),
});
const AGENT_URL = 'https://agent@rights.example/mcp';
const html = sized({ asset_type: 'html', content: '<p>' });
const zip = sized({ asset_type: 'zip', url: 'https://cdn.example/creative.zip' });
const tag = sized({
  asset_type: 'display_tag',
  delivery_type: 'inline_markup',
  markup_type: 'javascript',
  markup: '<p>',
});
const brief = {
  asset_type: 'video_brief',
  segments: [{ order: 1, duration_ms: 5000, prompt: 'Open on the product.' }],
};
const dayparted = { outcome: WITHHELD, carrier: 'terms', value: daypart };
const NOT_IN_AN_ANSWER = name => ({ because: name });

const ADDED_IN_3_3 = {
  'core/assets/asset-union.json: assets variant asset_type=video_brief': inAsset(WITHHELD, brief),
  'core/assets/asset-union.json: component_assets variant asset_type=video_brief': NOT_IN_AN_ANSWER(
    'component assets are placed by package, in requests that are refused when they would lose one'
  ),
  'core/assets/display-tag-asset.json: field height': tag.height,
  'core/assets/display-tag-asset.json: field width': tag.height,
  'core/assets/display-tag-asset.json: field sizes': tag.sizes,
  'core/assets/display-tag-asset.json: field location': NOT_IN_AN_ANSWER('3.2 defines it, in another arm'),
  'core/assets/display-tag-asset.json: macro_declarations minItems': NOT_IN_AN_ANSWER(
    '3.3 requires it too, outside the arm'
  ),
  'core/assets/html-asset.json: field height': html.height,
  'core/assets/html-asset.json: field width': html.height,
  'core/assets/html-asset.json: field sizes': html.sizes,
  'core/assets/zip-asset.json: field height': zip.height,
  'core/assets/zip-asset.json: field width': zip.height,
  'core/assets/zip-asset.json: field sizes': zip.sizes,
  'core/attestation-issuer.json: agent_url pattern': NOT_IN_AN_ANSWER('a rights grant is attested by a brand'),
  'core/attestation-subject.json: agent_url pattern': NOT_IN_AN_ANSWER(
    'the subject of a rights attestation is the grant'
  ),
  'core/attestation-reference.json: agent_url pattern': inAttestation({ verify_agent: { agent_url: AGENT_URL } }),
  'core/attestation-reference.json: credential_uri pattern': inAttestation({
    locator: { type: 'credential_uri', credential_uri: 'https://rights.example/credential#1' },
  }),
  'core/creative-assets.json: component_assets member names': NOT_IN_AN_ANSWER('as for video_brief above'),
  'core/creative-manifest.json: assets member names': inAsset(
    SENT,
    { asset_type: 'html', content: '<p>' },
    'Main-Slot'
  ),
  'core/daypart-target.json: field start_time (closed)': dayparted,
  'core/daypart-target.json: field end_time (closed)': dayparted,
  'core/daypart-target.json: optional start_hour': dayparted,
  'core/daypart-target.json: optional end_hour': dayparted,
  'core/demographic-targeting-intent.json: field gender': inTargeting(SENT, {
    demographics: {
      age: { min: 18, include_unknown: false },
      gender: { values: ['female'], include_unknown: false },
    },
  }),
  'core/demographic-targeting-intent.json: optional age': inTargeting(WITHHELD, {
    demographics: { gender: { values: ['female'], include_unknown: false } },
  }),
  'core/geo-metro.json: field value_labels (closed)': inTargeting(WITHHELD, {
    geo_metros: [{ system: 'nielsen_dma', values: ['501'], value_labels: { 501: 'New York' } }],
  }),
  'core/targeting.json: field value_labels (closed)': inTargeting(WITHHELD, {
    geo_metros_exclude: [{ system: 'nielsen_dma', values: ['501'], value_labels: { 501: 'New York' } }],
  }),
  'core/targeting.json: field geo_value_labels': inTargeting(SENT, {
    geo_countries: ['US'],
    geo_value_labels: { US: 'United States' },
  }),
  'core/targeting.json: field collection_lists': inTargeting(SENT, { collection_lists: [LIST] }),
  'core/targeting.json: field collection_lists_exclude': inTargeting(SENT, { collection_lists_exclude: [LIST] }),
  'core/product-audience-evidence-requirements.json: agent_url pattern': inTerms(
    WITHHELD,
    commercialTerms({
      purchase: {
        audience_evidence_requirements: {
          requirement_mode: 'preferred',
          evidence_presence: 'when_available',
          accepted_attestation_issuers: [{ type: 'agent', agent_url: AGENT_URL }],
        },
      },
    })
  ),
  'core/rights-constraint.json: field channels': inGrant(SENT, { channels: ['display'] }),
  'core/rights-constraint.json: field excluded_channels': inGrant(SENT, { excluded_channels: ['ctv'] }),
  'enums/adjustment-kind.json: eligible_adjustments operator_fee': inPricing(WITHHELD, {
    eligible_adjustments: ['operator_fee'],
  }),
  'enums/adjustment-kind.json: kind operator_fee': inPricing(WITHHELD, {
    price_breakdown: { list_price: 12, adjustments: [{ kind: 'operator_fee', name: 'service', amount: 2 }] },
  }),
  'enums/available-metric.json: metric_id print_metrics': inMetric(WITHHELD, 'print_metrics'),
  'enums/available-metric.json: metric_id publication': inMetric(WITHHELD, 'publication'),
  'enums/pixel-tracking-event.json: event start': inTracker(WITHHELD, 'start'),
  'enums/pixel-tracking-event.json: event first_quartile': inTracker(WITHHELD, 'first_quartile'),
  'enums/pixel-tracking-event.json: event midpoint': inTracker(WITHHELD, 'midpoint'),
  'enums/pixel-tracking-event.json: event third_quartile': inTracker(WITHHELD, 'third_quartile'),
  'enums/pixel-tracking-event.json: event complete': inTracker(WITHHELD, 'complete'),
  'enums/restricted-attribute.json: restricted_attributes sex_gender': {
    outcome: WITHHELD,
    carrier: 'profile',
    value: policyProfile(objects.restrictedAttributes(['sex_gender'])),
  },
  'formats/canonical/_base.json: asset_type video_brief': inFormat(WITHHELD, {
    format_kind: 'image',
    params: { slots: [{ asset_group_id: 'brief', asset_type: 'video_brief' }] },
  }),
  'formats/canonical/coordinated_placements.json: asset_type video_brief': NOT_IN_AN_ANSWER(
    'the same enum as in _base.json'
  ),
  'formats/canonical/display_tag.json: field asset_source': inFormat(SENT, {
    format_kind: 'display_tag',
    params: { asset_source: 'buyer_uploaded' },
  }),
  'formats/canonical/image_carousel.json: field card_image_sizes': inFormat(SENT, {
    format_kind: 'image_carousel',
    params: { card_image_sizes: [{ width: 300, height: 250 }] },
  }),
  'formats/canonical/image_carousel.json: field cta_values': inFormat(SENT, {
    format_kind: 'image_carousel',
    params: { cta_values: ['Shop now'] },
  }),
  'formats/canonical/video_hosted.json: field loudness': inVideo(SENT, { loudness: { target_lufs: -23 } }),
  'formats/canonical/video_hosted.json: containers mxf': inVideo(WITHHELD, { containers: ['mxf'] }),
  'formats/canonical/video_hosted.json: video_codecs mpeg2': inVideo(WITHHELD, { video_codecs: ['mpeg2'] }),
  'formats/canonical/video_hosted.json: video_codecs avc_intra': inVideo(WITHHELD, { video_codecs: ['avc_intra'] }),
  'formats/canonical/video_hosted.json: video_codecs xavc': inVideo(WITHHELD, { video_codecs: ['xavc'] }),
};

/** An answer that holds each kind of object, and where it is there. */
const CARRIERS = {
  terms: {
    tool: 'get_media_buys',
    answer: terms => buys(terms),
    read: data => data.media_buys[0].accepted_proposal,
    sent: value => objects.accepted(value, 'buy-0'),
  },
  rights: {
    tool: 'list_creatives',
    answer: grant => objects.creativeList([objects.listedCreative('creative-1', [grant])]),
    read: data => data.creatives[0].rights?.[0],
  },
  snapshot: {
    tool: 'create_media_buy',
    answer: snapshot => objects.createdBuy([snapshot]),
    read: data => data.packages[0].formats_to_provide?.[0],
  },
  manifest: {
    tool: 'get_creative_delivery',
    answer: entry => objects.creativeDelivery([entry]),
    read: data => data.creatives[0].variants[0].manifest,
  },
  profile: {
    tool: 'list_content_standards',
    answer: profile => ({ status: 'completed', standards: [objects.standards('standards-1', profile)] }),
    read: data => data.standards[0].policies[0].acceptance_profile,
  },
};

describe('everything AdCP 3.3 added inside a digest-covered object', () => {
  test('has an example here', () => {
    const found = new Set(
      [
        'media-buy/commercial-terms.json',
        'core/rights-constraint.json',
        'core/package-format-snapshot.json',
        'media-buy/acceptance-policy-profile.json',
        'governance/policy-entry.json',
        'core/creative-manifest.json',
        'core/audience-evidence.json',
        'core/audience-evidence-pin.json',
        'core/reporting-adjustment.json',
        'core/reporting-control-total.json',
        'core/response-payload-jws-envelope.json',
      ].flatMap(root => additions(root, '3.2', '3.3'))
    );
    assert.deepEqual(
      [...found].filter(entry => !Object.hasOwn(ADDED_IN_3_3, entry)),
      [],
      'Add an example to ADDED_IN_3_3 that shows whether a 3.2 peer receives it as hashed or is told it was withheld.'
    );
    assert.deepEqual(
      Object.keys(ADDED_IN_3_3).filter(entry => !found.has(entry)),
      []
    );
  });

  for (const [addition, { outcome, carrier, value, because }] of Object.entries(ADDED_IN_3_3)) {
    if (because) continue;
    for (const from of SERVERS) {
      test(`${addition}: ${outcome} (from ${from})`, () => {
        const { tool, answer, read, sent = entry => entry } = CARRIERS[carrier];
        assertReadable(tool, answer(value), '3.3');
        assert.equal(validateResponse(tool, answer(value), '3.2').valid, outcome === SENT, 'what 3.2 accepts');
        const { data } = answerTo(tool, answer(value), '3.2', from);
        assertReadable(tool, data, '3.2');
        const received = read(data);
        const told = JSON.stringify([data.errors, data.message]);
        if (outcome === SENT) {
          assert.deepEqual(received, sent(value));
          assert.ok(DIGESTS[carrier](received));
          assert.doesNotMatch(told, /left out/);
        } else {
          assert.equal(received, undefined);
          assert.match(told, /left out.*AdCP 3\.3/);
        }
      });
    }
  }
});

// ---------------------------------------------------------------- requests

describe('requests to an older seller', () => {
  const send = (tool, params, release, from = ADCP_VERSION) =>
    convertRequest(tool, params, { fromVersion: from, toVersion: release });
  const grant = rightsGrant({ excluded_channels: ['ctv'] });
  const creative = { format_kind: 'image', assets: {}, rights: [grant] };

  test('a call that changes nothing sends the channels a grant is limited to', () => {
    const requests = {
      preview_creative: { request_type: 'single', creative_manifest: creative },
      validate_input: { manifest: creative },
      context_match: { package: { creative_manifest: creative } },
    };
    for (const [tool, params] of Object.entries(requests)) {
      for (const release of ['3.0', '3.1', '3.2']) {
        const { params: sent, refusedFields, drifts } = send(tool, params, release);
        const [received] = Object.values(sent).flatMap(
          entry => entry?.rights ?? entry?.creative_manifest?.rights ?? []
        );
        assert.deepEqual(refusedFields, []);
        assert.deepEqual(received.excluded_channels, ['ctv'], `${tool} to ${release}`);
        if (release === '3.2') assert.deepEqual(received, grant);
        assert.ok(!drifts.some(drift => drift.strippedFields?.some(field => /channels/.test(field))));
      }
    }
    assert.deepEqual(
      validateRequest('preview_creative', send('preview_creative', requests.preview_creative, '3.2').params, '3.2')
        .issues ?? [],
      []
    );
  });

  test('a call pinned to the older release sends everything as written', () => {
    for (const [tool, params] of [
      ['preview_creative', { request_type: 'single', creative_manifest: creative }],
      ['check_governance', { proposal: objects.proposal(daypart) }],
    ]) {
      const pinned = convertRequest(tool, params, { fromVersion: '3.3', toVersion: '3.2', keepUndeclared: true });
      assert.deepEqual(pinned.params, params);
      assert.deepEqual(pinned.refusedFields, []);
    }
  });

  test('a call that changes something is refused, as before', () => {
    const { refusedFields } = send('build_creative', { creative_manifest: creative }, '3.2');
    assert.deepEqual(
      refusedFields.map(field => field.path),
      ['creative_manifest.rights[0].excluded_channels']
    );
  });

  test('a governance check sends the proposal as it was hashed, or is not sent', () => {
    const check = terms => ({ plan_id: 'plan-1', caller: 'https://buyer.example', proposal: objects.proposal(terms) });
    const { params, refusedFields } = send('check_governance', check(exclusion), '3.2');
    assert.deepEqual(refusedFields, []);
    assert.deepEqual(params.proposal.commercial_terms, exclusion);
    assert.ok(DIGESTS.terms(params.proposal));
    assert.deepEqual(send('check_governance', check(daypart), '3.2').refusedFields, [
      { path: 'proposal.commercial_terms', introducedIn: '3.3' },
    ]);
  });
});

// ---------------------------------------------------------------- end to end

/** A buyer's call over MCP to a seller that validates what it sends, and what the seller was told. */
async function seller(t, config) {
  const events = [];
  const logged = [];
  const log = (message, meta) => logged.push(JSON.stringify([message, meta]));
  const server = createAdcpServer({
    name: 'seller',
    version: '1.0.0',
    idempotency: 'disabled',
    capabilities: { supported_versions: ['3.0', '3.1', '3.2', '3.3'] },
    validation: { requests: 'off', responses: 'strict' },
    logger: { debug: log, info: log, warn: log, error: log },
    onVersionTranslation: event => events.push(event),
    ...config,
  });
  const client = new Client({ name: 'buyer', version: '1.0.0' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  const send = near.send.bind(near);
  near.send = (message, options) =>
    send(message, { ...options, authInfo: { token: 'token', clientId: 'buyer', scopes: [] } });
  await server.connect(far);
  await client.connect(near);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const call = async (tool, release, args = {}) => {
    const result = await client.callTool({ name: tool, arguments: { ...args, adcp_version: release } });
    if (result.structuredContent) {
      assert.deepEqual(JSON.parse(result.content.at(-1).text), result.structuredContent, 'both forms agree');
    }
    return result;
  };
  return { call, events, logged };
}

describe('over MCP, from a seller that validates its answers', () => {
  test('get_media_buys', async t => {
    const { call, events, logged } = await seller(t, {
      mediaBuy: { getMediaBuys: async () => buys(daypart, exclusion) },
    });
    const { structuredContent: older, isError } = await call('get_media_buys', '3.2');
    assert.ok(!isError);
    assertReadable('get_media_buys', older, '3.2');
    assert.equal(older.media_buys[0].accepted_proposal, undefined);
    assert.equal(older.errors[0].details.media_buy_id, 'buy-0');
    assert.ok(DIGESTS.terms(older.media_buys[1].accepted_proposal));
    assert.deepEqual(older.media_buys[1].accepted_proposal.commercial_terms, exclusion);
    const told = events.flatMap(event => event.drifts).map(drift => drift.type);
    assert.ok(told.includes('version_hashed_terms_withheld'));
    assert.ok(!told.includes('version_downgrade_fields_dropped'));
    assert.ok(logged.some(line => /withheld media_buys\[0\]\.accepted_proposal\.commercial_terms/.test(line)));

    const { structuredContent: current } = await call('get_media_buys', '3.3');
    assert.ok(current.media_buys.every(buy => DIGESTS.terms(buy.accepted_proposal)));
    assert.equal(current.errors, undefined);
  });

  test('acquire_rights', async t => {
    const grant = rightsGrant({ excluded_channels: ['ctv'] });
    const { call } = await seller(t, { brandRights: { acquireRights: async () => objects.acquiredRights(grant) } });
    for (const release of ['3.1', '3.2', '3.3']) {
      const { structuredContent, isError } = await call('acquire_rights', release);
      assert.ok(!isError);
      assertReadable('acquire_rights', structuredContent, release);
      assert.equal(structuredContent.rights_id, 'rights-1');
      assert.deepEqual(structuredContent.rights_constraint.excluded_channels, ['ctv']);
      if (release !== '3.1') assert.ok(DIGESTS.rights(structuredContent.rights_constraint));
    }
  });

  test('request_proposals', async t => {
    const { call } = await seller(t, {
      mediaBuy: {
        requestProposals: async () => ({
          outcome: 'proposed',
          proposals: [objects.proposal(exclusion)],
          products: [{ product_id: 'product-1', name: 'Product' }],
        }),
      },
    });
    const { structuredContent } = await call('request_proposals', '3.2', { brief: 'A plan' });
    assertReadable('request_proposals', structuredContent, '3.2');
    assert.deepEqual(structuredContent.proposals[0].commercial_terms, exclusion);
    assert.ok(DIGESTS.terms(structuredContent.proposals[0]));
  });

  test('create_media_buy succeeds with its ids, and a retry replays the same answer', async t => {
    let runs = 0;
    const { call } = await seller(t, {
      idempotency: createIdempotencyStore({ backend: memoryBackend(), ttlSeconds: 86400 }),
      resolveIdempotencyPrincipal: () => 'buyer',
      mediaBuy: {
        createMediaBuy: async () => {
          runs += 1;
          return objects.createdBuy([video({ containers: ['mxf'] })]);
        },
      },
    });
    const args = { idempotency_key: '4f7a5d6e-0f3b-4c1c-9d55-3a1f9a0a7c11', brand: { domain: 'advertiser.example' } };
    const first = await call('create_media_buy', '3.2', args);
    assert.ok(!first.isError);
    assertReadable('create_media_buy', first.structuredContent, '3.2');
    assert.equal(first.structuredContent.media_buy_id, 'buy-1');
    assert.match(first.structuredContent.message, /formats_to_provide was left out/);
    const { replayed, ...again } = (await call('create_media_buy', '3.2', args)).structuredContent;
    assert.equal(replayed, true);
    assert.deepEqual(again, first.structuredContent);
    assert.equal(runs, 1);
  });

  test('get_content_standards fails with the release to call', async t => {
    const standards = objects.standards('standards-1', policyProfile(objects.restrictedAttributes(['sex_gender'])));
    const { call } = await seller(t, { governance: { getContentStandards: async () => standards } });
    const { structuredContent, isError } = await call('get_content_standards', '3.2');
    assert.equal(isError, true);
    assert.equal(structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED');
    assert.equal(structuredContent.adcp_error.details.readable_in, '3.3');
    assert.ok(structuredContent.adcp_error.details.supported_versions.includes('3.3'));
    assert.ok(!(await call('get_content_standards', '3.3')).isError);
  });
});

test('webhooks and results of tasks that finish later follow the same rule', () => {
  const answer = objects.createdBuy([video({ containers: ['mxf'] })]);
  for (const result of [
    projectResponseForRelease('create_media_buy', answer, '3.2', '3.3'),
    projectTaskResultForRelease('create_media_buy', answer, { fromVersion: '3.3', toVersion: '3.2' }).data,
  ]) {
    assertReadable('create_media_buy', result, '3.2');
    assert.equal(result.media_buy_id, 'buy-1');
    assert.match(result.message, /formats_to_provide was left out/);
  }
});

// ---------------------------------------------------------------- waiting for a decision

describe('state-changing answers whose older shape requires the part', { todo: 'pending on #4111' }, () => {
  test('commitments: accept_proposal, buy_products, finalized refine_proposals, acquire_rights, update_rights');
  test('drafts: request_proposals and revised refine_proposals');
});
