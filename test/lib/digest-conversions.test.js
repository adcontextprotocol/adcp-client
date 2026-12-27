/**
 * A digest computed over what a 3.x peer wrote still verifies after the SDK
 * has converted the payload to the 4.0 shapes. Whatever a digest or signature
 * covers is passed on as written, whether the digest is in the object, beside
 * it, above it, or in a token that travels with it.
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { z } = require('zod');

const {
  AgentClient,
  SingleAgentClient,
  buildReportingAdjustmentReceipt,
  computeGovernedPayloadHash,
} = require('../../dist/lib/index.js');
const { proposalTermsDigest, verifyProposalTermsDigest } = require('../../dist/lib/negotiation/verification.js');
const { canonicalJsonSha256 } = require('../../dist/lib/utils/jcs.js');
const { memoryBackend } = require('../../dist/lib/server/idempotency/index.js');
const { createAdcpServer } = require('../../dist/lib/server/create-adcp-server.js');

/** What Python's `isoformat()` writes, and what any other 3.3 peer may. */
const ISO = '2027-01-01T00:00:00+00:00';
const EAST = '2027-01-01T02:00:00+02:00';
const TEXT = { asset_type: 'text', content: 'Hello' };

const without = (value, ...keys) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
const sha256 = value => `sha256:${canonicalJsonSha256(value)}`;
/** An object with a digest of itself, `omitted` members aside. */
const digested = (value, key = 'content_digest', omitted = []) => ({
  ...value,
  [key]: sha256(without(value, ...omitted)),
});

/** Call `tool` on an unpinned client, with a 3.3 seller that answers `response`. */
async function readFromSeller(t, tool, response) {
  const seller = new McpServer({ name: 'seller', version: '1.0.0' });
  const open = { inputSchema: z.object({}).passthrough() };
  const answer = structuredContent => async () => ({ content: [], structuredContent });
  seller.registerTool(
    'get_adcp_capabilities',
    open,
    answer({
      status: 'completed',
      adcp_version: '3.3',
      adcp: {
        major_versions: [3],
        supported_versions: ['3.3'],
        idempotency: { supported: true, replay_ttl_seconds: 86400 },
      },
      supported_protocols: ['media_buy'],
      media_buy: { buying_modes: ['brief'] },
    })
  );
  seller.registerTool(tool, open, answer({ status: 'completed', adcp_version: '3.3', ...response }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'buyer', version: '1.0.0' });
  await seller.connect(b);
  await mcp.connect(a);
  t.after(async () => {
    await mcp.close();
    await seller.close();
  });
  const client = AgentClient.fromMCPClient(mcp, {
    validation: { requests: 'off', responses: 'off' },
    validateFeatures: false,
  });
  const result = await client.executeTask(tool, {});
  assert.equal(result.success, true, result.error);
  return result.data;
}

const REVISION = { reporting_revision_id: 'rev1', finality: 'official', control_totals: [] };
const ADJUSTMENT = digested(
  {
    reporting_adjustment_id: 'adj1',
    adjusts_reporting_revision_id: 'rev1',
    reason_code: 'seller_correction',
    accounting_period: { start: '2027-01-01', end: '2027-01-31', timezone: 'UTC' },
    control_total_deltas: [{ name: 'impressions', value: '-5', value_type: 'integer', unit: 'impressions' }],
    correction_observed_at: ISO,
    created_at: ISO,
  },
  'canonical_adjustment_sha256'
);
ADJUSTMENT.canonical_adjustment_sha256 = ADJUSTMENT.canonical_adjustment_sha256.replace('sha256:', '');

