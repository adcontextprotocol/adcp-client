/**
 * What a digest covers reaches an older AdCP 3.x peer exactly as it was hashed,
 * or is withheld and the peer is told (`src/lib/adapters/version/as-hashed.ts`,
 * adcontextprotocol/adcp-client#4111).
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

const { ADCP_VERSION, convertRequest, downgradeResponse, projectResponseForRelease } = {
  ...require('../../dist/lib/version.js'),
  ...require('../../dist/lib/adapters/version/index.js'),
};
const { withStandIns } = require('../../dist/lib/adapters/version/as-hashed.js');
const { projectTaskResultForRelease } = require('../../dist/lib/server/decisioning/runtime/task-result-release.js');
const { createAdcpServer } = require('../../dist/lib/server/legacy/v5');
const { verifyRefineProposalsResponse } = require('../../dist/lib/negotiation/verification.js');
const { valueAt } = require('../../dist/lib/adapters/version/payload-paths.js');
const { adcpError, createIdempotencyStore, memoryBackend } = require('../../dist/lib/server/index.js');
const { createA2AAdapter } = require('../../dist/lib/server/a2a-adapter.js');
const { AgentClient } = require('../../dist/lib/index.js');
const { validateRequest, validateResponse } = require('../../dist/lib/validation/schema-validator.js');
const { additions } = require('../helpers/schema-additions.js');
const objects = require('../helpers/hashed-objects.js');

const { DIGESTS, commercialTerms, mediaBuy, rightsGrant, formatSnapshot, manifest, policyProfile } = objects;
const { reportingAdjustment } = objects;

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
      assert.match(
        error.message,
        /accepted_proposal was left out\. .* AdCP 3\.2 does not define.* AdCP 3\.3 is needed to read it\.$/
      );
      assert.deepEqual(
        { ...error, message: undefined },
        {
          code: 'VERSION_UNSUPPORTED',
          message: undefined,
          recovery: 'correctable',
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
      assert.match(data.message, /AdCP 3\.3 is needed to read it\.$/);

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
      const { data, refused } = answerTo('update_media_buy', answer, '3.2', from);
      assert.equal(refused, undefined);
      assertReadable('update_media_buy', data, '3.2');
      assert.equal(data.status, 'completed');
      assert.equal(data.media_buy_id, 'buy-1');
      assert.equal(data.revision, 2);
      assert.deepEqual(data.affected_packages, [{ package_id: 'package-1' }]);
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

  test('a manifest whose rights the older release has no form for is not sent', () => {
    const unreadable = {
      ...creative,
      rights: [rightsGrant({}, { attestation: { verify_agent: { agent_url: 'https://agent@rights.example/mcp' } } })],
    };
    for (const [tool, params, path] of [
      ['preview_creative', { request_type: 'single', creative_manifest: unreadable }, 'creative_manifest.rights[0]'],
      ['validate_input', { manifest: unreadable }, 'manifest.rights[0]'],
    ]) {
      const { refusedFields } = send(tool, params, '3.2');
      assert.deepEqual(
        refusedFields.map(field => [field.path, field.introducedIn]),
        [[path, '3.3']]
      );
      assert.match(refusedFields[0].suggestion, /covered by a digest.*supports AdCP 3\.3/);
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
    const [refused, ...rest] = send('check_governance', check(daypart), '3.2').refusedFields;
    assert.deepEqual([refused.path, refused.introducedIn, rest], ['proposal.commercial_terms', '3.3', []]);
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

  test('what a refused preview had to say beside the manifest goes to the seller’s log', async t => {
    // 3.2 has no `errors` in the answer to preview_creative.
    const own = { code: 'CREATIVE_NOTE', message: 'Rendered without the end card.' };
    const { call, logged } = await seller(t, {
      creative: {
        previewCreative: async () => ({
          response_type: 'variant',
          variant_id: 'variant-1',
          previews: [],
          manifest: manifest({ main: [brief] }),
          errors: [own],
        }),
      },
    });
    const { structuredContent } = await call('preview_creative', '3.2');
    assert.equal(structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED');
    assert.equal(structuredContent.errors, undefined);
    assert.ok(
      logged.some(entry => /errors were left out of a refused answer/.test(entry) && entry.includes(own.message))
    );
  });
});

test('webhooks and results of tasks that finish later follow the same rule', () => {
  const answer = objects.createdBuy([video({ containers: ['mxf'] })]);
  for (const result of [
    projectResponseForRelease('create_media_buy', answer, '3.2', '3.3'),
    projectTaskResultForRelease(
      'create_media_buy',
      answer,
      { fromVersion: '3.3', toVersion: '3.2' },
      { status: 'completed' }
    ).data,
  ]) {
    assertReadable('create_media_buy', result, '3.2');
    assert.equal(result.media_buy_id, 'buy-1');
    assert.match(result.message, /formats_to_provide was left out/);
  }
});

// ---------------------------------------------------------------- calls that changed something

const product = { product_id: 'product-1', name: 'Product' };
/** 4.0 requires these names of a listed creative. */
const LISTED_AT = { created_at: '2027-01-01T00:00:00Z', updated_at: '2027-01-01T00:00:00Z' };
/** Terms that only a 3.3 buyer can read, each with its own budget so that alternatives differ. */
const unreadableTerms = amount => ({ ...daypart, total_budget: { amount, currency: 'USD' } });
const draft = (proposal_id, terms, members) => objects.proposal(terms, { proposal_id, ...members });
const successor = (source, proposal_id, terms, members) =>
  draft(proposal_id, terms, { parent_proposal_id: source, ...members });
