/**
 * A response is graded by its own release's JSON Schema. The generated Zod
 * schemas are one release's (ADCP_VERSION), so what they say about a response
 * from another release never fails it: sellers' public badges depend on this.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const { ADCP_VERSION, DEFAULT_ADCP_VERSION, ResponseValidator } = require('../../dist/lib/index.js');
const { validateResponseSchema } = require('../../dist/lib/testing/client.js');
const { runValidations } = require('../../dist/lib/testing/storyboard/validations.js');
const { schemaToArbitrary } = require('../../dist/lib/conformance/schemaArbitrary.js');
const { isAdcpSuccess, unwrapProtocolResponse } = require('../../dist/lib/utils/response-unwrapper.js');
const { TOOL_RESPONSE_SCHEMAS } = require('../../dist/lib/utils/response-schemas.js');
const { validateResponse } = require('../../dist/lib/validation/schema-validator.js');

const REPO = path.join(__dirname, '../..');
const RELEASES = ['3.0', '3.1', '3.2', '3.3'];

function grade(taskName, data, release, strictResponseSchemaValidation = true) {
  const [result] = runValidations([{ check: 'response_schema', description: 'response conforms' }], {
    taskName,
    ...(release && { adcpVersion: release, responseAdcpVersion: release }),
    strictResponseSchemaValidation,
    taskResult: { success: true, data },
    agentUrl: 'https://agent.example/mcp',
    contributions: new Set(),
  });
  return result;
}

const product = overrides => ({
  product_id: 'p1',
  name: 'Homepage',
  description: 'Homepage display',
  publisher_properties: [{ publisher_domain: 'pub.example', selection_type: 'all' }],
  format_ids: [{ agent_url: 'https://creative.example', id: 'display_300x250' }],
  delivery_type: 'non_guaranteed',
  pricing_options: [{ pricing_option_id: 'cpm', pricing_model: 'cpm', currency: 'USD', fixed_price: 5 }],
  reporting_capabilities: {
    available_reporting_frequencies: ['daily'],
    expected_delay_minutes: 60,
    timezone: 'UTC',
    supports_webhooks: false,
    available_metrics: ['impressions'],
    date_range_support: 'date_range',
  },
  ...overrides,
});

const vectors = JSON.parse(
  fs.readFileSync(
    path.join(REPO, `compliance/cache/${DEFAULT_ADCP_VERSION}/test-vectors/audience-evidence/vectors.json`),
    'utf8'
  )
);

/** Answers AdCP 3.x accepts and AdCP 4.0 does not, with the releases that accept them. */
const RETIRED = [
  ['calibrate_content', "verdict: 'pass'", RELEASES, { status: 'completed', verdict: 'pass' }],
  [
    'validate_content_delivery',
    "results[].verdict: 'pass'",
    RELEASES,
    {
      status: 'completed',
      summary: { total_records: 1, passed_records: 1, failed_records: 0 },
      results: [{ record_id: 'r1', verdict: 'pass' }],
    },
  ],
  [
    'get_media_buy_artifacts',
    "artifacts[].local_verdict: 'pass'",
    RELEASES,
    {
      status: 'completed',
      media_buy_id: 'mb1',
      artifacts: [
        {
          record_id: 'r1',
          artifact: { artifact_id: 'a1', property_rid: '01916f3a-9c4e-7000-8000-000000000010', assets: [] },
          local_verdict: 'pass',
        },
      ],
    },
  ],
  [
    'get_products',
    'a lone audience.value',
    ['3.2', '3.3'],
    {
      status: 'completed',
      cache_scope: 'public',
      products: [
        product({
          audience_evidence: [
            { ...vectors.evidence, audience: { dimension: 'https://data.example/interests', value: 'sports_fans' } },
          ],
        }),
      ],
    },
  ],
  [
    'get_signals',
    "onboarder.match_keys: ['name']",
    ['3.1', '3.2', '3.3'],
    {
      status: 'completed',
      cache_scope: 'public',
      signals: [
        {
          signal_agent_segment_id: 'seg1',
          signal_id: { source: 'catalog', data_provider_domain: 'data.example', id: 'seg1' },
          name: 'Auto intenders',
          description: 'In-market for a car',
          signal_type: 'marketplace',
          data_provider: 'Data Co',
          coverage_percentage: 10,
          deployments: [],
          pricing_options: [{ pricing_option_id: 'cpm', model: 'cpm', cpm: 1, currency: 'USD' }],
          onboarder: { match_keys: ['name'] },
        },
      ],
    },
  ],
  [
    'request_proposals',
    "outcome: 'products_available'",
    ['3.2', '3.3'],
    {
      status: 'completed',
      outcome: 'products_available',
      products: [
        {
          product_id: 'p1',
          name: 'Homepage',
          pricing_options: [{ pricing_option_id: 'cpm', pricing_model: 'cpm', currency: 'USD', fixed_price: 5 }],
        },
      ],
      purchase_continuation: {
        kind: 'listed_purchase',
        product_ids: ['p1'],
        cache_scope: 'account',
        feed_version: 'feed_1',
      },
    },
  ],
];

