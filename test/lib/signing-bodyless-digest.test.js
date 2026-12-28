/**
 * Where a verifier requires `content-digest`, only a request without a body may
 * leave it out ("Requests with no body do not require `content-digest`",
 * security.mdx). Anything that has, or may have, a body still needs it, and so
 * does every webhook.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { generateKeyPairSync, sign } = require('node:crypto');
const { once } = require('node:events');
const http2 = require('node:http2');

const {
  InMemoryReplayStore,
  InMemoryRevocationStore,
  StaticJwksResolver,
  createExpressVerifier,
  verifyRequestSignature,
  verifyWebhookSignature,
} = require('../../dist/lib/signing/index.js');
const { verifySignatureAsAuthenticator } = require('../../dist/lib/server/auth-signature.js');

const URL_ = 'https://seller.example.com/mcp';
const NOW = 1_776_520_800;
const BODY = '{"tool":"create_media_buy"}';

function makeKey(kid, adcpUse) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicJwk = {
    ...publicKey.export({ format: 'jwk' }),
    kid,
    alg: 'EdDSA',
    use: 'sig',
    key_ops: ['verify'],
    adcp_use: adcpUse,
  };
  return { privateKey, publicJwk };
}

const REQUEST_KEY = makeKey('request-key', 'request-signing');
const WEBHOOK_KEY = makeKey('webhook-key', 'webhook-signing');

let nonce = 0;
/**
 * Headers with a valid signature that leaves content-digest out. Built by hand:
 * the SDK's own signers always add the digest on webhooks and under 3.2.
 */
function signWithoutDigest(
  method,
  body,
  { key = REQUEST_KEY, tag = 'adcp/request-signing/v1', encoding = 'base64url' } = {}
) {
  const covered = { '@method': method.toUpperCase(), '@target-uri': URL_, '@authority': 'seller.example.com' };
  if (body) covered['content-type'] = 'application/json';
  const params =
    `(${Object.keys(covered)
      .map(name => `"${name}"`)
      .join(' ')})` +
    `;created=${NOW};expires=${NOW + 300};nonce="${Buffer.alloc(16, ++nonce).toString('base64url')}"` +
    `;keyid="${key.publicJwk.kid}";alg="ed25519";tag="${tag}"`;
  const base = [
    ...Object.entries(covered).map(([name, value]) => `"${name}": ${value}`),
    `"@signature-params": ${params}`,
  ].join('\n');
  return {
    ...(body && { 'content-type': 'application/json' }),
    'signature-input': `sig1=${params}`,
    signature: `sig1=:${sign(null, Buffer.from(base), key.privateKey).toString(encoding)}:`,
  };
}

const options = (overrides = {}) => ({
  capability: { supported: true, covers_content_digest: 'required', required_for: [] },
  adcpVersion: '3.1',
  jwks: new StaticJwksResolver([REQUEST_KEY.publicJwk]),
  replayStore: new InMemoryReplayStore(),
  revocationStore: new InMemoryRevocationStore(),
  now: () => NOW,
  ...overrides,
});

const incomplete = err => {
  const cause = err.cause ?? err;
  assert.strictEqual(cause.code, 'request_signature_components_incomplete');
  assert.strictEqual(cause.failedStep, 6);
  assert.match(cause.message, /content-digest/);
  return true;
};

const PINS = [
  ["covers_content_digest: 'required'", {}, 'base64url'],
  [
    'a 3.2 pin',
    { adcpVersion: '3.2', capability: { supported: true, covers_content_digest: 'either', required_for: [] } },
    'base64',
  ],
];

for (const [name, pin, encoding] of PINS) {
  describe(`signature without content-digest, ${name}`, () => {
    const verify = request => verifyRequestSignature({ url: URL_, ...request }, options(pin));

    for (const [label, method, body, extra] of [
      ['GET, body undefined', 'GET', undefined, {}],
      ['GET, body empty', 'GET', '', {}],
      ['GET, Content-Length: 0', 'GET', '', { 'content-length': '0' }],
      ['POST, body empty', 'POST', '', { 'content-length': '0' }],
    ]) {
      it(`verifies without a body: ${label}`, async () => {
        const headers = { ...signWithoutDigest(method, body, { encoding }), ...extra };
        const result = await verify({ method, headers, body });
        assert.strictEqual(result.status, 'verified');
      });
    }

    for (const body of [BODY, ' ', '\r\n']) {
      it(`refuses a POST with body ${JSON.stringify(body)}`, async () => {
        await assert.rejects(
          verify({ method: 'POST', headers: signWithoutDigest('POST', body, { encoding }), body }),
          incomplete
        );
      });
    }

    for (const [label, method, body, extra] of [
      ['POST, body undefined', 'POST', undefined, {}],
      ['lower-case post, body undefined', 'post', undefined, {}],
      ['QUERY, body undefined', 'QUERY', undefined, {}],
      ['Content-Length says otherwise', 'POST', '', { 'content-length': '27' }],
      ['unreadable Content-Length', 'POST', '', { 'content-length': 'nope' }],
      ['chunked', 'POST', '', { 'transfer-encoding': 'chunked' }],
      ['GET that announces a body', 'GET', undefined, { 'content-length': '27' }],
    ]) {
      it(`refuses when a body can't be ruled out: ${label}`, async () => {
        const headers = { ...signWithoutDigest(method, '', { encoding }), ...extra };
        await assert.rejects(verify({ method, headers, body }), incomplete);
      });
    }
  });
}