const inThreeThreeOnly = manifest({ main: [brief] });
const unreadableGrant = rightsGrant({}, { attestation: { verify_agent: { agent_url: AGENT_URL } } });

const commitment = terms => ({
  status: 'completed',
  media_buy_id: 'buy-1',
  revision: 1,
  accepted_proposal: objects.accepted(terms),
  purchase_bindings: [{ purchase_index: 0, product_id: 'product-1', package_id: 'package-1' }],
  available_actions: [],
});
const finalized = (...terms) => ({
  status: 'completed',
  results: terms.map((entry, index) => ({
    source_proposal_id: `draft-${index}`,
    outcome: 'finalized',
    proposal: successor(`draft-${index}`, `committed-${index}`, entry, { proposal_status: 'committed' }),
  })),
  products: [product],
});
const updatedRights = grant => {
  const { rights_status: _status, brand_id: _brand, ...answer } = objects.acquiredRights(grant);
  return answer;
};

/** Every kind of commitment with a part 3.2 cannot carry: where it is, and what its digest covers. */
const COMMITMENTS = {
  accept_proposal: {
    answer: commitment(daypart),
    part: 'accepted_proposal.commercial_terms',
    holds: data => DIGESTS.terms(data.accepted_proposal),
    ids: { media_buy_id: 'buy-1', revision: 1 },
  },
  buy_products: {
    answer: commitment(daypart),
    part: 'accepted_proposal.commercial_terms',
    holds: data => DIGESTS.terms(data.accepted_proposal),
    ids: { media_buy_id: 'buy-1', revision: 1 },
  },
  refine_proposals: {
    answer: finalized(plainTerms, daypart),
    part: 'results[1].proposal.commercial_terms',
    holds: data => data.results.every(result => DIGESTS.terms(result.proposal)),
    ids: {},
  },
  acquire_rights: {
    answer: objects.acquiredRights(unreadableGrant),
    part: 'rights_constraint',
    holds: data => DIGESTS.rights(data.rights_constraint),
    ids: { rights_id: 'rights-1', rights_status: 'acquired' },
  },
  update_rights: {
    answer: updatedRights(unreadableGrant),
    part: 'rights_constraint',
    holds: data => DIGESTS.rights(data.rights_constraint),
    ids: { rights_id: 'rights-1' },
  },
  build_creative: {
    answer: { status: 'completed', creative_manifest: inThreeThreeOnly, build_variant_id: 'build-1' },
    part: 'creative_manifest',
    holds: data => DIGESTS.manifest(data.creative_manifest),
    ids: { build_variant_id: 'build-1' },
  },
};

const pathText = path => path.reduce((text, at) => (typeof at === 'number' ? `${text}[${at}]` : `${text}.${at}`));