const ATTESTATION = {
  issuer: { type: 'origin', origin: 'https://issuer.example' },
  claim_type: 'https://claims.example/reviewed',
  subject: { type: 'resource', resource_type: 'https://claims.example/subject', id: 's1' },
  locator: { type: 'credential_uri', credential_uri: 'https://issuer.example/c1' },
  validity_hint: { not_before: ISO, expires_at: EAST },
};
const EVIDENCE = digested(
  {
    evidence_id: 'e1',
    snapshot_id: 's1',
    version: '1',
    audience: { dimension: 'age', range: { min: 25, max: 34 } },
    relationship: 'index',
    value: 1.8,
    last_updated: ISO,
    attestation_refs: [ATTESTATION],
  },
  'content_digest',
  ['attestation_refs']
);
const RIGHTS = digested({
  rights_id: 'r1',
  rights_agent: { url: 'https://rights.example', id: 'a' },
  uses: ['likeness'],
  valid_from: ISO,
  valid_until: EAST,
});
const EVALUATION = {
  reference_digest: sha256(ATTESTATION),
  outcome: 'verified',
  evaluated_at: ISO,
  evaluated_by: 'gov',
};
const FINDING = {
  category_id: 'c',
  severity: 'info',
  attestation_reference_digest: EVALUATION.reference_digest,
  at: ISO,
};
const ROWS = [
  { media_buy_id: 'mb1', window_start: ISO, impressions: 5, connection_type: 'publisher_identity' },
  { media_buy_id: 'mb1', window_start: EAST, impressions: 7 },
];
const MANIFEST = {
  creative_id: 'c1',
  format_kind: 'image',
  assets: { headline: TEXT },
  rights: [RIGHTS],
  provenance: { created_time: ISO },
};
const rowsDigest = ({ reporting_revision_id, row_count, control_totals }, reporting_rows) =>
  canonicalJsonSha256({ reporting_revision_id, row_count, control_totals, reporting_rows });
const BINDING = { reporting_revision_id: 'rev1', row_count: 2, control_totals: [] };
BINDING.content_sha256 = rowsDigest(BINDING, ROWS);
const TERMS = {
  brand: { domain: 'a.example' },
  start_time: ISO,
  end_time: EAST,
  purchases: [{ product_id: 'p', start_time: EAST, end_time: ISO }],
};

const product = audience_evidence => ({
  product_id: 'p1',
  name: 'P',
  description: 'd',
  delivery_type: 'guaranteed',
  publisher_properties: [{ publisher_domain: 'pub.example', selection_type: 'all' }],
  format_options: [{ format_option_id: 'f', format_kind: 'image', params: {} }],
  pricing_options: [{ pricing_option_id: 'c', pricing_model: 'cpm', currency: 'USD', fixed_price: 5 }],
  audience_evidence,
});

const selfVerifies = (value, key, ...omitted) =>
  assert.equal(value[key].replace('sha256:', ''), canonicalJsonSha256(without(value, key, ...omitted)));

