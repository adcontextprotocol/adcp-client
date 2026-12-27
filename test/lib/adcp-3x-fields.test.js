/**
 * The 3.x field helpers (`Adcp3X` and `Adcp3XSchema`) against the schemas they
 * describe. Every place where the AdCP 3.3 schemas allow something the 4.0
 * schemas don't must be listed here, by the helper that covers it or with the
 * reason it needs none, so a new difference fails until someone decides. Each
 * helper schema must then accept and refuse what the 3.3 JSON Schema does.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const fc = require('fast-check');

const schemas = require('../../dist/lib/schemas/index.js');
const browser = require('../../dist/lib/schemas/browser.js');
const { schemaToArbitrary } = require('../../dist/lib/conformance/schemaArbitrary.js');
const { RELEASE_RENAMES_4_0 } = require('../../dist/lib/adapters/version/release-renames-4-0.js');
const { ADCP_VERSION, DEFAULT_ADCP_VERSION } = require('../../dist/lib/version.js');
const { narrowedSince } = require('../helpers/schema-differences.js');

const CACHE = path.join(__dirname, '../../schemas/cache', DEFAULT_ADCP_VERSION);
const FORMAT_ID = { agent_url: 'https://creative.example', id: 'display_300x250' };
const IMAGE = { asset_type: 'image', url: 'https://cdn.example/a.png', width: 300, height: 250 };
const DATE_TIMES = { valid: ['2027-01-01T00:00:00Z', '2027-01-01T01:00:00+01:00'], invalid: ['soon', 5] };
const LISTED = { kind: 'listed_purchase', product_ids: ['p1'], cache_scope: 'account', feed_version: 'v1' };
const LEGACY = {
  kind: 'legacy_create',
  continuation_token: 'token-of-16-chars',
  continuation_expires_at: '2027-01-01T00:00:00Z',
  source_adcp_version: '3.1',
  product_ids: ['p1'],
  losses: ['feed_version_not_atomic', 'pricing_version_not_atomic'],
  requires_explicit_acceptance: true,
};
const TOTALS = { impressions: 1000, spend: 5, media_buy_count: 1 };

/**
 * Helper name: what it covers.
 *
 * - `fields`: for an object helper, sample values of each 3.x field. `with` has
 *   what the schema needs beside it.
 * - `valid` and `invalid`: for a value helper, samples of the value.
 * - `sites`: the differences it covers that are a field or value. The samples
 *   are run through the 3.3 schema at each.
 * - `also`: differences that follow from those: the new name is required, a
 *   condition named the old field, a whole document went.
 */