for (const from of SERVERS) {
  describe(`what an AdCP ${from} seller agreed to, answered to a 3.2 buyer that cannot read it`, () => {
    for (const [tool, { answer, part, holds, ids }] of Object.entries(COMMITMENTS)) {
      test(`${tool}: the terms arrive as they were hashed, in a success with its ids`, () => {
        assertReadable(tool, answer, '3.3');
        const { data, refused, unaccepted, drifts } = answerTo(tool, answer, '3.2', from);
        assert.equal(refused, undefined);
        assert.deepEqual(data, answer, 'nothing was changed, removed or added');
        assert.ok(holds(data));
        for (const [name, value] of Object.entries(ids)) assert.deepEqual(data[name], value);
        // A 3.2 buyer that validates strictly sees an error, in that one place.
        assert.equal(validateResponse(tool, data, '3.2').valid, false);
        assert.deepEqual(
          unaccepted.map(({ path }) => pathText(path)),
          [part]
        );
        assertReadable(tool, withStandIns(data, unaccepted), '3.2');
        const [drift] = drifts.filter(entry => entry.type === 'version_hashed_terms_sent_unaccepted');
        assert.deepEqual(drift.undeclaredFields, [part]);
        assert.ok(!drifts.some(entry => entry.strippedFields), 'the seller is not told that anything was removed');
      });
    }

    test('terms 3.2 accepts need no exemption', () => {
      const { data, unaccepted, drifts } = answerTo('accept_proposal', commitment(exclusion), '3.2', from);
      assertReadable('accept_proposal', data, '3.2');
      assert.deepEqual(data, commitment(exclusion));
      assert.equal(unaccepted, undefined);
      assert.ok(!drifts.some(entry => entry.type === 'version_hashed_terms_sent_unaccepted'));
    });

    // 3.3 allows a seller's own field in more objects than 3.2 does.
    const OWN_FIELDS = {
      'a daypart': targeting({
        daypart_targets: [{ days: ['monday'], start_hour: 6, end_hour: 9, x_vendor: 'prime time' }],
      }),
      'the brand': commercialTerms({ brand: { domain: 'advertiser.example', house_style: 'plain' } }),
      'terms 3.2 cannot carry either': targeting({
        daypart_targets: [{ days: ['monday'], start_time: '06:30', end_time: '09:30', x_vendor: 'prime time' }],
      }),
    };
    for (const [where, terms] of Object.entries(OWN_FIELDS)) {
      test(`a seller's own field in ${where} is sent, and only a check of those terms looks past it`, () => {
        const answer = commitment(terms);
        assertReadable('accept_proposal', answer, '3.3');
        const { data, unaccepted, drifts } = answerTo('accept_proposal', answer, '3.2', from);
        assert.deepEqual(data, answer);
        assert.ok(DIGESTS.terms(data.accepted_proposal));
        assert.equal(validateResponse('accept_proposal', data, '3.2').valid, false);
        assertReadable('accept_proposal', withStandIns(data, unaccepted), '3.2');
        const told = drifts.filter(entry => entry.type === 'version_hashed_terms_sent_unaccepted');
        assert.deepEqual(
          told.map(entry => entry.undeclaredFields),
          [['accepted_proposal.commercial_terms']]
        );
        assert.match(told[0].message, /A peer that validates against AdCP 3\.2 sees an error there\.$/);
      });
    }

    test("a seller's own field its own release does not allow is not exempt", () => {
      const terms = commercialTerms({ purchase: { pricing: { ...plainTerms.purchases[0].pricing, x_vendor: 1 } } });
      terms.total_budget = { amount: 1, currency: 'USD', x_vendor: 1 };
      const answer = commitment(terms);
      const objection = release => JSON.stringify(validateResponse('accept_proposal', answer, release).issues ?? []);
      assert.match(objection('3.3'), /additional propert/);
      const { data, unaccepted } = answerTo('accept_proposal', answer, '3.2', from);
      assert.deepEqual(data, answer);
      assert.equal(unaccepted, undefined);
    });

    test('a list with such a field in one entry stays readable, whatever kind of part it is in', () => {
      const own = { house_style: 'plain' };
      const terms = OWN_FIELDS['the brand'];
      const adjustment = reportingAdjustment('adjustment-2', { x_vendor: 'note' });
      for (const [tool, answer, expected] of [
        ['get_media_buys', buys(plainTerms, terms), ['media_buys[1].accepted_proposal.commercial_terms']],
        [
          'request_proposals',
          {
            status: 'completed',
            outcome: 'proposed',
            proposals: [draft('a', plainTerms), draft('b', terms)],
            products: [product],
          },
          ['proposals[1].commercial_terms'],
        ],
        [
          'get_reporting_status',
          objects.reportingStatus([reportingAdjustment('adjustment-1'), adjustment]),
          ['adjustments[1]'],
        ],
        [
          'list_creatives',
          objects.creativeList([
            { ...objects.listedCreative('creative-1', [rightsGrant()]), ...LISTED_AT },
            {
              ...objects.listedCreative('creative-2', [
                rightsGrant({ rights_holder: { domain: 'holder.example', ...own } }),
              ]),
              ...LISTED_AT,
            },
          ]),
          ['creatives[1].rights[0]'],
        ],
      ]) {
        assertReadable(tool, answer, '3.3');
        const { data, unaccepted } = answerTo(tool, answer, '3.2', from);
        assert.equal(data.errors, undefined, tool);
        for (const { path } of unaccepted) assert.deepEqual(valueAt(data, path), valueAt(answer, path), tool);
        assert.deepEqual(
          unaccepted.map(({ path }) => pathText(path)),
          expected,
          tool
        );
        assertReadable(tool, withStandIns(data, unaccepted), '3.2');
      }
    });

    test('built manifests are sent as they were hashed in every form of the answer', () => {
      const readable = manifest({ main: [{ asset_type: 'html', content: '<p>' }] });
      const grants = { format_kind: 'image', assets: {}, rights: [rightsGrant(), unreadableGrant] };
      const variants = entries =>
        entries.map((creative_manifest, index) => ({ build_variant_id: `build-${index}`, creative_manifest }));
      for (const [answer, expected] of [
        [{ creative_manifests: [readable, inThreeThreeOnly] }, ['creative_manifests[1]']],
        [
          { creatives: [{ variants: variants([inThreeThreeOnly, readable, inThreeThreeOnly]) }] },
          ['creatives[0].variants[0].creative_manifest', 'creatives[0].variants[2].creative_manifest'],
        ],
        [{ creative_manifest: grants }, ['creative_manifest.rights[1]']],
      ]) {
        const whole = { status: 'completed', ...answer };
        assertReadable('build_creative', whole, '3.3');
        const { data, unaccepted } = answerTo('build_creative', whole, '3.2', from);
        assert.deepEqual(data, whole);
        assert.deepEqual(
          unaccepted.map(({ path }) => pathText(path)),
          expected
        );
        assertReadable('build_creative', withStandIns(data, unaccepted), '3.2');
      }
    });

    test('the terms of a cancellation can be exempted too', () => {
      const terms = { ...daypart, cancellation_terms: { effective_at: '2027-01-15T00:00:00Z' } };
      const answer = commitment(terms);
      Object.assign(answer.accepted_proposal, {
        proposal_kind: 'media_buy_cancellation',
        parent_proposal_id: 'proposal-0',
        base_media_buy_revision: 1,
      });
      assertReadable('accept_proposal', answer, '3.3');
      const { data, unaccepted } = answerTo('accept_proposal', answer, '3.2', from);
      assertReadable('accept_proposal', withStandIns(data, unaccepted), '3.2');
    });

    test('nothing around the terms is exempt, nor are terms that break their own release', () => {
      const { purchase_bindings: _bindings, ...incomplete } = commitment(daypart);
      const elsewhere = answerTo('accept_proposal', incomplete, '3.2', from);
      const outcome = validateResponse('accept_proposal', withStandIns(elsewhere.data, elsewhere.unaccepted), '3.2');
      assert.equal(outcome.valid, false);
      assert.match(JSON.stringify(outcome.issues), /purchase_bindings/);

      const proposal = commitment(daypart);
      delete proposal.accepted_proposal.name;
      const beside = answerTo('accept_proposal', proposal, '3.2', from);
      assert.equal(
        validateResponse('accept_proposal', withStandIns(beside.data, beside.unaccepted), '3.2').valid,
        false
      );

      const broken = answerTo('accept_proposal', commitment({ ...daypart, start_time: 'soon' }), '3.2', from);
      assert.equal(broken.unaccepted, undefined);
      assert.equal(broken.data.accepted_proposal.commercial_terms.start_time, 'soon');
    });
  });

  describe(`drafts of an AdCP ${from} seller, answered to a 3.2 buyer`, () => {
    const proposed = (...proposals) => ({
      status: 'completed',
      outcome: 'proposed',
      proposals,
      products: [product],
    });
    const refined = (...results) => ({ status: 'completed', results, products: [product] });
    const revised = (source_proposal_id, ...proposals) => ({ source_proposal_id, outcome: 'revised', proposals });
    const request = refinements => ({ adcp_version: '3.2', refinements });
    const revise = (proposal_id, count) => ({
      proposal_id,
      action: 'revise',
      ask: 'More reach',
      ...(count && { alternatives: { count } }),
    });
    /** What a buyer's SDK on 3.2 checks: the shape, the lineage, the count and the digests. */
    const assertVerifies = (refinements, data) =>
      assert.deepEqual(verifyRefineProposalsResponse(request(refinements), data, { adcpVersion: '3.2' }).issues, []);

    test('request_proposals sends the readable drafts and names each one left out', () => {
      const readable = draft('readable', exclusion);
      const answer = proposed(draft('one', unreadableTerms(1)), readable, draft('two', unreadableTerms(2)));
      assertReadable('request_proposals', answer, '3.3');
      const { data, refused, drifts } = answerTo('request_proposals', answer, '3.2', from);
      assert.equal(refused, undefined);
      assertReadable('request_proposals', data, '3.2');
      assert.deepEqual(data.proposals, [readable]);
      assert.deepEqual(data.products, [product]);
      assert.equal(data.status, 'completed');
      assert.equal(data.message, undefined);
      assert.deepEqual(
        data.errors.map(({ message, ...error }) => error),
        ['one', 'two'].map(proposal_id => ({
          code: 'VERSION_UNSUPPORTED',
          recovery: 'correctable',
          field: 'proposals',
          details: { proposal_id, readable_in: '3.3' },
        }))
      );
      assert.match(data.errors[0].message, /^Draft proposal one was left out of proposals\..* AdCP 3\.3 is needed/);
      const [drift] = drifts.filter(entry => entry.type === 'version_hashed_terms_withheld');
      assert.deepEqual(drift.strippedFields, ['proposals[0].commercial_terms', 'proposals[2].commercial_terms']);
    });

    test('request_proposals keeps the errors the seller reported itself', () => {
      const own = { code: 'PARTIAL_COVERAGE', message: 'Two of three regions.' };
      const answer = { ...proposed(draft('a', plainTerms), draft('b', daypart)), errors: [own] };
      const { data } = answerTo('request_proposals', answer, '3.2', from);
      assert.deepEqual(data.errors[0], own);
      assert.equal(data.errors[1].details.proposal_id, 'b');
    });

    test('request_proposals with no readable draft is an error that names them all', () => {
      const answer = proposed(draft('one', unreadableTerms(1)), draft('two', unreadableTerms(2)));
      const { data, refused, unaccepted } = answerTo('request_proposals', answer, '3.2', from);
      assert.equal(unaccepted, undefined);
      assert.deepEqual(data, { errors: refused });
      const [{ message, ...error }, ...others] = refused;
      assert.deepEqual(others, []);
      assert.deepEqual(error, {
        code: 'VERSION_UNSUPPORTED',
        recovery: 'correctable',
        field: 'proposals',
        details: { proposal_ids: ['one', 'two'], readable_in: '3.3' },
      });
      assert.match(
        message,
        /\(one, two\).* Retry at AdCP 3\.3, if this seller serves it, with a new idempotency_key\.$/
      );
    });

    test('a revision with one alternative left out is partial, and says why', () => {
      const answer = refined(
        revised('source', successor('source', 'a', plainTerms), successor('source', 'b', unreadableTerms(1)))
      );
      const { data, refused } = answerTo('refine_proposals', answer, '3.2', from);
      assert.equal(refused, undefined);
      assertReadable('refine_proposals', data, '3.2');
      const [{ reason, ...result }] = data.results;
      assert.deepEqual(result, {
        source_proposal_id: 'source',
        outcome: 'partial',
        proposals: [successor('source', 'a', plainTerms)],
        reason_code: 'alternatives_unavailable',
      });
      assert.match(
        reason,
        /^The seller did revise this proposal, but a draft \(b\) .* AdCP 3\.3 is needed to read it\.$/
      );
      assert.deepEqual(data.errors[0].details, { proposal_id: 'b', readable_in: '3.3' });
      assert.equal(data.errors[0].field, 'results[0].proposals');
      assertVerifies([revise('source', 2)], data);
    });

    test('a batch keeps the readable results and marks each other source unable', () => {
      const answer = refined(
        revised('x', successor('x', 'x-1', unreadableTerms(1)), successor('x', 'x-2', unreadableTerms(2))),
        revised('y', successor('y', 'y-1', exclusion)),
        revised('z', successor('z', 'z-1', unreadableTerms(3)))
      );
      assertReadable('refine_proposals', answer, '3.3');
      const { data, refused } = answerTo('refine_proposals', answer, '3.2', from);
      assert.equal(refused, undefined);
      assertReadable('refine_proposals', data, '3.2');
      const [x, y, z] = data.results;
      assert.deepEqual(y, answer.results[1]);
      for (const [result, source, ids] of [
        [x, 'x', 'x-1, x-2'],
        [z, 'z', 'z-1'],
      ]) {
        const { reason, ...rest } = result;
        assert.deepEqual(rest, {
          source_proposal_id: source,
          outcome: 'unable',
          reason_code: 'unsupported_dimension',
        });
        assert.ok(reason.startsWith('The seller did revise this proposal, but '));
        assert.ok(reason.includes(`(${ids})`));
        assert.match(reason, /AdCP 3\.3 is needed to read (?:it|them)\.$/);
      }
      assert.deepEqual(
        data.errors.map(error => [error.code, error.field, error.details.proposal_id]),
        [
          ['VERSION_UNSUPPORTED', 'results[0].proposals', 'x-1'],
          ['VERSION_UNSUPPORTED', 'results[0].proposals', 'x-2'],
          ['VERSION_UNSUPPORTED', 'results[2].proposals', 'z-1'],
        ]
      );
      assertVerifies([revise('x', 2), revise('y'), revise('z')], data);
    });

    test('a constraint the seller did not meet stays the reason', () => {
      const unmet = {
        outcome: 'partial',
        reason_code: 'constraint_unsatisfiable',
        reason: 'The budget is too low.',
        unsatisfied_constraints: ['total_budget'],
      };
      const partial = (...proposals) => ({ source_proposal_id: 'source', proposals, ...unmet });
      const other = revised('other', successor('other', 'o', plainTerms));
      const some = answerTo(
        'refine_proposals',
        refined(partial(successor('source', 'a', plainTerms), successor('source', 'b', daypart)), other),
        '3.2',
        from
      ).data;
      const none = answerTo(
        'refine_proposals',
        refined(partial(successor('source', 'b', daypart)), other),
        '3.2',
        from
      ).data;
      for (const [data, outcome] of [
        [some, 'partial'],
        [none, 'unable'],
      ]) {
        assertReadable('refine_proposals', data, '3.2');
        const [result] = data.results;
        assert.equal(result.outcome, outcome);
        assert.equal(result.reason_code, 'constraint_unsatisfiable');
        assert.deepEqual(result.unsatisfied_constraints, ['total_budget']);
        assert.match(result.reason, /^The budget is too low\. The seller did revise this proposal/);
      }
    });

    test('a batch stays a success when the seller refused one source and the other’s revision is unreadable', () => {
      const declined = {
        source_proposal_id: 'y',
        outcome: 'unable',
        reason_code: 'commercially_declined',
        reason: 'Not at this price.',
      };
      const answer = refined(revised('x', successor('x', 'x-1', daypart)), declined);
      const { data, refused } = answerTo('refine_proposals', answer, '3.2', from);
      assert.equal(refused, undefined);
      assertReadable('refine_proposals', data, '3.2');
      assert.equal(data.status, 'completed');
      assert.deepEqual(data.results[1], declined);
      assert.equal(data.results[0].outcome, 'unable');
      assert.match(data.results[0].reason, /^The seller did revise this proposal, but a draft \(x-1\) /);
      assert.deepEqual(
        data.errors.map(error => [error.code, error.field, error.details.proposal_id]),
        [['VERSION_UNSUPPORTED', 'results[0].proposals', 'x-1']]
      );
    });

    test('refine_proposals with no readable draft is an error that names them all', () => {
      const answer = refined(
        revised('x', successor('x', 'x-1', unreadableTerms(1)), successor('x', 'x-2', unreadableTerms(2))),
        revised('y', successor('y', 'y-1', unreadableTerms(3)))
      );
      const { refused } = answerTo('refine_proposals', answer, '3.2', from);
      assert.deepEqual(refused[0].details, { proposal_ids: ['x-1', 'x-2', 'y-1'], readable_in: '3.3' });
      assert.equal(refused[0].field, 'results');
    });

    test('a buyer on 3.3 gets every draft, and the input is never changed', () => {
      const answer = refined(
        revised('x', successor('x', 'x-1', unreadableTerms(1))),
        revised('y', successor('y', 'y-1', plainTerms), successor('y', 'y-2', unreadableTerms(2)))
      );
      const before = structuredClone(answer);
      answerTo('refine_proposals', answer, '3.2', from);
      assert.deepEqual(answer, before);
      assert.deepEqual(answerTo('refine_proposals', answer, '3.3', from).data.results, before.results);
    });
  });
}