describe('answers from a 3.3 seller, on a client that sets no adcpVersion', () => {
  test('a billing adjustment is accepted', async t => {
    const data = await readFromSeller(t, 'get_reporting_status', { view: 'ledger', adjustments: [ADJUSTMENT] });
    const receipt = buildReportingAdjustmentReceipt(data.adjustments[0], REVISION);
    assert.ok(!receipt.rejection_codes?.includes('CANONICAL_ADJUSTMENT_DIGEST_MISMATCH'), JSON.stringify(receipt));
    assert.equal(receipt.observed_adjustment_sha256, ADJUSTMENT.canonical_adjustment_sha256);
  });

  test('immutable reporting records keep the bytes later reads and receipts are compared with', async t => {
    const revision = {
      ...REVISION,
      revision_content_sha256: BINDING.content_sha256,
      observed_at: ISO,
      created_at: EAST,
    };
    const materialization = {
      reporting_materialization_id: 'm1',
      ready_at: ISO,
      verification: { verified_at: EAST, control_totals: [] },
    };
    const data = await readFromSeller(t, 'get_reporting_status', {
      view: 'ledger',
      revisions: [revision],
      materializations: [materialization],
    });
    assert.deepEqual(data.revisions, [revision]);
    assert.deepEqual(data.materializations, [materialization]);
  });

  test('delivery rows match their revision binding', async t => {
    const data = await readFromSeller(t, 'get_media_buy_delivery', {
      reporting_period: { start: ISO, end: EAST },
      media_buy_deliveries: [],
      reporting_revision_binding: BINDING,
      reporting_rows: ROWS,
    });
    assert.equal(rowsDigest(data.reporting_revision_binding, data.reporting_rows), BINDING.content_sha256);
    assert.equal(data.reporting_period.start, '2027-01-01T00:00:00Z', 'what no digest covers is converted');
  });

  test('proposal terms match terms_digest', async t => {
    const proposal = {
      proposal_id: 'pr1',
      commercial_terms: TERMS,
      terms_digest: proposalTermsDigest(TERMS),
      expires_at: ISO,
    };
    const data = await readFromSeller(t, 'list_proposals', { proposals: [{ proposal, disposition: 'available' }] });
    const read = data.proposals[0].proposal;
    assert.equal(verifyProposalTermsDigest(read), true);
    assert.equal(read.expires_at, '2027-01-01T00:00:00Z', 'what no digest covers is converted');
  });

  test('accepted terms match the digest held beside them on a media buy', async t => {
    const accepted = { proposal_id: 'pr1', commercial_terms: TERMS };
    const data = await readFromSeller(t, 'get_media_buys', {
      media_buys: [
        {
          media_buy_id: 'mb1',
          accepted_proposal: accepted,
          accepted_proposal_terms_digest: proposalTermsDigest(TERMS),
          start_time: ISO,
        },
      ],
    });
    const [buy] = data.media_buys;
    assert.equal(proposalTermsDigest(buy.accepted_proposal.commercial_terms), buy.accepted_proposal_terms_digest);
  });

  test('audience evidence and the attestations on it', async t => {
    const data = await readFromSeller(t, 'get_products', {
      cache_scope: 'public',
      products: [product([EVIDENCE])],
    });
    const [read] = data.products[0].audience_evidence;
    selfVerifies(read, 'content_digest', 'attestation_refs');
    assert.equal(sha256(read.attestation_refs[0]), EVALUATION.reference_digest);
  });

  test('rights on a creative manifest', async t => {
    const data = await readFromSeller(t, 'build_creative', { creative_manifest: MANIFEST });
    selfVerifies(data.creative_manifest.rights[0], 'content_digest');
    assert.deepEqual(data.creative_manifest.assets.headline, [TEXT], 'the manifest itself is converted');
  });

  test('a derived manifest matches selected_output_digest', async t => {
    const selection = { creative_id: 'c1', revision_id: 'v1', revision_content_digest: 'sha256:x' };
    const covered = value => without(value, 'representation_selection', 'creative_id');
    const manifest = {
      ...MANIFEST,
      representation_selection: { ...selection, selected_output_digest: sha256(covered(MANIFEST)) },
    };
    const data = await readFromSeller(t, 'build_creative', { creative_manifest: manifest });
    const read = data.creative_manifest;
    assert.equal(sha256(covered(read)), read.representation_selection.selected_output_digest);
  });

  test('a governance answer matches runtime_attestation_binding_digest', async t => {
    const binding = ({ runtime_attestation_evaluations: evaluations, findings }) => sha256({ evaluations, findings });
    const answer = { verdict: 'approved', runtime_attestation_evaluations: [EVALUATION], findings: [FINDING] };
    answer.runtime_attestation_binding_digest = binding(answer);
    const data = await readFromSeller(t, 'check_governance', { ...answer, expires_at: ISO });
    assert.equal(binding(data), data.runtime_attestation_binding_digest);
    assert.equal(data.expires_at, '2027-01-01T00:00:00Z', 'what no digest covers is converted');
  });

  test('a signed brand answer keeps its signed payload', async t => {
    const payload = {
      typ: 'adcp-response-payload+jws',
      task: 'verify_brand_claim',
      response: { verification_status: 'owned', details: { demographics: true }, verified_at: EAST },
    };
    const signed_response = { protected: 'eyJhbGciOiJFZERTQSJ9', payload, signature: 'c2ln' };
    const data = await readFromSeller(t, 'verify_brand_claim', { claim_type: 'property', signed_response });
    assert.equal(canonicalJsonSha256(data.signed_response.payload), canonicalJsonSha256(payload));
  });

  test('a contract in a package format snapshot matches both digests', async t => {
    const tracker_execution_contract = { complete: true, honored: [{ event: 'impression', since: ISO }] };
    const snapshot = {
      format_kind: 'image',
      product_id: 'p1',
      params: { assets: { headline: TEXT } },
      tracker_execution_contract,
      tracker_execution_contract_digest: sha256(tracker_execution_contract),
    };
    snapshot.product_snapshot_digest = sha256(snapshot);
    const data = await readFromSeller(t, 'get_media_buys', {
      media_buys: [{ media_buy_id: 'mb1', packages: [{ package_id: 'k', formats_to_provide: [snapshot] }] }],
    });
    const [read] = data.media_buys[0].packages[0].formats_to_provide;
    assert.equal(sha256(read.tracker_execution_contract), read.tracker_execution_contract_digest);
    selfVerifies(read, 'product_snapshot_digest');
  });

  test('an audience evidence record with a lone value changes in that value only', async t => {
    const lone = digested({ ...without(EVIDENCE, 'content_digest'), audience: { dimension: 'age', value: 25 } });
    const data = await readFromSeller(t, 'get_products', { cache_scope: 'public', products: [product([lone])] });
    const [read] = data.products[0].audience_evidence;
    assert.deepEqual(read, { ...lone, audience: { dimension: 'age', value: [25] } });
  });
});

