/**
 * Version gates that must accept a later major. The adcp repo's 4.0.0-beta.0
 * cut (adcp#9344, adcp#9350) runs its training agent on a 4.x pin. 17.0.0
 * refused that pin with "proposalNegotiation requires adcpVersion 3.2 or
 * newer" because the check was `major === 3 && minor >= 2`, and its verifier
 * defaulted `covers_content_digest` to the pre-3.2 `either` on any non-3 pin.
 *
 * The 4.x root here is the SDK's 3.3.0 schema source relabelled as
 * 4.0.0-beta.0 (test/helpers/synthetic-preview-root.js): a loader fixture,
 * not a published bundle.
 */
const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { registerSyntheticPreviewRoot } = require('../helpers/synthetic-preview-root.js');
const { createAdcpServer } = require('../../dist/lib/server/legacy/v5/index.js');
const { InMemoryStateStore } = require('../../dist/lib/server/index.js');
const { InMemoryReplayStore } = require('../../dist/lib/signing/replay');
const { InMemoryRevocationStore } = require('../../dist/lib/signing/revocation');

const PIN_4X = '4.0.0-beta.0';

const proposalNegotiation = () => ({
  capabilities: { supported_dimensions: ['total_budget'] },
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
});

function server(adcpVersion, extra = {}) {
  return createAdcpServer({
    name: '4x-pin',
    version: '1.0.0',
    adcpVersion,
    stateStore: new InMemoryStateStore(),
    validation: { requests: 'strict', responses: 'strict' },
    ...extra,
  });
}

async function capabilities(instance, adcpVersion) {
  const response = await instance.dispatchTestRequest({
    method: 'tools/call',
    params: { name: 'get_adcp_capabilities', arguments: { adcp_version: adcpVersion } },
  });
  return response.structuredContent;
}

describe('AdCP 4.x server pin', () => {
  let previousEnv;
  let cleanup;
  before(() => {
    previousEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'test';
    cleanup = registerSyntheticPreviewRoot(PIN_4X);
  });
  after(() => {
    cleanup?.();
    if (previousEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
  });

  test('proposalNegotiation registers on a 4.x pin and serves a 3.2 caller', async () => {
    const instance = server(PIN_4X, {
      capabilities: { supported_versions: ['3.2', '3.3', '4.0-beta.0'] },
      proposalNegotiation: proposalNegotiation(),
    });
    const modern = await capabilities(instance, '3.2');
    assert.equal(modern.adcp_version, '3.2');
    assert.deepEqual(modern.media_buy.proposal_refinement, { supported_dimensions: ['total_budget'] });

    const refined = await instance.dispatchTestRequest(
      {
        method: 'tools/call',
        params: {
          name: 'refine_proposals',
          arguments: {
            adcp_version: '3.2',
            adcp_major_version: 3,
            idempotency_key: 'four-x-pin-refine-key-0001',
            refinements: [{ proposal_id: 'source-1', action: 'finalize' }],
          },
        },
      },
      { authInfo: { token: 'redacted', clientId: 'buyer-a', scopes: [] } }
    );
    assert.notEqual(refined.isError, true, JSON.stringify(refined.structuredContent));
    assert.equal(refined.structuredContent.results[0].outcome, 'unable');
  });

  test('proposalNegotiation registers on a 4.x pin without supported_versions', () => {
    assert.doesNotThrow(() => server(PIN_4X, { proposalNegotiation: proposalNegotiation() }));
  });

  test('proposalNegotiation accepts capabilities that advertise only the later major', async () => {
    const onlyFour = server(PIN_4X, {
      capabilities: { supported_versions: ['4.0-beta.0'] },
      proposalNegotiation: proposalNegotiation(),
    });
    const own = await capabilities(onlyFour, '4.0-beta.0');
    assert.equal(own.adcp_version, '4.0-beta.0');
    assert.deepEqual(own.media_buy.proposal_refinement, { supported_dimensions: ['total_budget'] });
    assert.doesNotThrow(() =>
      server(PIN_4X, { capabilities: { major_versions: [4] }, proposalNegotiation: proposalNegotiation() })
    );
  });

  test('proposalNegotiation still rejects capabilities that advertise only pre-3.2 releases', () => {
    assert.throws(
      () =>
        server(PIN_4X, {
          capabilities: { supported_versions: ['3.1'] },
          proposalNegotiation: proposalNegotiation(),
        }),
      /supported_versions to include a served AdCP 3\.2 or later release/
    );
    // A served release above the pin does not count.
    assert.throws(
      () =>
        server('3.3.0', {
          capabilities: { supported_versions: ['3.1', '4.0-beta.0'] },
          proposalNegotiation: proposalNegotiation(),
        }),
      /supported_versions to include a served AdCP 3\.2 or later release/
    );
  });

  test('proposalNegotiation still rejects a pin below 3.2', () => {
    assert.throws(
      () => server('3.1.13', { proposalNegotiation: proposalNegotiation() }),
      /proposalNegotiation requires adcpVersion 3\.2 or newer/
    );
  });

  test('the request-signing verifier defaults to a required content digest on a 4.x pin, as on 3.2+', async () => {
    const signed = (adcpVersion, supported_versions) =>
      server(adcpVersion, {
        capabilities: { supported_versions, request_signing: { supported: true } },
        signedRequests: {
          replayStore: new InMemoryReplayStore(),
          revocationStore: new InMemoryRevocationStore(),
          jwks: { resolve: async () => null },
        },
      });
    // A 3.1 caller sees the enforced policy as resolved, without the 3.2+
    // advertisement upgrade, so it shows the verifier's own default.
    const on4x = await capabilities(signed(PIN_4X, ['3.1', '3.2', '3.3', '4.0-beta.0']), '3.1');
    const on33 = await capabilities(signed('3.3.0', ['3.1', '3.2', '3.3']), '3.1');
    assert.equal(on33.request_signing.covers_content_digest, 'required');
    assert.equal(on4x.request_signing.covers_content_digest, 'required');
    const own = await capabilities(signed(PIN_4X, ['3.1', '3.2', '3.3', '4.0-beta.0']), '4.0-beta.0');
    assert.equal(own.adcp_version, '4.0-beta.0');
    assert.equal(own.request_signing.covers_content_digest, 'required');
  });
});