const HELPERS = {
  Adcp3FormatIds: {
    fields: { format_ids: { valid: [[FORMAT_ID]], invalid: [[{ id: 'x' }], ['x'], FORMAT_ID] } },
    sites: [
      'brand/acquire-rights-request.json#/properties/campaign/properties/format_ids',
      /^core\/(?:creative-filters|package|placement|product|product-filters)\.json#\/properties\/format_ids$/,
      /^(?:creative|media-buy)\/list-creative-formats-request\.json#\/properties\/format_ids$/,
      'media-buy/get-media-buys-response.json#/properties/media_buys/items/properties/packages/items/properties/format_ids',
      'media-buy/package-request.json#/properties/format_ids',
      'trusted-match/available-package.json#/properties/format_ids',
    ],
    also: ['core/product.json#/anyOf'],
  },
  Adcp3RestrictedFormatIds: {
    fields: { format_ids: { valid: [['a', 'b']], invalid: [[], [''], ['a', 'a'], [FORMAT_ID]] } },
    sites: ['media-buy/acceptance-policy-requirement.json#/oneOf/13/properties/format_ids'],
  },
  Adcp3FormatFields: {
    fields: {
      canonical_parameters: {
        valid: [{ format_kind: 'image', params: { width: 300, height: 250 } }],
        invalid: [{ params: {} }, { format_kind: 'nothing', params: {} }, 'image'],
      },
      input_format_ids: { valid: [[], [FORMAT_ID]], invalid: [[{ id: 'x' }]] },
      output_format_ids: { valid: [[], [FORMAT_ID]], invalid: [[{ id: 'x' }]] },
      pricing_options: {
        valid: [[{ pricing_option_id: 'o', model: 'cpm', cpm: 1, currency: 'USD' }]],
        invalid: [[], [{ pricing_option_id: 'o' }]],
      },
    },
    sites: [
      /^core\/format\.json#\/properties\/(?:canonical_parameters|input_format_ids|output_format_ids|pricing_options)$/,
    ],
    also: ['core/format.json#/allOf'],
  },
  Adcp3IncludePricing: {
    fields: { include_pricing: { valid: [true, false], invalid: ['yes'] } },
    sites: ['creative/list-creative-formats-request.json#/properties/include_pricing'],
    also: ['creative/list-creative-formats-request.json#/allOf'],
  },
  Adcp3CreativeDates: {
    fields: { created_date: DATE_TIMES, updated_date: DATE_TIMES },
    with: { created_date: '2027-01-01T00:00:00Z', updated_date: '2027-01-01T00:00:00Z' },
    required: ['created_date', 'updated_date'],
    sites: [/^creative\/list-creatives-response\.json#.*\/items\/properties\/(?:created|updated)_date$/],
    also: [/^creative\/list-creatives-response\.json#.*\/items\/required\/(?:created|updated)_at$/],
  },
  Adcp3AssignedDate: {
    fields: { assigned_date: DATE_TIMES },
    required: ['assigned_date'],
    sites: [/^creative\/list-creatives-response\.json#.*\/properties\/assigned_date$/],
    also: [/^creative\/list-creatives-response\.json#.*\/required\/assigned_at$/],
  },
  Adcp3ImplementationDate: {
    fields: { implementation_date: { valid: [null, ...DATE_TIMES.valid], invalid: DATE_TIMES.invalid } },
    sites: [/\/properties\/implementation_date$/],
  },
  Adcp3PostingDate: {
    fields: { occurred_at: { valid: ['2027-01-01'], invalid: ['2027-01-01T00:00:00Z', 'soon', 5] } },
    required: ['occurred_at'],
    sites: [/\/postings\/items\/properties\/occurred_at$/],
    also: [/\/postings\/items\/required\/occurred_date$/],
  },
  Adcp3PaginationTotal: {
    fields: { total: { valid: [0, 7], invalid: [-1, 1.5, '7'] } },
    sites: ['creative/get-creative-delivery-response.json#/properties/pagination/properties/total'],
  },
  Adcp3PlanId: {
    fields: { plan_id: { valid: ['plan-1'], invalid: [5] } },
    sites: ['media-buy/create-media-buy-request.json#/properties/plan_id'],
  },
  Adcp3TermsRef: {
    fields: { terms_ref: { valid: ['net-30'], invalid: [5] } },
    sites: [/^core\/(?:canonical-media-buy-action-fields|media-buy-available-action)\.json#\/properties\/terms_ref$/],
    also: [
      'core/media-buy-legacy-terms-ref.json#',
      /^core\/(?:canonical-media-buy-action|media-buy-available-action)\.json#\/(?:oneOf|allOf)\/.*terms_ref$/,
    ],
  },
  Adcp3ServiceAccountCredentials: {
    fields: { credentials: { valid: [{}, { key: 'value' }], invalid: ['key', ['key']] } },
    sites: ['content-standards/artifact.json#/$defs/asset_access/oneOf/1/properties/credentials'],
  },
  Adcp3Tmpx: {
    fields: { tmpx: { valid: ['token'], invalid: ['x'.repeat(4097), 5] } },
    sites: ['trusted-match/identity-match-response.json#/properties/tmpx'],
  },
  Adcp3WebhookSignature: {
    fields: { signature: { valid: ['sig'], invalid: [5] } },
    required: ['signature'],
    sites: ['property/property-list-changed-webhook.json#/properties/signature'],
  },
  Adcp3SupportedMajors: {
    fields: { supported_majors: { valid: [[], [3, 4]], invalid: [[0], ['3'], 3] } },
    sites: ['error-details/version-unsupported.json#/properties/supported_majors'],
  },
  Adcp3MajorVersions: {
    fields: { major_versions: { valid: [[3]], invalid: [[], [0], ['3'], 3] } },
    required: ['major_versions'],
    sites: ['protocol/get-adcp-capabilities-response.json#/properties/adcp/properties/major_versions'],
  },
  Adcp3MaxResults: {
    fields: { max_results: { valid: [1, 500], invalid: [0, 1.5, '5'] } },
    sites: ['signals/get-signals-request.json#/properties/max_results'],
  },
  Adcp3ValidActions: {
    fields: { valid_actions: { valid: [[], ['pause', 'cancel']], invalid: [['fly'], 'pause'] } },
    sites: [/\/properties\/valid_actions$/],
  },
  Adcp3SyncedPlan: {
    fields: { version: { valid: [3], invalid: [1.5, '3'] } },
    required: ['version'],
    // 4.0 keeps the field and moves what is required, so no field differs.
    schemaAt: { version: 'governance/sync-plans-response.json#/properties/plans/items/properties/version' },
    sites: [],
    also: ['governance/sync-plans-response.json#/properties/plans/items/allOf'],
  },
  Adcp3AggregatedTotals: {
    valid: [
      TOTALS,
      { ...TOTALS, completion_rate: null, reach: 10, reach_unit: 'individuals', frequency: 2 },
      { ...TOTALS, reach: 10, reach_aggregation: 'sum_of_constituent_reach' },
    ],
    invalid: [
      {},
      { ...TOTALS, spend: undefined },
      { ...TOTALS, spend: -1 },
      { ...TOTALS, new_to_brand_rate: 2 },
      { ...TOTALS, reach_unit: 'cats' },
      { ...TOTALS, frequency: 2, reach_aggregation: 'sum_of_constituent_reach' },
    ],
    sites: ['media-buy/get-media-buy-delivery-response.json#/properties/aggregated_totals'],
  },
  Adcp3DeliveryTotals: {
    fields: { currency: { valid: ['USD'], invalid: ['usd', 'DOLLAR', 5] } },
    sites: [/^media-buy\/(?:get-media-buy-delivery-response|media-buy-delivery-webhook-result)\.json#.*\/currency$/],
    also: ['media-buy/get-media-buy-delivery-response.json#/allOf'],
  },
  Adcp3CreativeAssets: {
    slot: true,
    valid: [IMAGE, [IMAGE], [IMAGE, IMAGE]],
    invalid: [[], { ...IMAGE, url: undefined }, 'a.png'],
    sites: [
      'core/creative-assets.json#/patternProperties/^',
      'core/creative-manifest.json#/properties/assets/patternProperties/^',
      'creative/list-creatives-response.json#/properties/creatives/items/properties/assets/patternProperties/^',
    ],
    also: [/^core\/creative-(?:manifest|representation)\.json#\/allOf\/\d+\/then\/properties\/assets\//],
  },
  Adcp3LocalizedAssets: {
    slot: true,
    valid: [IMAGE, [IMAGE]],
    invalid: [[], { ...IMAGE, url: undefined }, 'a.png'],
    sites: [/^core\/creative-localization(?:-readback)?\.json#.*\/patternProperties\/\^\[a-z0-9_\]\+\$$/],
  },
  Adcp3OverlayDemographics: {
    valid: [true, { age: true }, { age: true, gender: true }],
    invalid: [false, {}, { age: false }, 'age'],
    sites: [/^core\/targeting-overlay-(?:requirements|support)\.json#\/properties\/demographics$/],
  },
  Adcp3StatusFilter: {
    valid: ['active', ['active'], ['active', 'paused']],
    invalid: ['flying', [], ['flying'], 5],
    sites: [/^media-buy\/get-media-(?:buys|buy-delivery)-request\.json#\/properties\/status_filter$/],
  },
  Adcp3AudienceValue: {
    valid: ['us', 5, true, ['us', 'ca'], [18, 25]],
    invalid: [[], ['us', 'us'], null, {}],
    sites: ['core/audience-characteristic.json#/properties/value'],
    also: ['core/audience-characteristic.json#/allOf/0/then/properties/value'],
  },
  Adcp3BrandColors: {
    role: true,
    valid: ['#FFcc00', ['#FFcc00', '#000000']],
    invalid: ['red', [], ['red'], 5],
    sites: [/^brand\/get-brand-identity-response\.json#.*\/colors\/properties\/\w+$/],
  },
  Adcp3BinaryVerdict: {
    valid: ['pass', 'passed', 'fail'],
    invalid: ['failed', true],
    schemaAt: 'enums/binary-verdict.json#',
    sites: [],
    // `local_verdict` has one more value, `unevaluated`, which 4.0 keeps.
    also: ['enums/binary-verdict.json#/enum/pass', /\/properties\/local_verdict\/enum\/pass$/],
  },
  Adcp3ConnectionType: {
    valid: ['advertiser_account', 'publisher_identity', 'post_authorization'],
    invalid: ['advertiser_identity', 'page'],
    schemaAt: 'core/downstream-connection-requirement.json#/properties/connection_type',
    sites: [],
    also: ['core/downstream-connection-requirement.json#/properties/connection_type/enum/publisher_identity'],
  },
  Adcp3OnboarderMatchKey: {
    valid: ['name', 'full_name', 'email'],
    invalid: ['surname'],
    schemaAt: 'core/signal-definition.json#/properties/onboarder/properties/match_keys/items',
    sites: [],
    also: [/^core\/signal-definition(?:-enrichment)?\.json#.*\/match_keys\/items\/enum\/name$/],
  },
  Adcp3ProposalOutcome: {
    valid: ['proposed', 'products_available', 'rejected'],
    invalid: ['accepted'],
    schemaAt: 'media-buy/request-proposals-response.json#/properties/outcome',
    sites: [],
    also: ['media-buy/request-proposals-response.json#/properties/outcome/enum/products_available'],
  },
  Adcp3PurchaseContinuation: {
    valid: [LISTED, LEGACY, { ...LISTED, pricing_version: 'p1' }],
    invalid: [
      {},
      { ...LISTED, product_ids: [] },
      { ...LISTED, cache_scope: 'public' },
      { ...LEGACY, continuation_token: 'short' },
      { ...LEGACY, losses: ['feed_version_not_atomic'] },
      { ...LEGACY, source_adcp_version: '2.5' },
      { ...LEGACY, requires_explicit_acceptance: false },
    ],
    sites: ['media-buy/request-proposals-response.json#/properties/purchase_continuation'],
    also: ['media-buy/request-proposals-response.json#/anyOf', 'media-buy/legacy-purchase-continuation-input.json#'],
  },
  Adcp3CreativeSortField: {
    valid: ['created_date', 'updated_date', 'name'],
    invalid: ['created_at', 'updated_at'],
    schemaAt: 'enums/creative-sort-field.json#',
    sites: [],
    also: [/^enums\/creative-sort-field\.json#\/enum\//],
  },
  Adcp3CreativeField: {
    valid: ['created_date', 'updated_date', 'assets'],
    invalid: ['created_at', 'updated_at'],
    schemaAt: 'creative/list-creatives-request.json#/properties/fields/items',
    sites: [],
    also: [/^creative\/list-creatives-request\.json#\/properties\/fields\/items\/enum\//],
  },
  Adcp3RateLimitScope: {
    valid: ['global', 'all', 'account', 'tool'],
    invalid: ['everyone'],
    schemaAt: 'error-details/rate-limited.json#/properties/scope',
    sites: [],
    also: ['error-details/rate-limited.json#/properties/scope/enum/global'],
  },
  Adcp3EnvelopeField: {
    valid: ['budget', ['budget', 'start_time']],
    invalid: ['', [], [''], ['budget', 'budget'], 5],
    sites: ['error-details/requote-required.json#/properties/envelope_field'],
  },
};

/** Differences no helper is needed for, and why. */
const NO_HELPER = {
  'the generated type and Zod schema leave it optional, because they also describe 3.x answers': [
    'core/product.json#/required/format_options',
    'protocol/get-adcp-capabilities-response.json#/properties/adcp/required/supported_versions',
  ],
  '4.0 only allows more: a further postal system, and product cards on a compact product': [
    'core/postal-country-system.json#/anyOf',
    'core/canonical-product.json#/not',
  ],
  'a 3.3 calibration exemplar has no `agent_url`, which 4.0 forbids there to tell two forms apart': [
    /^core\/evaluator-spec\.json#\/oneOf\/\d\/not$/,
  ],
};

const matches = (pattern, site) => (typeof pattern === 'string' ? pattern === site : pattern.test(site));
const differences = narrowedSince(DEFAULT_ADCP_VERSION, ADCP_VERSION);
const claims = [
  ...Object.entries(HELPERS).flatMap(([name, { sites, also = [] }]) => [...sites, ...also].map(p => [name, p])),
  ...Object.entries(NO_HELPER).flatMap(([reason, sites]) => sites.map(p => [reason, p])),
];

describe(`what AdCP ${DEFAULT_ADCP_VERSION} allows and ${ADCP_VERSION} does not`, () => {
  test('has a helper, or a reason it needs none', () => {
    assert.ok(differences.length > 50, `${differences.length} differences`);
    const missing = differences.filter(site => !claims.some(([, pattern]) => matches(pattern, site)));
    assert.deepEqual(
      missing,
      [],
      'add a helper to src/lib/types/adcp-3x-fields.ts and adcp-3x-schemas.ts, or a reason'
    );
  });

  test('is listed once, and nothing else is listed', () => {
    const twice = differences.filter(site => claims.filter(([, pattern]) => matches(pattern, site)).length > 1);
    const gone = claims.filter(([, pattern]) => !differences.some(site => matches(pattern, site)));
    assert.deepEqual({ twice, gone: gone.map(([name, pattern]) => `${name}: ${pattern}`) }, { twice: [], gone: [] });
  });

  test('includes everything the SDK renames between the two', () => {
    const fields = new Set(Object.values(HELPERS).flatMap(({ fields: names = {} }) => Object.keys(names)));
    const values = new Set(Object.values(HELPERS).flatMap(({ valid = [] }) => valid));
    const { renames, values: renamedValues } = RELEASE_RENAMES_4_0;
    assert.ok(renames.length > 0 && renamedValues.length > 0);
    for (const { older } of renames) assert.ok(fields.has(older.split(/[.[\]]+/).at(-1)), older);
    for (const { older } of renamedValues) assert.ok(values.has(older), older);
  });
});

// ---------------------------------------------------------------- the schemas

const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: true });
addFormats(ajv);
for (const file of fs.readdirSync(CACHE, { recursive: true })) {
  if (!/^(?:mcp|bundled|extensions)\//.test(file) && /\.json$/.test(file)) {
    const document = JSON.parse(fs.readFileSync(path.join(CACHE, file), 'utf8'));
    if (document.$id && !ajv.getSchema(document.$id)) ajv.addSchema(document);
  }
}
/** The 3.3 JSON Schema at `document#/pointer`. */
function schemaAt(site) {
  const [file, pointer] = site.split('#');
  const { $id } = JSON.parse(fs.readFileSync(path.join(CACHE, file), 'utf8'));
  return ajv.compile({ $ref: `${$id}#${pointer.split('/').map(encodeURIComponent).join('/')}` });
}
function documentAt(site) {
  const [file, pointer] = site.split('#');
  let node = JSON.parse(fs.readFileSync(path.join(CACHE, file), 'utf8'));
  for (const part of pointer.split('/').filter(Boolean)) node = node[part];
  return node;
}

/** Undefined members are how the samples leave a field out. */
const plain = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

describe('each helper schema agrees with the 3.3 JSON Schema', () => {
  test('there is one for every helper, also in the browser entry', () => {
    const exported = Object.keys(schemas).filter(name => /^Adcp3.*Schema$/.test(name));
    assert.deepEqual(
      exported.sort(),
      Object.keys(HELPERS)
        .map(name => `${name}Schema`)
        .sort()
    );
    for (const name of exported) assert.equal(browser[name], schemas[name], name);
  });

  for (const [name, helper] of Object.entries(HELPERS)) {
    test(name, () => {
      const zod = schemas[`${name}Schema`];
      const sitesOf = field => {
        const pinned = typeof helper.schemaAt === 'string' ? helper.schemaAt : helper.schemaAt?.[field];
        if (pinned) return [pinned];
        const found = differences.filter(site => helper.sites.some(pattern => matches(pattern, site)));
        return field === undefined ? found : found.filter(site => site.endsWith(`/properties/${field}`));
      };
      /** The samples, and more the 3.3 schema itself describes. */
      const check = (sites, { valid, invalid }, parse) => {
        assert.ok(sites.length > 0 && valid.length > 0 && invalid.length > 0);
        for (const site of sites) {
          const accepts = schemaAt(site);
          for (const [samples, expected] of [
            [valid, true],
            [invalid, false],
          ]) {
            for (const sample of samples.map(plain)) {
              const text = `${JSON.stringify(sample)} at ${site}`;
              assert.equal(accepts(sample), expected, `3.3 JSON Schema: ${text}`);
              assert.equal(parse(sample), expected, `${name}Schema: ${text}`);
            }
          }
          let sampled = [];
          try {
            const root = documentAt(`${site.split('#')[0]}#`);
            sampled = fc.sample(schemaToArbitrary(documentAt(site), { rootSchema: root }), { numRuns: 50, seed: 7 });
          } catch {
            // The sampler doesn't follow every reference.
          }
          for (const sample of sampled.map(plain)) {
            if (sample === undefined || !accepts(sample)) continue;
            assert.equal(parse(sample), true, `${name}Schema: ${JSON.stringify(sample)} at ${site}`);
          }
        }
      };
      if (helper.fields) {
        for (const [field, samples] of Object.entries(helper.fields)) {
          check(sitesOf(field), samples, value => zod.safeParse({ ...helper.with, other: 1, [field]: value }).success);
          const { [field]: _, ...without } = helper.with ?? {};
          assert.equal(zod.safeParse(without).success, !helper.required?.includes(field), `without ${field}`);
        }
      } else if (helper.slot) {
        check(sitesOf(), helper, value => zod.safeParse({ hero_image: value }).success);
      } else if (helper.role) {
        check(sitesOf(), helper, value => zod.safeParse({ primary: value, text: value }).success);
      } else {
        check(sitesOf(), helper, value => zod.safeParse(value).success);
      }
    });
  }

  test('a required 3.3 field is required, and an optional one is not', () => {
    for (const [name, { fields = {}, required = [], schemaAt: pinned = {}, sites }] of Object.entries(HELPERS)) {
      for (const field of Object.keys(fields)) {
        const at =
          pinned[field] ?? differences.find(site => sites.some(p => matches(p, site)) && site.endsWith(`/${field}`));
        const owner = documentAt(at.slice(0, at.lastIndexOf('/properties/')));
        assert.equal(required.includes(field), owner.required?.includes(field) === true, `${name}.${field}`);
      }
    }
  });

  test('a list of values has every 3.3 value and no other', () => {
    let lists = 0;
    for (const [name, { schemaAt: site }] of Object.entries(HELPERS)) {
      if (typeof site !== 'string') continue;
      assert.deepEqual([...schemas[`${name}Schema`].options].sort(), [...documentAt(site).enum].sort(), name);
      lists++;
    }
    assert.ok(lists > 5);
  });

  test('aggregated_totals needs a currency', () => {
    const parse = value => schemas.Adcp3DeliveryTotalsSchema.safeParse(value).success;
    assert.equal(parse({ aggregated_totals: TOTALS }), false);
    assert.equal(parse({ aggregated_totals: TOTALS, currency: 'USD' }), true);
    assert.equal(parse({ aggregated_totals: { spend: 1 }, currency: 'USD' }), false);
  });
});