describe('requests from a 3.3 buyer, on a server that names no release', () => {
  /** What the handler of `tool` reads when the buyer sends `sent`. */
  async function receive(domain, name, tool, sent) {
    let seen;
    const server = createAdcpServer({
      name: 'unpinned',
      version: '1.0.0',
      idempotency: 'disabled',
      validation: { requests: 'off', responses: 'off' },
      resolveAccount: async () => ({ id: 'a' }),
      [domain]: {
        [name]: async params => {
          seen = params;
          return {};
        },
      },
    });
    const params = { name: tool, arguments: { adcp_version: '3.3', account: { account_id: 'a' }, ...sent } };
    const answer = await server.dispatchTestRequest({ method: 'tools/call', params });
    assert.ok(seen, JSON.stringify(answer.structuredContent));
    return { seen, sent: params.arguments };
  }

  test('a governed request matches the payload hash in its governance_context', async () => {
    const { seen, sent } = await receive('mediaBuy', 'createMediaBuy', 'create_media_buy', {
      governance_context: 'eyJhbGciOiJFZERTQSJ9.e30.c2ln',
      brand: { domain: 'a.example' },
      start_time: ISO,
      end_time: EAST,
      packages: [{ product_id: 'p', pricing_option_id: 'c', budget: 5, start_time: EAST }],
    });
    assert.equal(computeGovernedPayloadHash(seen), computeGovernedPayloadHash(sent));
    const plain = await receive('mediaBuy', 'createMediaBuy', 'create_media_buy', { start_time: ISO });
    assert.equal(plain.seen.start_time, '2027-01-01T00:00:00Z', 'an ungoverned request is converted');
  });

  test('a governance check carries the downstream request, terms and statement as written', async () => {
    const payload = { start_time: ISO, packages: [{ end_time: EAST }], assets: { headline: TEXT } };
    const delivery_metrics = {
      statement_id: 's',
      sequence: 1,
      issued_at: ISO,
      reporting_period: { start: ISO, end: EAST },
    };
    const statement = metrics =>
      sha256({ seller_reference: 'x', delivery_metrics: without(metrics, 'statement_digest') });
    delivery_metrics.statement_digest = statement(delivery_metrics);
    const { seen } = await receive('governance', 'checkGovernance', 'check_governance', {
      caller: 'https://seller.example',
      tool: 'create_media_buy',
      payload,
      proposal: { commercial_terms: TERMS, terms_digest: proposalTermsDigest(TERMS) },
      runtime_attestations: [ATTESTATION],
      delivery_metrics,
    });
    assert.equal(computeGovernedPayloadHash(seen.payload), computeGovernedPayloadHash(payload));
    assert.equal(verifyProposalTermsDigest(seen.proposal), true);
    assert.equal(statement(seen.delivery_metrics), seen.delivery_metrics.statement_digest);
    assert.equal(sha256(seen.runtime_attestations[0]), EVALUATION.reference_digest);
  });

  test('a plan matches the plan_hash computed over it', async () => {
    const plans = [{ plan_id: 'pl1', brand: { domain: 'a.example' }, flight: { start: ISO, end: EAST } }];
    const { seen } = await receive('governance', 'syncPlans', 'sync_plans', { plans });
    assert.equal(canonicalJsonSha256(seen.plans[0]), canonicalJsonSha256(plans[0]));
  });

  test('a policy profile matches its content_digest, and the policy the digest that pins it', async () => {
    const profile = digested({
      profile_id: 'p',
      version: '1',
      rules: [{ requirements: [{ demographics: true }] }],
      policy_refs: [],
    });
    const policies = [
      { policy_id: 'x', effective_date: ISO, acceptance_profile: profile, exemplars: { assets: { a: TEXT } } },
    ];
    const { seen } = await receive('governance', 'createContentStandards', 'create_content_standards', { policies });
    selfVerifies(seen.policies[0].acceptance_profile, 'content_digest');
    assert.equal(
      sha256(without(seen.policies[0], 'acceptance_profile')),
      sha256(without(policies[0], 'acceptance_profile'))
    );
  });

  test('a creative representation set matches its revision digest', async () => {
    const creative_representation_set = digested(
      {
        creative_id: 'c1',
        revision_id: 'v1',
        name: 'n',
        representations: [{ representation_id: 'a', assets: { headline: TEXT } }],
        provenance: { created_time: ISO },
      },
      'revision_content_digest',
      ['creative_id', 'revision_id', 'name']
    );
    const { seen } = await receive('creative', 'buildCreative', 'build_creative', { creative_representation_set });
    selfVerifies(seen.creative_representation_set, 'revision_content_digest', 'creative_id', 'revision_id', 'name');
  });
});

