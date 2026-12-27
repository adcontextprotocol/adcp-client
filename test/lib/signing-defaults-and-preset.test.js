/**
 * Defaults + presets shipped alongside the RFC 9421 signing surface:
 *
 *   - `verifySignatureAsAuthenticator` defaults `replayStore` and
 *     `revocationStore` to in-memory stores.
 *   - `createExpressVerifier` defaults `replayStore` and `revocationStore`
 *     to in-memory stores (symmetric with the authenticator shape).
 *   - `buildAgentSigningFetch` defaults `upstream` to `globalThis.fetch`.
 *   - `createAgentSignedFetch` bundles capability-cache wiring for the
 *     single-seller case.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const { AuthError, verifySignatureAsAuthenticator, mcpToolNameResolver } = require('../../dist/lib/server/index.js');
const {
  signRequest,
  StaticJwksResolver,
  CapabilityCache,
  defaultCapabilityCache,
  buildAgentSigningFetch,
  createAgentSignedFetch,
  createExpressVerifier,
} = require('../../dist/lib/signing/index.js');
const { InMemorySigningProvider } = require('../../dist/lib/signing/testing.js');
const { DEFAULT_ADCP_VERSION } = require('../../dist/lib/version.js');

// ---------------------------------------------------------------------------
// Key + request helpers
// ---------------------------------------------------------------------------

const keysPath = path.join(
  __dirname,
  '..',
  '..',
  'compliance',
  'cache',
  'latest',
  'test-vectors',
  'request-signing',
  'keys.json'
);
const { keys } = JSON.parse(readFileSync(keysPath, 'utf8'));
const primary = keys.find(k => k.kid === 'test-ed25519-2026');
const primaryPublic = { ...primary };
delete primaryPublic._private_d_for_test_only;
delete primaryPublic.d;
const primaryPrivate = { ...primary, d: primary._private_d_for_test_only };
delete primaryPrivate._private_d_for_test_only;

function signedReq({ now, url, body, nonce }) {
  const signed = signRequest(
    { method: 'POST', url, headers: { 'Content-Type': 'application/json' }, body },
    { keyid: 'test-ed25519-2026', alg: 'ed25519', privateKey: primaryPrivate },
    { now: () => now, windowSeconds: 300, nonce }
  );
  const headers = { host: 'seller.example.com' };
  for (const [k, v] of Object.entries(signed.headers)) {
    headers[k.toLowerCase()] = v;
  }
  const parsed = new URL(url);
  return {
    method: 'POST',
    url: parsed.pathname + parsed.search,
    headers,
    rawBody: body,
  };
}

// ---------------------------------------------------------------------------
// verifySignatureAsAuthenticator — default stores
// ---------------------------------------------------------------------------

describe('verifySignatureAsAuthenticator default stores', () => {
  const now = 1_776_520_800;
  const body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_media_buy","arguments":{}}}';
  const url = 'https://seller.example.com/mcp';

  function baseOptionsWithoutStores(overrides = {}) {
    return {
      jwks: new StaticJwksResolver([primaryPublic]),
      capability: { supported: true, covers_content_digest: 'either', required_for: [] },
      resolveOperation: mcpToolNameResolver,
      getUrl: req => `https://seller.example.com${req.url ?? '/mcp'}`,
      now: () => now,
      adcpVersion: '3.1',
      ...overrides,
    };
  }

  it('accepts a valid signature when replayStore/revocationStore are omitted', async () => {
    const auth = verifySignatureAsAuthenticator(baseOptionsWithoutStores());
    const req = signedReq({ now, url, body, nonce: 'default-stores-01_____' });
    const result = await auth(req);
    assert.ok(result, 'should return a principal');
    assert.strictEqual(result.principal, 'signing:test-ed25519-2026');
  });

  it('the default replay store actually rejects replayed nonces', async () => {
    // Single authenticator instance means a single default InMemoryReplayStore
    // shared across requests — same as wiring an explicit store once at boot.
    const auth = verifySignatureAsAuthenticator(baseOptionsWithoutStores());
    const nonce = 'default-stores-replay-01';

    const firstReq = signedReq({ now, url, body, nonce });
    const first = await auth(firstReq);
    assert.ok(first, 'first request should verify');

    // Re-sign the same nonce: new request object, identical replay fingerprint.
    const replayedReq = signedReq({ now, url, body, nonce });
    await assert.rejects(
      () => auth(replayedReq),
      err => err instanceof AuthError && /replay/i.test(err.publicMessage ?? err.message ?? '')
    );
  });

  it('every new authenticator instance gets its own default stores (no cross-talk)', async () => {
    const nonce = 'default-stores-isolation-01';

    const authA = verifySignatureAsAuthenticator(baseOptionsWithoutStores());
    const authB = verifySignatureAsAuthenticator(baseOptionsWithoutStores());

    const req1 = signedReq({ now, url, body, nonce });
    const resultA = await authA(req1);
    assert.ok(resultA, 'authA should verify');

    // authB must accept the same nonce — its default store is independent.
    const req2 = signedReq({ now, url, body, nonce });
    const resultB = await authB(req2);
    assert.ok(resultB, 'authB should verify (separate default store from authA)');
  });
});

// ---------------------------------------------------------------------------
// buildAgentSigningFetch default upstream
// ---------------------------------------------------------------------------

describe('buildAgentSigningFetch default upstream', () => {
  it('falls back to globalThis.fetch when upstream is omitted', async () => {
    const original = globalThis.fetch;
    let captured;
    globalThis.fetch = async (input, init) => {
      captured = { input: String(input), init };
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    try {
      // Minimal signing config; capability cache empty so the request passes
      // through unsigned — we only need to confirm the default upstream was
      // called.
      const signedFetch = buildAgentSigningFetch({
        signing: {
          kid: 'test-ed25519-2026',
          alg: 'ed25519',
          private_key: primaryPrivate,
          agent_url: 'https://buyer.example.com',
        },
        getCapability: () => undefined,
      });
      const res = await signedFetch('https://seller.example.com/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
      });
      assert.strictEqual(res.status, 200);
      assert.ok(captured, 'default upstream (globalThis.fetch) should have been invoked');
      assert.strictEqual(captured.input, 'https://seller.example.com/mcp');
    } finally {
      globalThis.fetch = original;
    }
  });

  it('throws a clear error on first request when no upstream is provided and globalThis.fetch is unavailable', async () => {
    // Lazy resolution: factory construction must NOT throw. The error surfaces
    // on the first outbound request (when upstream is actually consulted) so
    // that a polyfill installed between factory and first request can take
    // effect.
    const original = globalThis.fetch;
    delete globalThis.fetch;
    try {
      const signedFetch = buildAgentSigningFetch({
        signing: {
          kid: 'test-ed25519-2026',
          alg: 'ed25519',
          private_key: primaryPrivate,
          agent_url: 'https://buyer.example.com',
        },
        getCapability: () => undefined,
      });
      await assert.rejects(
        () =>
          signedFetch('https://seller.example.com/mcp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
          }),
        err => err instanceof TypeError && /globalThis\.fetch is unavailable/i.test(err.message)
      );
    } finally {
      globalThis.fetch = original;
    }
  });

  it('resolves globalThis.fetch lazily — polyfills installed after factory creation take effect', async () => {
    // Build the signing fetch with NO globalThis.fetch yet. Eager resolution
    // would either throw here or capture `undefined`; lazy resolution must
    // defer to the first request, by which point the polyfill is installed.
    const original = globalThis.fetch;
    delete globalThis.fetch;
    try {
      const signedFetch = buildAgentSigningFetch({
        signing: {
          kid: 'test-ed25519-2026',
          alg: 'ed25519',
          private_key: primaryPrivate,
          agent_url: 'https://buyer.example.com',
        },
        getCapability: () => undefined,
      });

      let captured;
      globalThis.fetch = async (input, init) => {
        captured = { input: String(input), init };
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      };

      const res = await signedFetch('https://seller.example.com/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
      });
      assert.strictEqual(res.status, 200);
      assert.ok(captured, 'late-installed polyfill should have been invoked');
      assert.strictEqual(captured.input, 'https://seller.example.com/mcp');
    } finally {
      globalThis.fetch = original;
    }
  });
});

// ---------------------------------------------------------------------------
// createAgentSignedFetch preset
// ---------------------------------------------------------------------------

describe('createAgentSignedFetch preset', () => {
  const signing = {
    kid: 'test-ed25519-2026',
    alg: 'ed25519',
    private_key: primaryPrivate,
    agent_url: 'https://buyer.example.com',
  };
  const sellerAgentUri = 'https://seller.example.com';

  function makeCapturingUpstream() {
    const captured = {};
    const upstream = async (input, init) => {
      captured.input = String(input);
      captured.init = init;
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    return { captured, upstream };
  }

  function a2aWebhookBody(pushNotificationConfig) {
    return JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'message/send',
      params: {
        message: {
          parts: [{ kind: 'data', data: { skill: 'create_media_buy', parameters: {} } }],
        },
        configuration: {
          pushNotificationConfig,
        },
      },
    });
  }

  function deeplyNested(value, depth) {
    let out = value;
    for (let i = 0; i < depth; i += 1) {
      out = { nested: out };
    }
    return out;
  }

  it('returns a FetchLike function', () => {
    const signedFetch = createAgentSignedFetch({ signing, sellerAgentUri, cache: new CapabilityCache() });
    assert.strictEqual(typeof signedFetch, 'function');
  });

  it('passes through unsigned when the capability cache is cold', async () => {
    const cache = new CapabilityCache();
    const { captured, upstream } = makeCapturingUpstream();
    const signedFetch = createAgentSignedFetch({ signing, sellerAgentUri, cache, upstream });
    await signedFetch('https://seller.example.com/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_media_buy","arguments":{}}}',
    });
    const headers = new Headers(captured.init?.headers);
    assert.strictEqual(headers.get('signature-input'), null, 'cold cache should not sign');
  });

  it('signs webhook authentication payloads even when the capability cache is cold', async () => {
    const cache = new CapabilityCache();
    const { captured, upstream } = makeCapturingUpstream();
    const signedFetch = createAgentSignedFetch({ signing, sellerAgentUri, cache, upstream });
    await signedFetch('https://seller.example.com/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_media_buy',
          arguments: {
            push_notification_config: {
              url: 'https://buyer.example.com/adcp/webhook/create_media_buy/op-1',
              authentication: {
                schemes: ['HMAC-SHA256'],
                credentials: 'placeholder_secret_min_32_characters_required',
              },
            },
          },
        },
      }),
    });
    const headers = new Headers(captured.init?.headers);
    assert.ok(headers.get('signature-input'), 'webhook auth payload should be signed');
    assert.ok(headers.get('signature'), 'Signature header should be present');
  });

  it('signs A2A push notification authentication payloads even when the capability cache is cold', async () => {
    const cache = new CapabilityCache();
    const { captured, upstream } = makeCapturingUpstream();
    const signedFetch = createAgentSignedFetch({ signing, sellerAgentUri, cache, upstream });
    await signedFetch('https://seller.example.com/a2a', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: a2aWebhookBody({
        url: 'https://buyer.example.com/adcp/webhook/create_media_buy/op-1',
        authentication: {
          schemes: ['HMAC-SHA256'],
          credentials: 'placeholder_secret_min_32_characters_required',
        },
      }),
    });
    const headers = new Headers(captured.init?.headers);
    assert.ok(headers.get('signature-input'), 'A2A webhook auth payload should be signed');
    assert.ok(headers.get('signature'), 'Signature header should be present');
  });

  it('does not sign webhook payloads without authentication when the capability cache is cold', async () => {
    const cache = new CapabilityCache();
    const { captured, upstream } = makeCapturingUpstream();
    const signedFetch = createAgentSignedFetch({ signing, sellerAgentUri, cache, upstream });
    await signedFetch('https://seller.example.com/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_media_buy',
          arguments: {
            push_notification_config: {
              url: 'https://buyer.example.com/adcp/webhook/create_media_buy/op-1',
            },
          },
        },
      }),
    });
    const headers = new Headers(captured.init?.headers);
    assert.strictEqual(headers.get('signature-input'), null, 'webhook URL alone should not force signing');
  });

  it('does not sign A2A push notification payloads without authentication when the capability cache is cold', async () => {
    const cache = new CapabilityCache();
    const { captured, upstream } = makeCapturingUpstream();
    const signedFetch = createAgentSignedFetch({ signing, sellerAgentUri, cache, upstream });
    await signedFetch('https://seller.example.com/a2a', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: a2aWebhookBody({
        url: 'https://buyer.example.com/adcp/webhook/create_media_buy/op-1',
      }),
    });
    const headers = new Headers(captured.init?.headers);
    assert.strictEqual(headers.get('signature-input'), null, 'A2A webhook URL alone should not force signing');
  });

  it('signs reporting webhook authentication payloads even when the capability cache is cold', async () => {
    const cache = new CapabilityCache();
    const { captured, upstream } = makeCapturingUpstream();
    const signedFetch = createAgentSignedFetch({ signing, sellerAgentUri, cache, upstream });
    await signedFetch('https://seller.example.com/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_media_buy',
          arguments: {
            reporting_webhook: {
              url: 'https://buyer.example.com/adcp/reporting',
              authentication: {
                schemes: ['HMAC-SHA256'],
                credentials: 'placeholder_secret_min_32_characters_required',
              },
            },
          },
        },
      }),
    });
    const headers = new Headers(captured.init?.headers);
    assert.ok(headers.get('signature-input'), 'reporting webhook auth payload should be signed');
  });

  it('signs artifact webhook authentication payloads even when the capability cache is cold', async () => {
    const cache = new CapabilityCache();
    const { captured, upstream } = makeCapturingUpstream();
    const signedFetch = createAgentSignedFetch({ signing, sellerAgentUri, cache, upstream });
    await signedFetch('https://seller.example.com/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_media_buy',
          arguments: {
            artifact_webhook: {
              url: 'https://buyer.example.com/adcp/artifacts',
              authentication: {
                schemes: ['HMAC-SHA256'],
                credentials: 'placeholder_secret_min_32_characters_required',
              },
            },
          },
        },
      }),
    });
    const headers = new Headers(captured.init?.headers);
    assert.ok(headers.get('signature-input'), 'artifact webhook auth payload should be signed');
  });

  it('signs account notification config authentication payloads even when the capability cache is cold', async () => {
    const cache = new CapabilityCache();
    const { captured, upstream } = makeCapturingUpstream();
    const signedFetch = createAgentSignedFetch({ signing, sellerAgentUri, cache, upstream });
    await signedFetch('https://seller.example.com/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'sync_accounts',
          arguments: {
            accounts: [
              {
                account_id: 'acct_001',
                notification_configs: [
                  {
                    url: 'https://buyer.example.com/adcp/account-notifications',
                    authentication: {
                      schemes: ['HMAC-SHA256'],
                      credentials: 'placeholder_secret_min_32_characters_required',
                    },
                  },
                ],
              },
            ],
          },
        },
      }),
    });
    const headers = new Headers(captured.init?.headers);
    assert.ok(headers.get('signature-input'), 'account notification config auth payload should be signed');
  });

  it('signs when webhook authentication is beyond the traversal budget', async () => {
    const cache = new CapabilityCache();
    const { captured, upstream } = makeCapturingUpstream();
    const signedFetch = createAgentSignedFetch({ signing, sellerAgentUri, cache, upstream });
    await signedFetch('https://seller.example.com/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        deeplyNested(
          {
            push_notification_config: {
              authentication: { schemes: ['HMAC-SHA256'], credentials: 'secret' },
            },
          },
          70
        )
      ),
    });
    const headers = new Headers(captured.init?.headers);
    assert.ok(headers.get('signature-input'), 'inspection-depth exhaustion should fail closed by signing');
  });

  it('signs oversized bodies instead of parsing beyond the inspection budget', async () => {
    const cache = new CapabilityCache();
    const { captured, upstream } = makeCapturingUpstream();
    const signedFetch = createAgentSignedFetch({ signing, sellerAgentUri, cache, upstream });
    await signedFetch('https://seller.example.com/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'x'.repeat(1_048_577),
    });
    const headers = new Headers(captured.init?.headers);
    assert.ok(headers.get('signature-input'), 'oversized body should fail closed by signing');
  });

  it('routes webhook authentication signing through provider-backed request signing', async () => {
    const provider = new InMemorySigningProvider({
      keyid: 'test-ed25519-2026',
      algorithm: 'ed25519',
      privateKey: primaryPrivate,
    });
    let signCalls = 0;
    const countingProvider = {
      keyid: provider.keyid,
      algorithm: provider.algorithm,
      fingerprint: provider.fingerprint,
      sign: async payload => {
        signCalls += 1;
        return provider.sign(payload);
      },
    };
    const { captured, upstream } = makeCapturingUpstream();
    const signedFetch = buildAgentSigningFetch({
      signing: {
        kind: 'provider',
        provider: countingProvider,
        agent_url: 'https://buyer.example.com',
      },
      getCapability: () => undefined,
      upstream,
    });
    await signedFetch('https://seller.example.com/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_media_buy',
          arguments: {
            push_notification_config: {
              url: 'https://buyer.example.com/adcp/webhook/create_media_buy/op-1',
              authentication: {
                schemes: ['HMAC-SHA256'],
                credentials: 'placeholder_secret_min_32_characters_required',
              },
            },
          },
        },
      }),
    });
    const headers = new Headers(captured.init?.headers);
    assert.strictEqual(signCalls, 1, 'provider should sign webhook auth payload once');
    assert.ok(headers.get('signature-input'), 'webhook auth payload should be provider-signed');
    assert.ok(headers.get('signature'), 'Signature header should be present');
  });

  it('preserves provider purpose binding through the agent signing wrapper', async () => {
    let signCalls = 0;
    const { upstream } = makeCapturingUpstream();
    const signedFetch = buildAgentSigningFetch({
      signing: {
        kind: 'provider',
        provider: {
          keyid: 'wrong-purpose-provider',
          algorithm: 'ed25519',
          adcpUse: 'governance-signing',
          fingerprint: 'wrong-purpose-provider',
          sign: async () => {
            signCalls += 1;
            return new Uint8Array(64);
          },
        },
        agent_url: 'https://buyer.example.com',
      },
      getCapability: () => ({
        requestSigning: { supported: true, required_for: ['create_media_buy'] },
        fetchedAt: Math.floor(Date.now() / 1000),
      }),
      upstream,
    });

    await assert.rejects(
      () =>
        signedFetch('https://seller.example.com/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'create_media_buy', arguments: {} },
          }),
        }),
      /requires 'request-signing'/
    );
    assert.strictEqual(signCalls, 0, 'purpose mismatch must fail before invoking the provider');
  });

  it('signs when the capability cache lists the operation as required_for', async () => {
    const cache = new CapabilityCache();
    const { buildCapabilityCacheKey } = require('../../dist/lib/signing/index.js');
    const cacheKey = buildCapabilityCacheKey(sellerAgentUri, undefined, undefined, DEFAULT_ADCP_VERSION);
    cache.set(cacheKey, {
      agentUri: sellerAgentUri,
      requestSigning: {
        supported: true,
        required_for: ['create_media_buy'],
        covers_content_digest: 'either',
      },
      cachedAt: Date.now(),
    });
    const { captured, upstream } = makeCapturingUpstream();
    const signedFetch = createAgentSignedFetch({ signing, sellerAgentUri, cache, upstream });
    await signedFetch('https://seller.example.com/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_media_buy","arguments":{}}}',
    });
    const headers = new Headers(captured.init?.headers);
    assert.ok(headers.get('signature-input'), 'required_for op should be signed');
    assert.ok(headers.get('signature'), 'Signature header should be present');
  });

  describe('webhook credentials and the seller advertisement (adcp#9204)', () => {
    const webhookAuthBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'create_media_buy',
        arguments: {
          push_notification_config: {
            url: 'https://buyer.example.com/adcp/webhook/create_media_buy/op-1',
            authentication: {
              schemes: ['HMAC-SHA256'],
              credentials: 'placeholder_secret_min_32_characters_required',
            },
          },
        },
      },
    });

    async function send({ entry, signingConfig = signing, body = webhookAuthBody }) {
      const cache = new CapabilityCache();
      const { buildCapabilityCacheKey } = require('../../dist/lib/signing/index.js');
      if (entry) cache.set(buildCapabilityCacheKey(sellerAgentUri, undefined, undefined, DEFAULT_ADCP_VERSION), entry);
      const { captured, upstream } = makeCapturingUpstream();
      const signedFetch = createAgentSignedFetch({ signing: signingConfig, sellerAgentUri, cache, upstream });
      await signedFetch('https://seller.example.com/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      return new Headers(captured.init?.headers);
    }

    const fetchedAt = () => Math.floor(Date.now() / 1000);

    it('signs for a seller that advertises request_signing, without required_for', async () => {
      const headers = await send({
        entry: {
          requestSigning: { supported: true, required_for: [], covers_content_digest: 'either' },
          adcpVersion: 3,
          fetchedAt: fetchedAt(),
        },
      });
      assert.ok(
        headers.get('signature-input'),
        'signing-capable seller should get a signed webhook-credential request'
      );
      assert.ok(headers.get('signature'), 'Signature header should be present');
    });

    it('does not sign for a seller whose capabilities omit request_signing', async () => {
      const headers = await send({
        entry: { requestSigning: undefined, adcpVersion: 3, fetchedAt: fetchedAt() },
      });
      assert.strictEqual(headers.get('signature-input'), null, 'seller cannot verify, so no signature');
      assert.strictEqual(headers.get('signature'), null);
    });

    it('does not sign for a seller that advertises request_signing.supported: false', async () => {
      const headers = await send({
        entry: {
          requestSigning: { supported: false, required_for: [], covers_content_digest: 'either' },
          adcpVersion: 3,
          fetchedAt: fetchedAt(),
        },
      });
      assert.strictEqual(headers.get('signature-input'), null, 'supported: false should not get a signature');
    });

    it('still signs after failed discovery, because the advertisement is unknown', async () => {
      const now = fetchedAt();
      const headers = await send({
        entry: {
          requestSigning: undefined,
          adcpVersion: undefined,
          fetchedAt: now,
          staleAt: now + 60,
          discoveryFailed: true,
        },
      });
      assert.ok(headers.get('signature-input'), 'failed discovery should keep failing closed by signing');
    });

    it('still signs always_sign operations for a seller without request_signing', async () => {
      const headers = await send({
        entry: { requestSigning: undefined, adcpVersion: 3, fetchedAt: fetchedAt() },
        signingConfig: { ...signing, always_sign: ['create_media_buy'] },
      });
      assert.ok(headers.get('signature-input'), 'buyer always_sign is unchanged by this rule');
    });

    it('still signs when the fetched no-signing entry has expired', async () => {
      const headers = await send({
        entry: { requestSigning: undefined, adcpVersion: 3, fetchedAt: fetchedAt() - 3600 },
      });
      assert.ok(headers.get('signature-input'), 'an expired advertisement is unknown, so the request is signed');
    });

    describe('discovery results that are not an advertisement', () => {
      const { ensureCapabilityLoaded } = require('../../dist/lib/signing/capability-priming.js');
      const { buildCapabilityCacheKey } = require('../../dist/lib/signing/index.js');

      async function primeThenSend(raw) {
        const cache = new CapabilityCache();
        const capabilityCacheKey = buildCapabilityCacheKey(sellerAgentUri, undefined, undefined, DEFAULT_ADCP_VERSION);
        const entry = await ensureCapabilityLoaded({}, { cache, capabilityCacheKey }, async () => raw);
        const { captured, upstream } = makeCapturingUpstream();
        const signedFetch = createAgentSignedFetch({ signing, sellerAgentUri, cache, upstream });
        await signedFetch('https://seller.example.com/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: webhookAuthBody,
        });
        return { entry, headers: new Headers(captured.init?.headers) };
      }

      it('treats an MCP tool error from get_adcp_capabilities as failed discovery', async () => {
        const { entry, headers } = await primeThenSend({
          isError: true,
          content: [{ type: 'text', text: 'temporarily unavailable' }],
        });
        assert.strictEqual(entry.discoveryFailed, true);
        assert.ok(headers.get('signature-input'), 'failed discovery keeps signing webhook credentials');
      });

      it('treats a payload without adcp as failed discovery', async () => {
        const { entry, headers } = await primeThenSend({
          structuredContent: { errors: [{ code: 'SERVICE_UNAVAILABLE', message: 'try later' }] },
        });
        assert.strictEqual(entry.discoveryFailed, true);
        assert.ok(headers.get('signature-input'), 'an error payload is not an advertisement');
      });

      it('treats a capabilities document without request_signing as an advertisement', async () => {
        const { entry, headers } = await primeThenSend({
          structuredContent: { adcp: { major_versions: [3] }, supported_protocols: ['media_buy'] },
        });
        assert.strictEqual(entry.discoveryFailed, undefined);
        assert.strictEqual(headers.get('signature-input'), null, 'a real advertisement without signing is honored');
      });
    });
  });

  it('defaults to defaultCapabilityCache when no cache is passed', () => {
    const signedFetch = createAgentSignedFetch({ signing, sellerAgentUri });
    assert.strictEqual(typeof signedFetch, 'function');
    assert.ok(defaultCapabilityCache, 'defaultCapabilityCache should be exported');
  });
});

// ---------------------------------------------------------------------------
// createExpressVerifier — default stores
// ---------------------------------------------------------------------------

describe('createExpressVerifier default stores', () => {
  const now = 1_776_520_800;
  const body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_media_buy","arguments":{}}}';
  const url = 'https://seller.example.com/mcp';

  function baseOptionsWithoutStores(overrides = {}) {
    return {
      jwks: new StaticJwksResolver([primaryPublic]),
      capability: { supported: true, covers_content_digest: 'either', required_for: [] },
      resolveOperation: req => {
        try {
          const parsed = JSON.parse(req.rawBody ?? '');
          if (parsed.method === 'tools/call') return parsed.params?.name;
        } catch {}
        return undefined;
      },
      getUrl: req => `https://seller.example.com${req.originalUrl ?? req.url ?? '/mcp'}`,
      now: () => now,
      adcpVersion: '3.1',
      ...overrides,
    };
  }

  function expressReq(signed, bodyStr) {
    const headers = { host: 'seller.example.com' };
    for (const [k, v] of Object.entries(signed.headers)) {
      headers[k.toLowerCase()] = v;
    }
    return {
      method: 'POST',
      url: '/mcp',
      originalUrl: '/mcp',
      protocol: 'https',
      headers,
      rawBody: bodyStr,
      get(name) {
        return headers[name.toLowerCase()];
      },
    };
  }

  function sign(nonce, bodyStr) {
    return signRequest(
      { method: 'POST', url, headers: { 'Content-Type': 'application/json' }, body: bodyStr },
      { keyid: 'test-ed25519-2026', alg: 'ed25519', privateKey: primaryPrivate },
      { now: () => now, windowSeconds: 300, nonce }
    );
  }

  function fakeRes() {
    const state = { status: undefined, headers: {}, body: undefined };
    const chain = {
      set(k, v) {
        state.headers[k] = v;
        return chain;
      },
      json(b) {
        state.body = b;
        return chain;
      },
    };
    return {
      status(code) {
        state.status = code;
        return chain;
      },
      state,
    };
  }

  it('accepts a valid signature when replayStore/revocationStore are omitted', async () => {
    const middleware = createExpressVerifier(baseOptionsWithoutStores());
    const req = expressReq(sign('express-default-stores-01_', body), body);
    const res = fakeRes();
    let nextCalled = false;
    await middleware(req, res, err => {
      if (err) throw err;
      nextCalled = true;
    });
    assert.strictEqual(nextCalled, true, 'next() should be called on verified request');
    assert.ok(req.verifiedSigner, 'req.verifiedSigner should be populated');
    assert.strictEqual(req.verifiedSigner.keyid, 'test-ed25519-2026');
  });

  it('the default replay store rejects replayed nonces', async () => {
    const middleware = createExpressVerifier(baseOptionsWithoutStores());
    const nonce = 'express-default-stores-replay-01';

    const req1 = expressReq(sign(nonce, body), body);
    const res1 = fakeRes();
    await middleware(req1, res1, () => {});
    assert.ok(req1.verifiedSigner, 'first request should verify');

    const req2 = expressReq(sign(nonce, body), body);
    const res2 = fakeRes();
    await middleware(req2, res2, () => {});
    assert.strictEqual(res2.state.status, 401, 'replay should yield 401');
    assert.ok(
      res2.state.headers['WWW-Authenticate']?.startsWith('Signature error="'),
      'should carry Signature WWW-Authenticate challenge'
    );
  });

  it('every new middleware instance gets its own default stores', async () => {
    const mwA = createExpressVerifier(baseOptionsWithoutStores());
    const mwB = createExpressVerifier(baseOptionsWithoutStores());
    const nonce = 'express-default-stores-isolation-01';

    const reqA = expressReq(sign(nonce, body), body);
    await mwA(reqA, fakeRes(), () => {});
    assert.ok(reqA.verifiedSigner, 'mwA should verify');

    // Same nonce on an independent middleware instance must verify — default stores don't leak across instances.
    const reqB = expressReq(sign(nonce, body), body);
    await mwB(reqB, fakeRes(), () => {});
    assert.ok(reqB.verifiedSigner, 'mwB should verify (independent default store)');
  });
});
