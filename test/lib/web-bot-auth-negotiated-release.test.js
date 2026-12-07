/**
 * Web Bot Auth request signing is an AdCP 3.3 profile, and
 * `request_signing.profiles` is a 3.3 field. A seller projects its
 * capabilities to the release it serves (#3659), so a buyer negotiated below
 * 3.3 never sees the profile advertised. Its signed calls must fail with an
 * error naming the negotiated release, not with "Seller did not advertise the
 * Web Bot Auth request signing profile" (adcp-client#3661).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');

const { buildAgentSigningFetch, ensureCapabilityLoaded, CapabilityCache } = require('../../dist/lib/signing/client.js');
const { jwkThumbprint } = require('../../dist/lib/signing/web-bot-auth.js');

const TARGET_URL = 'https://seller.example/mcp';
const pair = generateKeyPairSync('ed25519');
const publicJwk = {
  ...pair.publicKey.export({ format: 'jwk' }),
  alg: 'EdDSA',
  adcp_use: 'request-signing',
  key_ops: ['verify'],
};
const privateJwk = { ...publicJwk, d: pair.privateKey.export({ format: 'jwk' }).d, key_ops: ['sign'] };
const wbaSigning = {
  profile: 'web-bot-auth',
  kid: jwkThumbprint(privateJwk),
  alg: 'ed25519',
  private_key: privateJwk,
  agent_url: 'https://buyer.example',
};
const rfc9421Signing = {
  kid: 'rfc9421-key',
  alg: 'ed25519',
  private_key: { ...privateJwk, kid: 'rfc9421-key' },
  agent_url: 'https://buyer.example',
};

// What a seller that supports Web Bot Auth advertises at 3.2: request signing,
// with `profiles` projected away because 3.2 does not define it.
const projectedTo32 = { supported: true, covers_content_digest: 'required', required_for: ['create_media_buy'] };
const advertised33 = { ...projectedTo32, profiles: ['adcp/request-signing/v1', 'web-bot-auth'] };

const entry = (requestSigning, servedVersion) => ({
  requestSigning,
  adcpVersion: 3,
  fetchedAt: Math.floor(Date.now() / 1000),
  ...(servedVersion !== undefined && { servedVersion }),
});

function harness({ signing = wbaSigning, adcpVersion, capability }) {
  const requests = [];
  const fetch = buildAgentSigningFetch({
    signing,
    ...(adcpVersion !== undefined && { adcpVersion }),
    getCapability: () => capability,
    upstream: async (_url, init) => {
      requests.push(new Headers(init.headers));
      return new Response('{}', { status: 200 });
    },
  });
  const send = body =>
    fetch(TARGET_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { requests, send };
}

const createMediaBuy = (extra = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'create_media_buy', arguments: { idempotency_key: 'k-0000000000000001', ...extra } },
});
const withWebhookAuthentication = createMediaBuy({
  push_notification_config: {
    url: 'https://buyer.example/webhook',
    authentication: { schemes: ['HMAC-SHA256'], credentials: 'test-only-credential-0001' },
  },
});

const versionError = release =>
  new RegExp(
    `Web Bot Auth request signing requires AdCP 3\\.3; this agent was negotiated at ${release.replace(/\./g, '\\.')}`
  );

describe('Web Bot Auth request signing below AdCP 3.3', () => {
  for (const release of ['3.2', '3.1', '3.0']) {
    it(`fails with a version error when the endpoint is pinned to ${release}`, async () => {
      const h = harness({ adcpVersion: release, capability: entry(projectedTo32, release) });
      await assert.rejects(h.send(createMediaBuy()), versionError(release));
      assert.equal(h.requests.length, 0, 'nothing is sent');
    });
  }

  it('names the release the seller served capabilities at, when that is below 3.3', async () => {
    const h = harness({ adcpVersion: '3.3', capability: entry(projectedTo32, '3.2') });
    await assert.rejects(h.send(createMediaBuy()), versionError('3.2'));
    assert.equal(h.requests.length, 0);
  });

  it('applies the same check before the webhook-authentication path', async () => {
    const h = harness({ adcpVersion: '3.2', capability: entry(projectedTo32, '3.2') });
    await assert.rejects(h.send(withWebhookAuthentication), versionError('3.2'));
    assert.equal(h.requests.length, 0);
  });

  it('checks the release with a cold capability cache too', async () => {
    const h = harness({ adcpVersion: '3.2.8', capability: undefined });
    await assert.rejects(h.send(withWebhookAuthentication), versionError('3.2.8'));
  });

  it('keeps "did not advertise" for a 3.3 seller that really omits the profile', async () => {
    for (const adcpVersion of ['3.3', '3.3.0', '3.3-beta.3', undefined]) {
      const h = harness({ adcpVersion, capability: entry(projectedTo32, adcpVersion ?? '3.3') });
      await assert.rejects(h.send(createMediaBuy()), error => {
        assert.match(error.message, /Seller did not advertise the Web Bot Auth request signing profile/);
        assert.doesNotMatch(error.message, /negotiated at/);
        return true;
      });
    }
  });

  it('signs at 3.3 when the seller advertises the profile', async () => {
    const h = harness({ adcpVersion: '3.3', capability: entry(advertised33, '3.3') });
    await h.send(createMediaBuy());
    assert.equal(h.requests.length, 1);
    assert.ok(h.requests[0].has('signature'));
    assert.ok(h.requests[0].has('signature-agent'));
  });

  it('leaves default RFC 9421 signing at 3.2 unaffected', async () => {
    const h = harness({ signing: rfc9421Signing, adcpVersion: '3.2', capability: entry(projectedTo32, '3.2') });
    await h.send(createMediaBuy());
    assert.equal(h.requests.length, 1);
    assert.ok(h.requests[0].has('signature'));
  });
});

describe('capability priming records the served release', () => {
  it('stores the capabilities response adcp_version on the cached entry', async () => {
    const cache = new CapabilityCache();
    const context = { cache, capabilityCacheKey: 'seller-a' };
    const loaded = await ensureCapabilityLoaded({}, context, async () => ({
      adcp_version: '3.2',
      adcp: { major_versions: [3] },
      request_signing: projectedTo32,
    }));
    assert.equal(loaded.servedVersion, '3.2');
    assert.equal(cache.get('seller-a').servedVersion, '3.2');
  });

  it('leaves the served release unset when the response does not echo one', async () => {
    const cache = new CapabilityCache();
    const loaded = await ensureCapabilityLoaded({}, { cache, capabilityCacheKey: 'seller-b' }, async () => ({
      adcp: { major_versions: [3] },
    }));
    assert.equal(loaded.servedVersion, undefined);
  });
});