describe('a creative list with a creative selected from a representation set', () => {
  const selection = {
    creative_id: 'c1',
    revision_id: 'v1',
    revision_content_digest: `sha256:${'a'.repeat(64)}`,
    selected_representation_id: 'a',
    strategy: 'representation_order',
    selected_output_digest: `sha256:${'b'.repeat(64)}`,
    resolved_by: 'seller',
  };
  const list = (dates, slot) => ({
    query_summary: { total_matching: 2, returned: 2 },
    pagination: { has_more: false },
    creatives: [undefined, selection].map((representation_selection, index) => ({
      creative_id: `c${index}`,
      name: 'n',
      status: 'approved',
      format_kind: 'image',
      ...(representation_selection && { representation_selection }),
      ...dates,
      assets: { headline: slot },
    })),
  });

  test('is read in the 4.0 shapes, every creative of it', async t => {
    const data = await readFromSeller(t, 'list_creatives', list({ created_date: ISO, updated_date: EAST }, TEXT));
    for (const creative of data.creatives) {
      assert.equal(creative.created_at, '2027-01-01T00:00:00Z', creative.creative_id);
      assert.equal(creative.updated_at, '2027-01-01T00:00:00Z');
      assert.equal(Object.hasOwn(creative, 'created_date'), false);
      assert.deepEqual(creative.assets.headline, [TEXT]);
    }
    assert.deepEqual(data.creatives[1].representation_selection, selection);
  });

  test('reaches 3.x buyers in their names, every creative of it', async () => {
    const at = '2027-01-01T00:00:00Z';
    const server = createAdcpServer({
      name: 'unpinned',
      version: '1.0.0',
      idempotency: 'disabled',
      validation: { requests: 'off', responses: 'strict' },
      resolveAccount: async () => ({ id: 'a' }),
      creative: {
        listCreatives: async () => {
          const answer = list({ created_at: at, updated_at: at }, [TEXT]);
          for (const creative of answer.creatives) {
            delete creative.format_kind;
            creative.format_id = { agent_url: 'https://c.example', id: 'f' };
          }
          return answer;
        },
      },
    });
    for (const adcp_version of ['3.0', '3.1', '3.2', '3.3']) {
      const { structuredContent } = await server.dispatchTestRequest({
        method: 'tools/call',
        params: { name: 'list_creatives', arguments: { adcp_version, account: { account_id: 'a' } } },
      });
      assert.ok(structuredContent.creatives, `${adcp_version}: ${JSON.stringify(structuredContent).slice(0, 400)}`);
      for (const creative of structuredContent.creatives) {
        assert.equal(creative.created_date, at, `${adcp_version} ${creative.creative_id}`);
        assert.equal(Object.hasOwn(creative, 'created_at'), false);
      }
    }
  });
});

