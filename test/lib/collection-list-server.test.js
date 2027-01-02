const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { registerCollectionListTool, sendCollectionListChanged } = require('../../dist/lib/server/collection-lists');
const serverEntry = require('../../dist/lib/server');
const { resolveCollectionList } = require('../../dist/lib/server/targeting-helpers');
const {
  CollectionListChangedWebhookSchema,
  GetCollectionListResponseSchema,
} = require('../../dist/lib/types/schemas.generated');
const { createWebhookEmitter } = require('../../dist/lib/server/webhook-emitter');
const { verifyWebhookSignature } = require('../../dist/lib/signing/webhook-verifier');
const { StaticJwksResolver } = require('../../dist/lib/signing/jwks');
const { InMemoryReplayStore } = require('../../dist/lib/signing/replay');
const { InMemoryRevocationStore } = require('../../dist/lib/signing/revocation');
process.env.NODE_ENV = 'test';

const LIST_ID = 'kids-safe';
const LIST_TOKEN = 'collection-list-secret';
const STORAGE_SECRET = 'storage-secret';
const SIGNING_KEY_ID = 'collection-list-events';
const FIRST_COLLECTION = {
  publisher_domain: 'stream.example',
  collection_id: 'cartoon-hour',
  name: 'Cartoon Hour',
  distribution_ids: [{ type: 'imdb_id', value: 'tt0000001' }],
};
const SECOND_COLLECTION = {
  publisher_domain: 'stream.example',
  collection_id: 'nature-walks',
  name: 'Nature Walks',
};

async function setup(t, loadPage) {
  const server = new McpServer({ name: 'collection-lists', version: '1.0.0' });
  let loaded = 0;
  registerCollectionListTool(server, {
    verifyToken: async ({ listId, token }) => (listId === LIST_ID && token === LIST_TOKEN ? { tenant: 'buyer' } : null),
    loadPage: async (request, principal) => {
      loaded++;
      assert.equal(principal.tenant, 'buyer');
      return loadPage(request);
    },
  });
  const client = new Client({ name: 'seller', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  let token;
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) =>
    send(message, { ...options, ...(token ? { authInfo: { token, clientId: 'seller', scopes: [] } } : {}) });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return {
    loaded: () => loaded,
    call: async (args, authToken) => {
      token = authToken;
      return client.callTool({ name: 'get_collection_list', arguments: args });
    },
    callTool: async (_url, _name, args, authToken) => {
      token = authToken;
      const response = await client.callTool({ name: 'get_collection_list', arguments: args });
      return response.structuredContent;
    },
  };
}

function captureHandler(loadPage) {
  let handler;
  registerCollectionListTool(
    {
      registerTool: (_name, _schema, callback) => {
        handler = callback;
      },
    },
    { verifyToken: async ({ token }) => (token === LIST_TOKEN ? true : null), loadPage }
  );
  return handler;
}

test('collection-list helpers are exported from the server entry point', () => {
  assert.equal(serverEntry.registerCollectionListTool, registerCollectionListTool);
  assert.equal(serverEntry.sendCollectionListChanged, sendCollectionListChanged);
});

test('registered MCP tool verifies per-list credentials on every page and resolves through seller helper', async t => {
  const calls = [];
  const server = await setup(t, request => {
    calls.push(request);
    return {
      list: { list_id: LIST_ID, name: 'Kids safe', collection_count: 2 },
      collections: [request.pagination?.cursor ? SECOND_COLLECTION : FIRST_COLLECTION],
      pagination: request.pagination?.cursor ? { has_more: false } : { has_more: true, cursor: 'page-two' },
      cache_valid_until: '2027-01-01T00:00:00Z',
    };
  });
  const reference = { agent_url: 'https://lists.example/mcp', list_id: LIST_ID, auth_token: LIST_TOKEN };
  const resolved = await resolveCollectionList(reference, {
    callTool: server.callTool,
    cache: false,
    pageSize: 1,
    strictResponseValidation: true,
  });
  assert.deepEqual(resolved.collections, [FIRST_COLLECTION, SECOND_COLLECTION]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].pagination.cursor, 'page-two');
  const denied = await server.call({ list_id: LIST_ID, auth_token: LIST_TOKEN }, 'wrong-token');
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.errors[0].code, 'PERMISSION_DENIED');
  assert.equal(server.loaded(), 2, 'an argument token cannot authorize a read');
  const wrongList = await server.call({ list_id: 'another' }, LIST_TOKEN);
  assert.equal(wrongList.isError, true);
  assert.equal(server.loaded(), 2);
});