describe('verifySignatureAsAuthenticator, content-digest required', () => {
  const authenticate = req =>
    verifySignatureAsAuthenticator(options({ resolveOperation: () => undefined, getUrl: () => URL_ }))(req);

  it('verifies a GET without a body', async () => {
    const principal = await authenticate({ method: 'GET', url: '/mcp', headers: signWithoutDigest('GET', '') });
    assert.strictEqual(principal.principal, 'signing:request-key');
  });

  it('takes a null rawBody for a missing one', async () => {
    const req = { method: 'GET', url: '/mcp', headers: signWithoutDigest('GET', ''), rawBody: null };
    assert.strictEqual((await authenticate(req)).principal, 'signing:request-key');
  });

  for (const [label, extra] of [
    ['with Content-Length', { 'content-length': String(BODY.length) }],
    ['chunked', { 'transfer-encoding': 'chunked' }],
    ['HTTP/2, no length header', {}],
  ]) {
    it(`refuses a POST whose raw body was not captured: ${label}`, async () => {
      // The signer covers no content-type either, so nothing in the signature
      // hints at the body: the handler would get bytes nobody signed.
      const req = {
        method: 'POST',
        url: '/mcp',
        headers: { ...signWithoutDigest('POST', ''), ...extra },
        body: JSON.parse(BODY),
      };
      await assert.rejects(authenticate(req), incomplete);
      assert.strictEqual(req.verifiedSigner, undefined);
    });
  }
});

describe('over HTTP/2, where no header has to announce a body', () => {
  const verifiers = {
    verifySignatureAsAuthenticator: async req => {
      const authenticate = verifySignatureAsAuthenticator(
        options({ resolveOperation: () => undefined, getUrl: () => URL_ })
      );
      return authenticate(req).then(
        () => 'verified',
        err => err.cause.code
      );
    },
    createExpressVerifier: req =>
      new Promise(resolve => {
        const res = { status: () => ({ set: () => ({ json: body => resolve(body.error) }) }) };
        createExpressVerifier(options({ resolveOperation: () => undefined, getUrl: () => URL_ }))(req, res, () =>
          resolve('verified')
        );
      }),
  };

  const cases = Object.entries(verifiers).flatMap(([name, verify]) => [
    [name, verify, undefined],
    [name, verify, null],
  ]);
  for (const [name, verify, rawBody] of cases) {
    it(`${name} verifies a GET without a body and refuses one with a body nobody captured, rawBody ${rawBody}`, async () => {
      const outcomes = [];
      const server = http2.createServer(async (req, res) => {
        if (rawBody === null) req.rawBody = null;
        outcomes.push(await verify(req));
        res.end();
      });
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const client = http2.connect(`http://127.0.0.1:${server.address().port}`);
      try {
        for (const body of [undefined, BODY]) {
          const stream = client.request(
            { ':method': 'GET', ':path': '/mcp', ...signWithoutDigest('GET', '') },
            { endStream: body === undefined }
          );
          if (body !== undefined) stream.end(body);
          stream.resume();
          await once(stream, 'close');
        }
      } finally {
        client.close();
        server.close();
      }
      assert.deepStrictEqual(outcomes, ['verified', 'request_signature_components_incomplete']);
    });
  }
});

describe('createExpressVerifier, content-digest required', () => {
  async function run(req) {
    const outcome = {};
    const res = {
      status: code => ((outcome.status = code), { set: () => ({ json: body => (outcome.error = body.error) }) }),
    };
    await createExpressVerifier(options({ resolveOperation: () => undefined, getUrl: () => URL_ }))(req, res, err => {
      outcome.next = err ?? true;
    });
    return outcome;
  }

  it('verifies a GET without a body', async () => {
    const outcome = await run({ method: 'GET', url: '/mcp', headers: signWithoutDigest('GET', '') });
    assert.deepStrictEqual(outcome, { next: true });
  });

  it('refuses a POST with a body, with or without req.rawBody', async () => {
    const headers = signWithoutDigest('POST', BODY);
    const captured = await run({ method: 'POST', url: '/mcp', headers, rawBody: BODY });
    assert.deepStrictEqual(captured, { status: 401, error: 'request_signature_components_incomplete' });
    const uncaptured = await run({ method: 'POST', url: '/mcp', headers });
    assert.deepStrictEqual(uncaptured, { status: 401, error: 'request_signature_header_malformed' });
  });
});

describe('webhook signature without content-digest', () => {
  for (const body of ['', ' ', BODY]) {
    it(`is refused with body ${JSON.stringify(body)}`, async () => {
      const headers = signWithoutDigest('POST', BODY, { key: WEBHOOK_KEY, tag: 'adcp/webhook-signing/v1' });
      await assert.rejects(
        verifyWebhookSignature(
          { method: 'POST', url: URL_, headers, body },
          {
            jwks: new StaticJwksResolver([WEBHOOK_KEY.publicJwk]),
            replayStore: new InMemoryReplayStore(),
            revocationStore: new InMemoryRevocationStore(),
            now: () => NOW,
          }
        ),
        err => {
          assert.strictEqual(err.code, 'webhook_signature_components_incomplete');
          assert.match(err.message, /content-digest/);
          return true;
        }
      );
    });
  }
});