test('a webhook handled before the SDK read results in 4.0 shapes is still a duplicate when it is sent again', async () => {
  const backend = memoryBackend();
  const handled = [];
  const receiver = config =>
    new SingleAgentClient(
      { id: 'seller', name: 'seller', agent_uri: 'https://seller.example/mcp', protocol: 'mcp' },
      {
        allowUnauthenticatedWebhooks: true,
        validateFeatures: false,
        handlers: { webhookDedup: { backend }, onTaskStatusChange: result => void handled.push(result) },
        ...config,
      }
    );
  const event = {
    idempotency_key: 'webhook-event-0001-abcdef',
    operation_id: 'op',
    task_id: 'seller-task',
    task_type: 'update_media_buy',
    status: 'completed',
    timestamp: ISO,
    result: { media_buy_id: 'mb1', implementation_date: ISO },
  };
  // A client on the 3.3 shapes, as every client was, stored the event's fingerprint.
  await receiver({ adcpVersion: '3.3' }).handleWebhook(event, 'update_media_buy', 'op');
  await receiver({}).handleWebhook(event, 'update_media_buy', 'op');
  assert.equal(handled.length, 1);
});

test('an answer written to the types reaches a 3.x buyer with its digests intact', async () => {
  const terms = { ...TERMS, purchases: [{ product_id: 'p', connection: { connection_type: 'advertiser_identity' } }] };
  const server = createAdcpServer({
    name: 'unpinned',
    version: '1.0.0',
    idempotency: 'disabled',
    validation: { requests: 'off', responses: 'off' },
    resolveAccount: async () => ({ id: 'a' }),
    mediaBuy: {
      getProducts: async () => ({ products: [] }),
      getMediaBuys: async () => ({
        media_buys: [
          {
            media_buy_id: 'mb1',
            accepted_proposal: { commercial_terms: terms },
            accepted_proposal_terms_digest: proposalTermsDigest(terms),
            packages: [{ package_id: 'k', connection: { connection_type: 'advertiser_identity' } }],
          },
        ],
      }),
    },
  });
  for (const adcp_version of ['3.2', '3.3']) {
    const { structuredContent } = await server.dispatchTestRequest({
      method: 'tools/call',
      params: { name: 'get_media_buys', arguments: { adcp_version, account: { account_id: 'a' } } },
    });
    const [buy] = structuredContent.media_buys;
    assert.equal(proposalTermsDigest(buy.accepted_proposal.commercial_terms), buy.accepted_proposal_terms_digest);
    assert.equal(
      buy.packages[0].connection.connection_type,
      'publisher_identity',
      'what no digest covers is converted'
    );
  }
});