test('metadata-only reads echo context, and storage failures cannot leak secrets', async t => {
  let failing = false;
  const server = await setup(t, request => {
    if (failing) throw new Error(`upstream secret=${LIST_TOKEN}`);
    assert.equal(request.resolve, false);
    return { list: { list_id: LIST_ID, name: 'Kids safe' }, collections: [FIRST_COLLECTION] };
  });
  const result = await server.call({ list_id: LIST_ID, resolve: false, context: { trace: 'read' } }, LIST_TOKEN);
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.status, 'completed');
  assert.deepEqual(result.structuredContent.context, { trace: 'read' });
  assert.equal(result.structuredContent.collections, undefined);
  failing = true;
  const failed = await server.call({ list_id: LIST_ID, context: { trace: 'failure' } }, LIST_TOKEN);
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.errors[0].code, 'INTERNAL_ERROR');
  assert.deepEqual(failed.structuredContent.context, { trace: 'failure' });
  assert.equal(JSON.stringify(failed).includes(LIST_TOKEN), false);
});

test('storage-only fields on lists, collections, ratings, and coverage gaps never reach the wire', async t => {
  let omitCollections = true;
  const server = await setup(t, () => ({
    list: { list_id: LIST_ID, name: 'Kids safe', auth_token: STORAGE_SECRET, ctx_metadata: { upstream: 'x' } },
    ...(omitCollections
      ? {}
      : {
          collections: [
            {
              ...FIRST_COLLECTION,
              secret: STORAGE_SECRET,
              distribution_ids: [{ type: 'imdb_id', value: 'tt0000001', secret: STORAGE_SECRET }],
              content_rating: { system: 'tv_parental', rating: 'TV-Y', secret: STORAGE_SECRET },
            },
          ],
          coverage_gaps: { genre: [{ type: 'imdb_id', value: 'tt0000001', secret: STORAGE_SECRET }] },
        }),
  }));
  const missing = await server.call({ list_id: LIST_ID }, LIST_TOKEN);
  assert.equal(missing.isError, true, 'a resolving read needs a collections array');
  omitCollections = false;
  const valid = await server.call({ list_id: LIST_ID }, LIST_TOKEN);
  assert.equal(valid.isError, undefined);
  assert.equal(JSON.stringify(valid).includes(STORAGE_SECRET), false);
  assert.equal(valid.structuredContent.list.ctx_metadata, undefined);
  assert.deepEqual(valid.structuredContent.collections[0].content_rating, { system: 'tv_parental', rating: 'TV-Y' });
  assert.deepEqual(valid.structuredContent.coverage_gaps, { genre: [{ type: 'imdb_id', value: 'tt0000001' }] });
  assert.equal(GetCollectionListResponseSchema.safeParse(valid.structuredContent).success, true);
});

test('coverage-gap dimensions left undefined by the loader are dropped instead of failing the read', async () => {
  const handler = captureHandler(async () => ({
    list: { list_id: LIST_ID, name: 'Kids safe' },
    collections: [FIRST_COLLECTION],
    coverage_gaps: { genre: [{ type: 'imdb_id', value: 'tt0000001' }], content_rating: undefined },
  }));
  const result = await handler(
    { list_id: LIST_ID },
    { requestInfo: { headers: { authorization: `Bearer ${LIST_TOKEN}` } } }
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent.coverage_gaps, { genre: [{ type: 'imdb_id', value: 'tt0000001' }] });
});

test('pages that break list identity, page size, or cursor rules fail closed', async () => {
  const pages = [
    { list: { list_id: 'other', name: 'Other' }, collections: [] },
    { list: { list_id: LIST_ID, name: 'Kids safe' }, collections: [FIRST_COLLECTION, SECOND_COLLECTION] },
    { list: { list_id: LIST_ID, name: 'Kids safe' }, collections: [], pagination: { has_more: true } },
    {
      list: { list_id: LIST_ID, name: 'Kids safe' },
      collections: [],
      pagination: { has_more: false, cursor: 'stale' },
    },
  ];
  for (const page of pages) {
    const handler = captureHandler(async () => page);
    const result = await handler(
      { list_id: LIST_ID, pagination: { max_results: 1 } },
      { requestInfo: { headers: { authorization: `Bearer ${LIST_TOKEN}` } } }
    );
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.errors[0].code, 'INTERNAL_ERROR');
  }
});

