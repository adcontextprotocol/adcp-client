/**
 * refine_proposals version gates on AdCP 4.x pins.
 *
 * The adcp repo's 4.0.0-beta.0 cut (adcontextprotocol/adcp#9344) runs its
 * storyboards on a `4.0-beta.0` pin. SDK 17 refused every finalize step with
 * "refine_proposals requires a release-precision adcp_version on AdCP 3.2 or
 * 3.3" and required `adcp_major_version === 3`. These tests pin the SDK 18
 * rules:
 *
 * - AdCP 3 is closed at 3.3: 3.2 and 3.3 are accepted, 3.4 never is.
 * - A later major is accepted when its schema bundle defines refine_proposals,
 *   or when the SDK has no bundle for it (the seller's schema decides).
 * - `adcp_major_version` is the major of `adcp_version`; a mismatch is refused.
 * - The features 3.3 added are allowed on a later release only while its
 *   bundle still defines them.
 *
 * The 4.x roots are the SDK's 3.3.0 schema source relabelled
 * (test/helpers/synthetic-preview-root.js): loader fixtures, not published
 * bundles.
 */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { registerSyntheticPreviewRoot } = require('../helpers/synthetic-preview-root.js');
const { buildRefineProposalsRequest, validateRefineProposalsRequest } = require('../../dist/lib/index.js');
const {
  applicableRefinementServedVersion,
  compareProposalRefinementVersions,
  isProposalRefinementVersion,
  proposalRefinementSupports,
} = require('../../dist/lib/negotiation/version.js');
const { ADCP_FINAL_MINOR_BY_MAJOR, ADCP_MAJOR_VERSION, ADCP_VERSION } = require('../../dist/lib/version.js');
const { createAdcpServer } = require('../../dist/lib/server/legacy/v5/index.js');
const { InMemoryStateStore } = require('../../dist/lib/server/index.js');

const finalize = { proposal_id: 'source-1', action: 'finalize' };
const extendHold = { proposal_id: 'source-1', action: 'extend_hold' };

/** A 4.x root that no longer defines the extend_hold action anywhere. */
const dropExtendHold = (_root, editSchema) => {
  editSchema('media-buy/proposal-refinement.json', schema => {
    schema.properties.action.enum = schema.properties.action.enum.filter(action => action !== 'extend_hold');
    schema.oneOf = schema.oneOf.filter(variant => variant.properties?.action?.const !== 'extend_hold');
  });
  editSchema('media-buy/refine-proposals-request.json', schema => {
    const refinements = schema.properties.refinements;
    refinements.allOf = refinements.allOf.filter(rule => !JSON.stringify(rule).includes('extend_hold'));
  });
};

/** A 4.x root that no longer defines refine_proposals at all. */
const dropRefineProposals = root => {
  require('node:fs').rmSync(require('node:path').join(root, 'media-buy/refine-proposals-request.json'));
};

describe('generated version metadata', () => {
  test('ADCP_MAJOR_VERSION is the major of the ADCP_VERSION pin', () => {
    assert.equal(ADCP_MAJOR_VERSION, Number(ADCP_VERSION.split('.')[0]));
  });

  test('AdCP 3 is recorded as closed at 3.3', () => {
    assert.equal(ADCP_FINAL_MINOR_BY_MAJOR[3], 3);
    assert.equal(ADCP_FINAL_MINOR_BY_MAJOR[4], undefined);
    assert.ok(Object.isFrozen(ADCP_FINAL_MINOR_BY_MAJOR));
  });
});