describe('calls that changed something, over MCP, from a seller that validates its answers', () => {
  const once = (runs, answer) => async () => {
    runs.count = (runs.count ?? 0) + 1;
    const { status: _status, ...body } = answer;
    return structuredClone(body);
  };
  const handlers = (tool, handler) =>
    ({
      accept_proposal: { mediaBuy: { acceptProposal: handler } },
      buy_products: { mediaBuy: { buyProducts: handler } },
      request_proposals: { mediaBuy: { requestProposals: handler } },
      refine_proposals: {
        proposalNegotiation: {
          capabilities: { supported_dimensions: [] },
          resolveScope: () => ({ tenant_id: 'tenant', principal_id: 'buyer' }),
          refineProposals: handler,
        },
      },
      acquire_rights: { brandRights: { acquireRights: handler } },
      update_rights: { brandRights: { updateRights: handler } },
      build_creative: { creative: { buildCreative: handler } },
    })[tool];
  const seller32 = (t, tool, answer, runs = {}) =>
    seller(t, {
      idempotency: createIdempotencyStore({ backend: memoryBackend(), ttlSeconds: 86400 }),
      resolveIdempotencyPrincipal: () => 'buyer',
      ...handlers(tool, once(runs, answer)),
    });
  let keys = 0;
  const newKey = () => `4f7a5d6e-0f3b-4c1c-9d55-${String(++keys).padStart(12, '0')}`;
  const args = () => ({ idempotency_key: newKey(), brand: { domain: 'advertiser.example' } });

  for (const [tool, { answer, holds, ids }] of Object.entries(COMMITMENTS)) {
    test(`${tool} succeeds with the terms as they were hashed, and a retry replays the same answer`, async t => {
      const runs = {};
      const { call, events } = await seller32(t, tool, answer, runs);
      const params = args();
      const { structuredContent: first, isError } = await call(tool, '3.2', params);
      assert.ok(!isError, JSON.stringify(first));
      assert.equal(first.adcp_error, undefined);
      assert.equal(first.errors, undefined);
      assert.ok(holds(first));
      for (const [name, value] of Object.entries(ids)) assert.deepEqual(first[name], value);
      const { replayed, ...again } = (await call(tool, '3.2', params)).structuredContent;
      assert.equal(replayed, true);
      assert.deepEqual(again, first);
      assert.equal(runs.count, 1);
      assert.ok(
        events.flatMap(event => event.drifts).some(drift => drift.type === 'version_hashed_terms_sent_unaccepted')
      );
    });
  }

  for (const tool of ['buy_products', 'accept_proposal']) {
    test(`${tool} projects purchase binding extensions for 3.2 and replays the completed purchase`, async t => {
      const answer = commitment(plainTerms);
      const bindings = structuredClone(answer.purchase_bindings);
      answer.purchase_bindings[0].x_vendor = 1;
      const runs = {};
      const { call, events } = await seller32(t, tool, answer, runs);
      const params = args();
      const { structuredContent: first, isError } = await call(tool, '3.2', params);
      assert.ok(!isError, JSON.stringify(first));
      assert.deepEqual(first.purchase_bindings, bindings);
      assert.deepEqual(first.accepted_proposal, answer.accepted_proposal);
      assert.ok(
        events
          .flatMap(event => event.drifts)
          .some(drift => drift.strippedFields?.includes('purchase_bindings[0].x_vendor'))
      );
      const { replayed, ...again } = (await call(tool, '3.2', params)).structuredContent;
      assert.equal(replayed, true);
      assert.deepEqual(again, first);
      assert.equal(runs.count, 1);

      const current = await call(tool, '3.3', args());
      assert.equal(current.structuredContent.purchase_bindings[0].x_vendor, 1);
    });
  }

  const ownField = targeting({
    daypart_targets: [{ days: ['monday'], start_hour: 6, end_hour: 9, x_vendor: 'prime time' }],
  });
  for (const [tool, answer, held] of [
    ['buy_products', commitment(ownField), data => [data.accepted_proposal]],
    ['accept_proposal', commitment(ownField), data => [data.accepted_proposal]],
    ['refine_proposals', finalized(plainTerms, ownField), data => data.results.map(result => result.proposal)],
    [
      'request_proposals',
      { outcome: 'proposed', proposals: [draft('a', plainTerms), draft('b', ownField)], products: [product] },
      data => data.proposals,
    ],
  ]) {
    test(`${tool} succeeds with a seller's own field in the terms, once`, async t => {
      const runs = {};
      const { call } = await seller32(t, tool, answer, runs);
      const params = args();
      const { structuredContent: first, isError } = await call(tool, '3.2', params);
      assert.ok(!isError, JSON.stringify(first));
      assert.ok(held(first).length > 0 && held(first).every(DIGESTS.terms));
      assert.match(JSON.stringify(first), /"x_vendor":"prime time"/);
      const { replayed, ...again } = (await call(tool, '3.2', params)).structuredContent;
      assert.equal(replayed, true);
      assert.deepEqual(again, first);
      assert.equal(runs.count, 1);
    });
  }

  test("get_media_buys lists every buy when one has a seller's own field in its terms", async t => {
    const { call } = await seller(t, { mediaBuy: { getMediaBuys: async () => buys(plainTerms, ownField) } });
    const { structuredContent, isError } = await call('get_media_buys', '3.2');
    assert.ok(!isError, JSON.stringify(structuredContent));
    assert.equal(structuredContent.media_buys.length, 2);
    assert.ok(structuredContent.media_buys.every(buy => DIGESTS.terms(buy.accepted_proposal)));
  });

  test('the strict check still rejects any other error in such an answer', async t => {
    const { purchase_bindings: _bindings, ...incomplete } = commitment(daypart);
    const unnamed = commitment(daypart);
    delete unnamed.accepted_proposal.name;
    for (const answer of [
      incomplete,
      unnamed,
      commitment({ ...daypart, start_time: 'soon' }),
      commitment({ ...ownField, start_time: 'soon' }),
    ]) {
      const { call } = await seller32(t, 'accept_proposal', answer);
      const { structuredContent, isError } = await call('accept_proposal', '3.2', args());
      assert.equal(isError, true);
      assert.equal(structuredContent.adcp_error.code, 'VALIDATION_ERROR');
    }
    const hold = finalized(daypart);
    delete hold.results[0].proposal.parent_proposal_id;
    const { call } = await seller32(t, 'refine_proposals', hold);
    assert.equal((await call('refine_proposals', '3.2', args())).structuredContent.adcp_error.code, 'VALIDATION_ERROR');
  });

  test('a list of drafts arrives without the unreadable one, as a success', async t => {
    const runs = {};
    const answer = {
      outcome: 'proposed',
      proposals: [draft('a', exclusion), draft('b', daypart)],
      products: [product],
    };
    const { call } = await seller32(t, 'request_proposals', answer, runs);
    const params = args();
    const { structuredContent, isError } = await call('request_proposals', '3.2', params);
    assert.ok(!isError);
    assert.equal(structuredContent.status, 'completed');
    assert.equal(structuredContent.adcp_error, undefined);
    assertReadable('request_proposals', structuredContent, '3.2');
    assert.deepEqual(structuredContent.proposals, [draft('a', exclusion)]);
    assert.deepEqual(structuredContent.errors[0].details, {
      proposal_id: 'b',
      readable_in: '3.3',
      supported_versions: ['3.3'],
    });
    const { replayed, ...again } = (await call('request_proposals', '3.2', params)).structuredContent;
    assert.equal(replayed, true);
    assert.deepEqual(again, structuredContent);
    assert.equal(runs.count, 1);
  });

  test('a buyer on this SDK gets the same answers over A2A', async t => {
    const express = require('express');
    const buyerOf = async (tool, answer) => {
      const app = express();
      const listener = http.createServer(app);
      await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
      t.after(() => listener.close());
      const url = `http://127.0.0.1:${listener.address().port}/a2a`;
      createA2AAdapter({
        server: createAdcpServer({
          name: 'seller',
          version: '1.0.0',
          idempotency: createIdempotencyStore({ backend: memoryBackend(), ttlSeconds: 86400 }),
          resolveIdempotencyPrincipal: () => 'buyer',
          capabilities: { supported_versions: ['3.2', '3.3'] },
          validation: { requests: 'off', responses: 'strict' },
          logger: { debug() {}, info() {}, warn() {}, error() {} },
          ...handlers(tool, once({}, answer)),
        }),
        authenticate: async () => ({ token: 'token', clientId: 'buyer', scopes: [] }),
        agentCard: {
          name: 'seller',
          description: 'seller',
          url,
          version: '1.0.0',
          provider: { organization: 'seller', url: 'https://seller.example' },
          securitySchemes: {},
        },
      }).mount(app);
      const client = new AgentClient(
        { id: tool, name: tool, agent_uri: url, protocol: 'a2a' },
        {
          adcpVersion: '3.2',
          transport: { allowPrivateIp: true },
          validateFeatures: false,
          validation: { requests: 'off' },
        }
      );
      return client.executeTask(tool, args());
    };
    const { answer, holds, ids } = COMMITMENTS.accept_proposal;
    const accepted = await buyerOf('accept_proposal', answer);
    assert.equal(accepted.success, true, accepted.error);
    assert.ok(holds(accepted.data));
    for (const [name, value] of Object.entries(ids)) assert.deepEqual(accepted.data[name], value);

    const drafts = (...proposals) => ({ outcome: 'proposed', proposals, products: [product] });
    const some = await buyerOf('request_proposals', drafts(draft('a', exclusion), draft('b', daypart)));
    assert.equal(some.success, true, some.error);
    assert.deepEqual(
      some.data.proposals.map(proposal => proposal.proposal_id),
      ['a']
    );
    assert.deepEqual(some.data.errors[0].details, {
      proposal_id: 'b',
      readable_in: '3.3',
      supported_versions: ['3.3'],
    });

    const none = await buyerOf('request_proposals', drafts(draft('b', daypart)));
    assert.equal(none.success, false);
    assert.match(JSON.stringify(none), /Retry at AdCP 3\.3 with a new idempotency_key/);
  });

  for (const [tool, answer, proposal_ids] of [
    ['request_proposals', { outcome: 'proposed', proposals: [draft('a', daypart)], products: [product] }, ['a']],
    [
      'refine_proposals',
      {
        results: [{ source_proposal_id: 'source', outcome: 'revised', proposals: [successor('source', 'b', daypart)] }],
        products: [product],
      },
      ['b'],
    ],
  ]) {
    test(`${tool} without a readable draft fails, and a retry never makes a second set`, async t => {
      const runs = {};
      const { call } = await seller32(t, tool, answer, runs);
      const params = { ...args(), context: { correlation_id: 'first' } };
      const { structuredContent: first, isError } = await call(tool, '3.2', params);
      assert.equal(isError, true);
      assert.equal(first.status, 'failed');
      assert.equal(first.adcp_error.code, 'VERSION_UNSUPPORTED');
      assert.deepEqual(first.adcp_error.details.proposal_ids, proposal_ids);
      assert.equal(first.adcp_error.details.readable_in, '3.3');
      assert.deepEqual(first.adcp_error.details.supported_versions, ['3.3']);
      assert.equal(first.adcp_error.recovery, 'correctable');
      assert.match(first.adcp_error.message, /Retry at AdCP 3\.3 with a new idempotency_key\.$/);

      for (let retry = 0; retry < 2; retry++) {
        const again = await call(tool, '3.2', { ...params, context: { correlation_id: 'again' } });
        assert.equal(again.isError, true);
        assert.deepEqual(again.structuredContent, { ...first, context: { correlation_id: 'again' } });
      }
      // The key belongs to the 3.2 request, so it cannot start another set at 3.3 either.
      const reused = await call(tool, '3.3', params);
      assert.equal(reused.structuredContent.adcp_error.code, 'IDEMPOTENCY_CONFLICT');
      assert.equal(runs.count, 1);

      const renewed = await call(tool, '3.3', { ...params, idempotency_key: newKey() });
      assert.ok(!renewed.isError, JSON.stringify(renewed.structuredContent));
      assert.match(JSON.stringify(renewed.structuredContent), /"start_time":"06:30"/);
      assert.equal(runs.count, 2);
    });
  }

  test('a refusal keeps the errors the seller reported itself', async t => {
    const own = { code: 'PARTIAL_COVERAGE', message: 'Two of three regions.', recovery: 'terminal' };
    const answer = { outcome: 'proposed', proposals: [draft('a', daypart)], products: [product], errors: [own] };
    const { call } = await seller32(t, 'request_proposals', answer);
    const { structuredContent, isError } = await call('request_proposals', '3.2', args());
    assert.equal(isError, true);
    assert.equal(structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED');
    assert.equal(structuredContent.errors.length, 2);
    assert.equal(structuredContent.errors[0].message, structuredContent.adcp_error.message);
    assert.deepEqual(structuredContent.errors[1], own);
  });

  test('a refusal names only a release the seller serves for that call', async t => {
    const answer = { outcome: 'proposed', proposals: [draft('a', daypart)], products: [product] };
    const { call } = await seller(t, {
      ...handlers('request_proposals', once({}, answer)),
      capabilities: { supported_versions: ['3.1', '3.2'] },
    });
    const { structuredContent } = await call('request_proposals', '3.2', args());
    assert.equal(structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED');
    assert.equal(structuredContent.adcp_error.recovery, 'terminal');
    assert.deepEqual(structuredContent.adcp_error.details, { proposal_ids: ['a'] });
    assert.match(structuredContent.adcp_error.message, /so do not retry\.$/);
  });

  test('a refusal that cannot be saved still never lets a retry make a second set', async t => {
    const store = createIdempotencyStore({ backend: memoryBackend(), ttlSeconds: 86400 });
    const runs = {};
    const { call, logged } = await seller(t, {
      idempotency: {
        ...store,
        save: async () => {
          throw new Error('disk full');
        },
      },
      resolveIdempotencyPrincipal: () => 'buyer',
      ...handlers('request_proposals', once(runs, { proposals: [draft('a', daypart)], products: [product] })),
    });
    const params = args();
    const first = await call('request_proposals', '3.2', params);
    assert.equal(first.structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED');
    assert.ok(logged.some(entry => /will not be replayed.*disk full/.test(entry)));
    for (const release of ['3.2', '3.3']) {
      const again = await call('request_proposals', release, params);
      assert.equal(again.isError, true);
      assert.notEqual(again.structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED');
    }
    assert.equal(runs.count, 1);
  });

  test('a key a retry took over is held for good when the refusal cannot be saved', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const ttlSeconds = 3600;
    const store = createIdempotencyStore({ backend: memoryBackend({ sweepIntervalMs: 1 }), ttlSeconds });
    let runs = 0;
    const { call } = await seller(t, {
      idempotency: {
        ...store,
        save: async () => {
          throw new Error('disk full');
        },
      },
      resolveIdempotencyPrincipal: () => 'buyer',
      ...handlers('request_proposals', async () => {
        // The first attempt makes nothing, so a retry may run.
        if (++runs === 1) return adcpError('SERVICE_UNAVAILABLE', { message: 'Try again.' });
        return { outcome: 'proposed', proposals: [draft('a', daypart)], products: [product] };
      }),
    });
    const params = args();
    const codes = [];
    for (const later of [0, 60, 3 * ttlSeconds, 0]) {
      t.mock.timers.tick(later * 1000);
      // Long enough for the store to forget what it need not keep.
      await new Promise(done => setTimeout(done, 20));
      codes.push((await call('request_proposals', '3.2', params)).structuredContent.adcp_error.code);
    }
    assert.deepEqual(codes.slice(0, 2), ['SERVICE_UNAVAILABLE', 'VERSION_UNSUPPORTED']);
    assert.equal(runs, 2, codes.join());
  });
});