test('list authorization accepts matching HTTP bearer/header tokens and rejects conflicting credentials', async () => {
  let reads = 0;
  const handler = captureHandler(async () => {
    reads++;
    return { list: { list_id: LIST_ID, name: 'Kids safe' }, collections: [] };
  });
  const call = headers => handler({ list_id: LIST_ID }, { requestInfo: { headers } });
  assert.equal((await call({ Authorization: `Bearer ${LIST_TOKEN}`, 'x-adcp-auth': LIST_TOKEN })).isError, undefined);
  assert.equal((await call({ Authorization: `Bearer ${LIST_TOKEN}`, 'x-adcp-auth': 'other-token' })).isError, true);
  assert.equal((await call({ Authorization: `Basic ${LIST_TOKEN}`, 'x-adcp-auth': LIST_TOKEN })).isError, true);
  assert.equal(
    (await call({ Authorization: [`Bearer ${LIST_TOKEN}`, 'Bearer other'], 'x-adcp-auth': LIST_TOKEN })).isError,
    true
  );
  assert.equal((await call({})).isError, true);
  assert.equal(reads, 1);
});

function signingFixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const signerKey = {
    keyid: SIGNING_KEY_ID,
    alg: 'ed25519',
    privateKey: {
      ...privateKey.export({ format: 'jwk' }),
      kid: SIGNING_KEY_ID,
      alg: 'ed25519',
      adcp_use: 'request-signing',
      key_ops: ['sign'],
    },
  };
  const publicJwk = {
    ...publicKey.export({ format: 'jwk' }),
    kid: SIGNING_KEY_ID,
    alg: 'ed25519',
    adcp_use: 'request-signing',
    key_ops: ['verify'],
  };
  return { signerKey, publicJwk };
}

test('list-change sender signs schema-conformant, byte-identical retries with stable idempotency', async () => {
  const { signerKey, publicJwk } = signingFixture();
  const calls = [];
  const emitter = createWebhookEmitter({
    signerKey,
    sleep: async () => {},
    fetch: async (url, init) => {
      calls.push({ url, ...init });
      return { status: calls.length === 1 ? 503 : 204, headers: new Headers() };
    },
  });
  const result = await sendCollectionListChanged(emitter, {
    url: 'https://seller.example/list-events',
    delivery_id: 'kids-safe.change.1',
    notification: {
      list_id: LIST_ID,
      list_name: 'Kids safe',
      resolved_at: '2026-10-17T17:00:00Z',
      cache_valid_until: '2026-10-24T17:00:00Z',
      change_summary: {
        collections_added: 1,
        collections_removed: undefined,
        total_collections: 2,
        properties_added: 7,
      },
    },
  });
  assert.equal(result.delivered, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body, calls[1].body);
  const body = JSON.parse(calls[0].body);
  assert.equal(body.event, 'collection_list_changed');
  assert.equal(body.signature, 'rfc9421');
  assert.equal(body.list_name, 'Kids safe');
  assert.deepEqual(body.change_summary, { collections_added: 1, total_collections: 2 });
  assert.equal(body.idempotency_key, result.idempotency_key);
  assert.equal(CollectionListChangedWebhookSchema.safeParse(body).success, true);
  const verified = await verifyWebhookSignature(
    { method: 'POST', url: calls[1].url, headers: calls[1].headers, body: calls[1].body },
    {
      jwks: new StaticJwksResolver([publicJwk]),
      replayStore: new InMemoryReplayStore(),
      revocationStore: new InMemoryRevocationStore(),
    }
  );
  assert.equal(verified.status, 'verified');
});

test('list-change sender rejects invalid identities, timestamps, and counts before delivery', async () => {
  let deliveries = 0;
  const emitter = createWebhookEmitter({
    signerKey: signingFixture().signerKey,
    fetch: async () => {
      deliveries++;
      return { status: 204, headers: new Headers() };
    },
  });
  const send = notification =>
    sendCollectionListChanged(emitter, { url: 'https://seller.example', delivery_id: 'invalid', notification });
  await assert.rejects(() => send({ list_id: LIST_ID, resolved_at: '2026' }), /Collection-list .*timestamps/);
  await assert.rejects(() => send({ list_id: '', resolved_at: '2026-10-17T17:00:00Z' }), /list_id/);
  await assert.rejects(
    () => send({ list_id: LIST_ID, resolved_at: '2026-10-17T17:00:00Z', cache_valid_until: 'tomorrow' }),
    /timestamps/
  );
  await assert.rejects(
    () => send({ list_id: LIST_ID, resolved_at: '2026-10-17T17:00:00Z', change_summary: { collections_added: -1 } }),
    /Collection-list change counts/
  );
  await assert.rejects(
    () => send({ list_id: LIST_ID, resolved_at: '2026-10-17T17:00:00Z', change_summary: { total_collections: 1.5 } }),
    /nonnegative integers/
  );
  assert.equal(deliveries, 0);
});
