/**
 * A seller sends the terms of a finalized proposal as it committed them, also
 * to a buyer whose release has no form for something in them. This SDK's buyer
 * accepts exactly that and nothing else (adcontextprotocol/adcp-client#4111).
 */

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  verifyRefineProposalsResponse,
  validateRefineProposalsResponseShape,
} = require('../../dist/lib/negotiation/verification.js');
const { buyerOf } = require('../helpers/buyer-client.js');
const { DIGESTS, commercialTerms, proposal } = require('../helpers/hashed-objects.js');

const daypart = commercialTerms({
  targeting: { daypart_targets: [{ days: ['monday'], start_time: '06:30', end_time: '09:30' }] },
});
const committed = (terms, members) =>
  proposal(terms, {
    proposal_id: 'committed',
    parent_proposal_id: 'draft',
    proposal_status: 'committed',
    ...members,
  });
const product = { product_id: 'product-1', name: 'Product' };
const finalized = successor => ({
  results: [{ source_proposal_id: 'draft', outcome: 'finalized', proposal: successor }],
  products: [product],
});

const { name: _name, ...unnamed } = committed(daypart);
const cancellation = { proposal_kind: 'media_buy_cancellation', media_buy_id: 'buy-1', base_media_buy_revision: 1 };
const { terms_digest: otherDigest } = committed(commercialTerms());

/** Finalized proposals that still fail, and what the error is about. */
const REJECTED = {
  'a digest of other terms': [{ ...committed(daypart), terms_digest: otherDigest }, /start_hour/],
  'another field of the proposal is missing': [unnamed, /'name'/],
  'another field of the terms is invalid': [committed({ ...daypart, start_time: 'soon' }), /start_hour/],
  'the terms of a cancellation without cancellation_terms': [committed(daypart, cancellation), /'cancellation_terms'/],
  'a hold that has expired': [committed(daypart, { expires_at: '2020-01-01T00:00:00Z' }), /future hold expiry/],
  'a parent that is not the draft': [committed(daypart, { parent_proposal_id: 'other' }), /parent_proposal_id/],
};

for (const protocol of ['mcp', 'a2a']) {
  describe(`a 3.2 buyer with default settings finalizes over ${protocol}`, () => {
    const refine = async (t, answer, { responses = 'strict', refinement = { action: 'finalize' } } = {}) => {
      const client = await buyerOf(
        t,
        protocol,
        {
          validation: { requests: 'off', responses },
          proposalNegotiation: {
            capabilities: { supported_dimensions: [] },
            resolveScope: () => ({ tenant_id: 'tenant', principal_id: 'buyer' }),
            refineProposals: async () => structuredClone(answer),
          },
        },
        { adcpVersion: '3.2' }
      );
      return client.executeTask('refine_proposals', { refinements: [{ proposal_id: 'draft', ...refinement }] });
    };

    test('terms 3.2 cannot express arrive as they were hashed, and the caller is told', async t => {
      const result = await refine(t, finalized(committed(daypart)));
      assert.equal(result.success, true, result.error);
      const { proposal: received } = result.data.results[0];
      assert.deepEqual(received.commercial_terms, daypart);
      assert.ok(DIGESTS.terms(received));
      const told = result.debug_logs.filter(entry => entry.type === 'version_newer_terms_received');
      assert.deepEqual(
        told.map(({ path, proposal_id, readableIn }) => ({ path, proposal_id, readableIn })),
        [{ path: 'results[0].proposal.commercial_terms', proposal_id: 'committed', readableIn: '3.3' }]
      );
      assert.match(told[0].message, /AdCP 3\.3 is needed to read it\.$/);
    });

    test("so do terms with a seller's own field where 3.2 allows none", async t => {
      const terms = commercialTerms({ brand: { domain: 'advertiser.example', house_style: 'plain' } });
      const result = await refine(t, finalized(committed(terms)));
      assert.equal(result.success, true, result.error);
      assert.deepEqual(result.data.results[0].proposal.commercial_terms, terms);
      assert.ok(result.debug_logs.some(entry => entry.type === 'version_newer_terms_received'));
    });

    test('terms 3.2 can express need no such notice', async t => {
      const result = await refine(t, finalized(committed(commercialTerms())));
      assert.equal(result.success, true, result.error);
      assert.ok(!(result.debug_logs ?? []).some(entry => entry.type === 'version_newer_terms_received'));
    });

    for (const [what, [successor, message]] of Object.entries(REJECTED)) {
      test(`${what} still throws`, async t => {
        await assert.rejects(refine(t, finalized(successor), { responses: 'off' }), error => {
          assert.equal(error.name, 'ProposalResponseVerificationError');
          assert.match(error.message, message);
          return true;
        });
      });
    }
  });
}

describe('verifyRefineProposalsResponse', () => {
  const verify = (answer, refinement, adcp_version = '3.2') =>
    verifyRefineProposalsResponse(
      { adcp_version, refinements: [{ proposal_id: 'draft', ...refinement }] },
      { status: 'completed', ...answer },
      { adcpVersion: adcp_version }
    );

  test('names the finalized terms a newer release is needed for', () => {
    assert.deepEqual(verify(finalized(committed(daypart)), { action: 'finalize' }), {
      ok: true,
      issues: [],
      newerTerms: [{ path: 'results[0].proposal.commercial_terms', proposal_id: 'committed', readableIn: '3.3' }],
    });
    assert.deepEqual(verify(finalized(committed(daypart)), { action: 'finalize' }, '3.3'), { ok: true, issues: [] });
  });

  test('a draft has to follow the selected release', () => {
    const draft = committed(daypart, { proposal_status: 'draft' });
    const answer = {
      results: [{ source_proposal_id: 'draft', outcome: 'revised', proposals: [draft] }],
      products: [product],
    };
    const { ok, issues } = verify(answer, { action: 'revise', ask: 'More reach' });
    assert.equal(ok, false);
    assert.match(issues[0].message, /start_hour/);
  });

  test('a check of the shape alone, without the digest, stays strict', () => {
    const answer = { status: 'completed', ...finalized(committed(daypart)) };
    assert.equal(validateRefineProposalsResponseShape(answer, { adcpVersion: '3.2' }).ok, false);
  });
});