describe('refine_proposals release gate without a 4.x bundle', () => {
  test('accepts 3.2, 3.3 and later-major releases the SDK has no bundle for', () => {
    for (const version of ['3.2', '3.2-beta.1', '3.3', '3.3-rc.2', '4.0', '4.0-beta.0', '4.1-rc.3', '5.0']) {
      assert.equal(isProposalRefinementVersion(version), true, version);
    }
  });

  test('rejects releases before 3.2, past the final 3.x minor, malformed or patch-precision', () => {
    for (const version of [
      '3.1',
      '3.0',
      '2.6',
      '3.4',
      '3.10',
      '3.4-beta.0',
      '4.00',
      '04.0',
      '4.0.0',
      '4.0-beta.01',
      '4.0-',
      `4.0-beta.${'9'.repeat(300)}`,
      4,
      undefined,
    ]) {
      assert.equal(isProposalRefinementVersion(version), false, String(version));
    }
  });

  test('orders releases across majors', () => {
    assert.ok(compareProposalRefinementVersions('3.3', '4.0-beta.0') < 0);
    assert.ok(compareProposalRefinementVersions('4.0-beta.0', '4.0') < 0);
    assert.ok(compareProposalRefinementVersions('4.0', '3.2') > 0);
    assert.equal(compareProposalRefinementVersions('4.0-beta.0', '4.0-beta.0'), 0);
  });

  test('a 4.x request carries adcp_major_version 4 and finalize validates', () => {
    const request = buildRefineProposalsRequest({ adcp_version: '4.0-beta.0', refinements: [finalize] });
    assert.equal(request.adcp_version, '4.0-beta.0');
    assert.equal(request.adcp_major_version, 4);
    assert.doesNotThrow(() => validateRefineProposalsRequest(request));
  });

  test('a 3.x request still carries adcp_major_version 3', () => {
    for (const adcp_version of ['3.2', '3.3']) {
      const request = buildRefineProposalsRequest({ adcp_version, refinements: [finalize] });
      assert.equal(request.adcp_major_version, 3);
    }
  });

  test('a major that disagrees with adcp_version is refused', () => {
    assert.throws(
      () => buildRefineProposalsRequest({ adcp_version: '4.0-beta.0', adcp_major_version: 3, refinements: [finalize] }),
      /adcp_major_version 4 to match adcp_version 4\.0-beta\.0/
    );
    assert.throws(
      () => buildRefineProposalsRequest({ adcp_version: '3.3', adcp_major_version: 4, refinements: [finalize] }),
      /adcp_major_version 3 to match adcp_version 3\.3/
    );
    assert.throws(
      () =>
        validateRefineProposalsRequest({
          adcp_version: '4.0',
          adcp_major_version: 3,
          idempotency_key: 'major-mismatch-key-0001',
          refinements: [finalize],
        }),
      error => error.field === 'adcp_major_version'
    );
  });

  test('3.3 features are available on a later release the SDK has no bundle for', () => {
    for (const feature of ['include_collections', 'extend_hold', 'installment_changes']) {
      assert.equal(proposalRefinementSupports('4.0-beta.7', feature), true, feature);
      assert.equal(proposalRefinementSupports('3.3', feature), true, feature);
      assert.equal(proposalRefinementSupports('3.3-beta.0', feature), true, feature);
      assert.equal(proposalRefinementSupports('3.2', feature), false, feature);
    }
    const request = buildRefineProposalsRequest({ adcp_version: '4.0-beta.7', refinements: [extendHold] });
    assert.equal(request.refinements[0].action, 'extend_hold');
    assert.throws(
      () => buildRefineProposalsRequest({ adcp_version: '3.2', refinements: [extendHold] }),
      /extend_hold requires AdCP 3\.3 or a later release that defines it; received 3\.2/
    );
  });

  test('discovery served evidence works across majors', () => {
    assert.equal(applicableRefinementServedVersion('3.3.0', '4.0-beta.0'), '3.3.0');
    assert.equal(applicableRefinementServedVersion('4.0.0-beta.0', '4.0-beta.0'), '4.0.0-beta.0');
    assert.equal(applicableRefinementServedVersion('4.0.0-beta.0', '3.3'), undefined);
  });
});

