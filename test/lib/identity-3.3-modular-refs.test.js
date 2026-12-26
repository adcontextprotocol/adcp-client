/**
 * The identity33 validator compiles each tool schema in its own Ajv instance
 * with the draft overlays applied. AdCP 3.3.7 ships many tool schemas only in
 * modular form (account/, brand/, governance/, collection/, ...), and those
 * name other documents by absolute `$ref`, starting with
 * `core/version-envelope.json`. 17.0.0 compiled them without those documents,
 * so every such call on an identity33 server threw
 * "can't resolve reference https://adcontextprotocol.org/schemas/3.3.7/core/version-envelope.json".
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  listValidatorKeys,
  getToolSchemaDocument,
  getSchemaDependencyDocuments,
  registerExternalSchemaRoot,
  unregisterExternalSchemaRoot,
  withIdentity33SchemaScope,
} = require('../../dist/lib/validation/schema-loader.js');
const { DEFAULT_ADCP_VERSION } = require('../../dist/lib/version.js');
const { validateIdentity33Payload } = require('../../dist/lib/identity-3.3/validation.js');

function identity33Server() {
  const { createAdcpServer } = require('../../dist/lib/server/create-adcp-server');
  const { InMemoryStateStore } = require('../../dist/lib/server/state-store');
  return createAdcpServer({
    name: 'Identity 3.3 modular refs',
    version: '1.0.0',
    adcpVersion: '3.3',
    stateStore: new InMemoryStateStore(),
    resolveAccount: async () => ({ account_id: 'acc_1', status: 'active' }),
    identity33: { authorize: async () => ({ kind: 'allow' }) },
    accounts: { listAccounts: async () => ({ accounts: [] }) },
    mediaBuy: { getProducts: async () => ({ products: [], cache_scope: 'public' }) },
    validation: { requests: 'strict', responses: 'strict' },
  });
}

test('the 3.3 bundle is AdCP 3.3.7 and list_accounts is a modular schema with absolute refs', () => {
  const document = getToolSchemaDocument('list_accounts', 'request', '3.3');
  assert.equal(document.resolvedVersion, '3.3.7');
  assert.match(
    JSON.stringify(document.schema),
    /"\$ref":"https:\/\/adcontextprotocol\.org\/schemas\/3\.3\.7\/core\/version-envelope\.json"/
  );
});

test('an identity33 server validates a real 3.3.7 list_accounts call against the referenced documents', async t => {
  const previousEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  t.after(() => {
    if (previousEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
  });
  const server = identity33Server();
  t.after(() => server.close());

  const ok = await server.dispatchTestRequest({
    method: 'tools/call',
    params: { name: 'list_accounts', arguments: { adcp_version: '3.3' } },
  });
  assert.notEqual(ok.isError, true, JSON.stringify(ok));
  assert.deepEqual(ok.structuredContent.accounts, []);
  assert.equal(ok.structuredContent.adcp_version, '3.3');

  // `pagination` is `core/pagination-request.json`, another referenced
  // document: validation runs through the refs rather than skipping them.
  const invalid = await server.dispatchTestRequest({
    method: 'tools/call',
    params: { name: 'list_accounts', arguments: { adcp_version: '3.3', pagination: { max_results: 'ten' } } },
  });
  assert.equal(invalid.structuredContent.adcp_error.code, 'VALIDATION_ERROR', JSON.stringify(invalid));
  assert.equal(invalid.structuredContent.adcp_error.field, 'pagination.max_results');
});

test('every modular 3.3.7 tool schema compiles in the identity33 validator', () => {
  // Pre-bundled tool schemas are self-contained and always compiled; the
  // modular ones are the 17.0.0 regression (58 of them in 3.3.7).
  const hasExternalRef = node =>
    !!node &&
    typeof node === 'object' &&
    ((typeof node.$ref === 'string' && !node.$ref.startsWith('#')) || Object.values(node).some(hasExternalRef));
  const failures = [];
  let compiled = 0;
  for (const key of listValidatorKeys('3.3')) {
    const [tool, kind] = key.split('::');
    if (kind !== 'request' && kind !== 'sync') continue;
    if (!hasExternalRef(getToolSchemaDocument(tool, kind, '3.3').schema)) continue;
    try {
      withIdentity33SchemaScope(() =>
        validateIdentity33Payload(tool, kind === 'request' ? 'request' : 'response', {}, '3.3')
      );
      compiled++;
    } catch (error) {
      failures.push(`${key}: ${error.message}`);
    }
  }
  assert.deepEqual(failures, []);
  assert.ok(compiled >= 50, `compiled ${compiled} modular tool schemas`);
});

test('the version envelope is enforced through the reference on a modular identity33 schema', () => {
  const valid = withIdentity33SchemaScope(() =>
    validateIdentity33Payload('list_accounts', 'request', { adcp_version: '3.3' }, '3.3')
  );
  assert.equal(valid.valid, true, JSON.stringify(valid.issues));
  const invalid = withIdentity33SchemaScope(() =>
    validateIdentity33Payload('list_accounts', 'request', { adcp_version: 'three' }, '3.3')
  );
  assert.equal(invalid.valid, false);
  assert.ok(
    invalid.issues.some(issue => issue.pointer === '/adcp_version'),
    JSON.stringify(invalid.issues)
  );
});

test('the dependency documents exclude bundled/ and mcp/ inside the bundle only', t => {
  const own = getSchemaDependencyDocuments('3.3').documents;
  assert.ok(own.length > 500, `${own.length} documents`);
  assert.ok(own.some(document => document.$id.endsWith('/core/version-envelope.json')));
  assert.ok(!own.some(document => /\/mcp\//.test(document.$id)), 'transport projections are excluded');

  // A schema root that itself lives under directories named `mcp` and
  // `bundled` keeps every document.
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'adcp-identity33-root-'));
  const root = path.join(parent, 'mcp', 'bundled', 'schemas-3.3.7');
  fs.cpSync(path.resolve(__dirname, '../../schemas/cache', DEFAULT_ADCP_VERSION), root, {
    recursive: true,
    filter: source => !['bundled', 'mcp', '_provenance.json'].includes(path.basename(source)),
  });
  registerExternalSchemaRoot(DEFAULT_ADCP_VERSION, root);
  t.after(() => {
    unregisterExternalSchemaRoot(DEFAULT_ADCP_VERSION);
    fs.rmSync(parent, { recursive: true, force: true });
  });

  const external = getSchemaDependencyDocuments('3.3');
  assert.equal(external.root, root);
  assert.equal(external.documents.length, own.length, `documents under ${root}`);
  assert.ok(external.documents.some(document => document.$id.endsWith('/core/version-envelope.json')));
  assert.ok(external.documents.some(document => document.$id.endsWith('/account/list-accounts-request.json')));
});