/** Every entry point that used to let the generated Zod schemas fail a response. */
const GATES = {
  'storyboard grader': (tool, data, release) => {
    const result = grade(tool, data, release);
    return [result.passed, result.error];
  },
  'storyboard grader, lenient': (tool, data, release) => {
    const result = grade(tool, data, release, false);
    return [result.passed, result.error];
  },
  'scenario check': (tool, data, release) => {
    const result = validateResponseSchema(tool, data, release);
    return [result.passed, result.error];
  },
  isAdcpSuccess: (tool, data, release) => [isAdcpSuccess(data, tool, release)],
  unwrapProtocolResponse: (tool, data, release) => {
    const unwrapped = unwrapProtocolResponse({ structuredContent: data, content: [] }, tool, 'mcp', {
      responseAdcpVersion: release,
    });
    assert.deepEqual(unwrapped, data, 'the seller names and values are returned as sent');
    return [true];
  },
  ResponseValidator: (tool, data, release) => {
    const result = new ResponseValidator().validate({ structuredContent: data, content: [] }, tool, {
      validateSchema: true,
      responseAdcpVersion: release,
    });
    return [result.valid, result.errors?.join('; ')];
  },
};

describe('a 3.x answer that AdCP 4.0 retired', () => {
  for (const [tool, label, releases, data] of RETIRED) {
    for (const release of releases) {
      test(`${tool} ${label} at ${release}`, () => {
        const own = validateResponse(tool, data, release);
        assert.equal(own.valid, true, `fixture must be valid ${release}: ${JSON.stringify(own.issues.slice(0, 3))}`);
        for (const [gate, check] of Object.entries(GATES)) {
          const [passed, error] = check(tool, data, release);
          assert.equal(passed, true, `${gate}: ${error}`);
        }
      });
    }
  }

  test('is graded as the default release when the run names none', () => {
    const [tool, , , data] = RETIRED[0];
    assert.equal(grade(tool, data).passed, true);
    assert.equal(validateResponseSchema(tool, data).passed, true);
  });

  test('still fails at the release that retired it', () => {
    const [tool, , , data] = RETIRED[0];
    assert.equal(grade(tool, data, ADCP_VERSION).passed, false);
    assert.equal(validateResponseSchema(tool, data, ADCP_VERSION).passed, false);
  });
});

describe('a 3.x answer its own release rejects', () => {
  for (const release of RELEASES) {
    for (const [label, data] of [
      ['a missing required field', { status: 'completed' }],
      // 3.3 added `passed` beside `pass`.
      ...(release === '3.3' ? [] : [['a value only later releases have', { status: 'completed', verdict: 'passed' }]]),
      ['the wrong type', { status: 'completed', verdict: 7 }],
    ]) {
      test(`${label} fails at ${release}`, () => {
        for (const strict of [true, false]) {
          const result = grade('calibrate_content', data, release, strict);
          assert.equal(result.passed, false, `strict ${strict}`);
        }
        assert.equal(validateResponseSchema('calibrate_content', data, release).passed, false);
      });
    }
  }

  test('a missing cache_scope still fails from 3.1, where it became required', () => {
    const data = { status: 'completed', products: [product()] };
    assert.deepEqual(
      RELEASES.map(release => grade('get_products', data, release).passed),
      [true, false, false, false]
    );
  });
});

test('a tool the graded release has no schema for is not failed by another release', () => {
  const result = grade('request_proposals', { status: 'completed', anything: true }, '3.0');
  assert.equal(result.passed, true);
  assert.match(result.warning, /AdCP 3\.0 publishes no response schema for request_proposals/);
});

/**
 * Sampled from each release's own schemas and published examples: whatever the
 * release accepts, no gate may fail.
 */
function publishedResponseSchemas(release) {
  const root = path.join(REPO, 'schemas/cache');
  const full = fs.readdirSync(root).find(name => name.startsWith(`${release}.`) && !name.includes('-'));
  const found = new Map();
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('-response.json')) {
        found.set(entry.name.replace(/-response\.json$/, '').replaceAll('-', '_'), file);
      }
    }
  };
  walk(path.join(root, full, 'bundled'));
  return found;
}

describe('no answer its own release accepts is failed', () => {
  for (const release of RELEASES) {
    test(`AdCP ${release}`, () => {
      const failures = [];
      const graded = new Set();
      for (const [tool, file] of publishedResponseSchemas(release)) {
        if (!TOOL_RESPONSE_SCHEMAS[tool]) continue;
        const { examples = [], ...schema } = JSON.parse(fs.readFileSync(file, 'utf8'));
        const arms = schema.oneOf ?? schema.anyOf ?? [];
        const sampled = [schema, ...arms.map(({ ...arm }) => ({ ...arm, $defs: schema.$defs }))].flatMap(candidate => {
          try {
            return fc.sample(schemaToArbitrary(candidate, { rootSchema: schema }), { numRuns: 4, seed: 42 });
          } catch {
            return [];
          }
        });
        for (const sample of [...examples, ...sampled]) {
          if (sample === null || typeof sample !== 'object' || Array.isArray(sample)) continue;
          const data = JSON.parse(JSON.stringify(sample));
          if (data.adcp_version !== undefined) data.adcp_version = release;
          if (!validateResponse(tool, data, release).valid) continue;
          graded.add(tool);
          for (const [gate, check] of Object.entries({
            'storyboard grader': GATES['storyboard grader'],
            'storyboard grader, lenient': GATES['storyboard grader, lenient'],
            'scenario check': GATES['scenario check'],
          })) {
            const [passed, error] = check(tool, data, release);
            if (!passed) failures.push(`${tool} (${gate}): ${String(error).slice(0, 200)}`);
          }
        }
      }
      assert.deepEqual(failures, []);
      assert.ok(graded.size > 25, `too few tools graded: ${graded.size}`);
    });
  }
});