describe('refine_proposals release gate with 4.x bundles', () => {
  const cleanups = [];
  before(() => {
    cleanups.push(registerSyntheticPreviewRoot('4.0.0-beta.0'));
    cleanups.push(registerSyntheticPreviewRoot('4.0.0-beta.1', { mutate: dropExtendHold }));
    cleanups.push(registerSyntheticPreviewRoot('4.0.0-beta.2', { mutate: dropRefineProposals }));
  });
  after(() => {
    for (const cleanup of cleanups.reverse()) cleanup();
  });

  test('a 4.x bundle that defines refine_proposals is accepted with every 3.3 feature it keeps', () => {
    assert.equal(isProposalRefinementVersion('4.0-beta.0'), true);
    for (const feature of ['include_collections', 'extend_hold', 'installment_changes']) {
      assert.equal(proposalRefinementSupports('4.0-beta.0', feature), true, feature);
    }
    const request = buildRefineProposalsRequest({ adcp_version: '4.0-beta.0', refinements: [extendHold] });
    assert.equal(request.adcp_major_version, 4);
  });

  test('a feature the 4.x bundle dropped is refused before the request is sent', () => {
    assert.equal(isProposalRefinementVersion('4.0-beta.1'), true);
    assert.equal(proposalRefinementSupports('4.0-beta.1', 'extend_hold'), false);
    assert.equal(proposalRefinementSupports('4.0-beta.1', 'include_collections'), true);
    assert.throws(
      () => buildRefineProposalsRequest({ adcp_version: '4.0-beta.1', refinements: [extendHold] }),
      /extend_hold requires AdCP 3\.3 or a later release that defines it; received 4\.0-beta\.1/
    );
    assert.doesNotThrow(() => buildRefineProposalsRequest({ adcp_version: '4.0-beta.1', refinements: [finalize] }));
  });

  test('a 4.x bundle without refine_proposals is not a refinement release', () => {
    assert.equal(isProposalRefinementVersion('4.0-beta.2'), false);
    assert.throws(
      () => buildRefineProposalsRequest({ adcp_version: '4.0-beta.2', refinements: [finalize] }),
      /requires a release-precision adcp_version on an AdCP release that defines it/
    );
  });
});

describe('server framework on a 4.x pin', () => {
  let cleanup;
  let previousEnv;
  before(() => {
    previousEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    cleanup = registerSyntheticPreviewRoot('4.0.0-beta.0');
  });
  after(() => {
    cleanup?.();
    if (previousEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
  });

  const server = () =>
    createAdcpServer({
      name: '4x-refinement',
      version: '1.0.0',
      adcpVersion: '4.0.0-beta.0',
      stateStore: new InMemoryStateStore(),
      validation: { requests: 'strict', responses: 'strict' },
      capabilities: { supported_versions: ['3.2', '3.3', '4.0-beta.0'] },
      proposalNegotiation: {
        capabilities: { supported_dimensions: ['total_budget'], hold_extension: true },
        resolveScope: ctx => ({ tenant_id: 'seller-tenant', principal_id: ctx.authInfo?.clientId ?? 'buyer' }),
        refineProposals: async params => ({
          status: 'completed',
          results: params.refinements.map(entry => ({
            source_proposal_id: entry.proposal_id,
            outcome: 'unable',
            reason_code: 'source_unavailable',
            reason: 'not present',
          })),
          products: [],
        }),
      },
    });

  const refine = (instance, args) =>
    instance.dispatchTestRequest(
      {
        method: 'tools/call',
        params: {
          name: 'refine_proposals',
          arguments: { idempotency_key: `four-x-refine-${args.adcp_version}-0001`, ...args },
        },
      },
      { authInfo: { token: 'redacted', clientId: 'buyer-a', scopes: [] } }
    );

  test('finalize at 4.0-beta.0 with adcp_major_version 4 reaches the handler', async () => {
    const response = await refine(server(), {
      adcp_version: '4.0-beta.0',
      adcp_major_version: 4,
      refinements: [finalize],
    });
    assert.notEqual(response.isError, true, JSON.stringify(response.structuredContent));
    assert.equal(response.structuredContent.results[0].outcome, 'unable');
  });

  test('extend_hold at 4.0-beta.0 reaches the handler', async () => {
    const response = await refine(server(), {
      adcp_version: '4.0-beta.0',
      adcp_major_version: 4,
      refinements: [extendHold],
    });
    assert.notEqual(response.isError, true, JSON.stringify(response.structuredContent));
  });

  test('a 3.3 request with major 3 is served on the 4.x pin', async () => {
    const response = await refine(server(), { adcp_version: '3.3', adcp_major_version: 3, refinements: [finalize] });
    assert.notEqual(response.isError, true, JSON.stringify(response.structuredContent));
  });

  test('a release and major that disagree stay VERSION_UNSUPPORTED', async () => {
    for (const args of [
      { adcp_version: '4.0-beta.0', adcp_major_version: 3 },
      { adcp_version: '3.3', adcp_major_version: 4 },
    ]) {
      const response = await refine(server(), { ...args, refinements: [finalize] });
      assert.equal(response.isError, true);
      assert.equal(response.structuredContent.adcp_error.code, 'VERSION_UNSUPPORTED', JSON.stringify(args));
    }
  });
});
