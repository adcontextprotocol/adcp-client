// Responses return a governance agent by its `url`, in both forms: the AdCP 4.0
// `governance_agent` object and the AdCP 3.x one-item `governance_agents[]` array.
// The full agent reaches the seller's handler from the request.

process.env.NODE_ENV = 'test';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const responses = require('../../dist/lib/server/responses.js');
const { createAdcpServer } = require('../../dist/lib/server/create-adcp-server.js');
const { createIdempotencyStore, memoryBackend } = require('../../dist/lib/server/idempotency/index.js');
const {
  toWireAccount,
  toWireSyncAccountRow,
  toWireSyncGovernanceRow,
} = require('../../dist/lib/server/decisioning/account.js');
const { createAdcpServerFromPlatform } = require('../../dist/lib/server/decisioning/runtime/from-platform.js');
const {
  createInMemoryTaskRegistry,
  sanitizeTaskResultForWire,
} = require('../../dist/lib/server/decisioning/runtime/task-registry.js');

const URL = 'https://governance.example/mcp';
const TOKEN = 'request-only-token-0123456789abcdef0123';
const ACCOUNT_REF = { brand: { domain: 'acme.example' }, operator: 'agency.example' };
const SANDBOX_REF = { ...ACCOUNT_REF, sandbox: true };
const silent = { debug() {}, info() {}, warn() {}, error() {} };

const requestAgent = () => ({ url: URL, authentication: { schemes: ['Bearer'], credentials: TOKEN } });

/** The same agent in each form. `extra` adds members that only the object form can lose. */
const FORMS = [
  {
    name: '4.0 governance_agent object',
    key: 'governance_agent',
    agent: () => ({ governance_agent: { ...requestAgent(), credentials: TOKEN, note: 'kept by the seller' } }),
    expected: { url: URL },
  },
  {
    name: '3.x governance_agents array',
    key: 'governance_agents',
    agent: () => ({ governance_agents: [requestAgent()] }),
    expected: [{ url: URL }],
  },
];

function assertUrlOnly(response, rows, form) {
  const text = JSON.stringify(response);
  assert.ok(!text.includes(TOKEN), 'the response carries no request-only value');
  assert.ok(!/\\?"(authentication|credentials)\\?":/.test(text), 'the response carries no request-only member');
  for (const row of rows) assert.deepEqual(row[form.key], form.expected);
}

const account = (form, extra = {}) => ({
  account_id: 'acct_1',
  name: 'Acme',
  status: 'active',
  ...form.agent(),
  ...extra,
});
const governanceRow = form => ({ account: ACCOUNT_REF, status: 'synced', ...form.agent() });
const accountRequest = form => ({
  request_id: 'areq_1',
  state: 'resolved',
  resolution: 'created',
  account_id: 'acct_1',
  account: account(form),
  requested: { ...ACCOUNT_REF, ...form.agent() },
});

/** Each response builder: what a handler returns, and where the agent is in the result. */
const BUILDERS = {
  syncGovernanceResponse: [form => ({ accounts: [governanceRow(form)] }), sc => [sc.accounts[0]]],
  listAccountsResponse: [
    form => ({ accounts: [account(form)], account_requests: [accountRequest(form)] }),
    sc => [sc.accounts[0], sc.account_requests[0].account, sc.account_requests[0].requested],
  ],
  syncAccountsResponse: [form => ({ accounts: [account(form, { action: 'updated' })] }), sc => [sc.accounts[0]]],
  requestAccountResponse: [
    form => ({ status: 'completed', request: accountRequest(form) }),
    sc => [sc.request.account, sc.request.requested],
  ],
  mediaBuyResponse: [form => ({ media_buy_id: 'mb_1', packages: [], account: account(form) }), sc => [sc.account]],
  updateMediaBuyResponse: [form => ({ media_buy_id: 'mb_1', account: account(form) }), sc => [sc.account]],
  getMediaBuysResponse: [
    form => ({ media_buys: [{ media_buy_id: 'mb_1', packages: [], account: account(form) }] }),
    sc => [sc.media_buys[0].account],
  ],
  listCreativesResponse: [
    form => ({
      query_summary: { total_matching: 1, returned: 1 },
      pagination: { has_more: false },
      creatives: [{ creative_id: 'cr_1', name: 'Creative', account: account(form) }],
    }),
    sc => [sc.creatives[0].account],
  ],
  syncCreativesResponse: [
    form => ({ creatives: [{ creative_id: 'cr_1', action: 'updated', account: account(form) }] }),
    sc => [sc.creatives[0].account],
  ],
};

for (const form of FORMS) {
  describe(`governance agent in responses: ${form.name}`, () => {
    for (const [builder, [data, rows]] of Object.entries(BUILDERS)) {
      test(`${builder} returns the url`, () => {
        const input = data(form);
        const before = structuredClone(input);
        const response = responses[builder](input);
        assertUrlOnly(response, rows(response.structuredContent), form);
        assert.deepEqual(input, before, 'the seller record is unchanged');
      });
    }

    test('toWireAccount returns the url', () => {
      const stored = { id: 'acct_1', name: 'Acme', status: 'active', ctx_metadata: {}, ...form.agent() };
      const before = structuredClone(stored);
      const wire = toWireAccount(stored);
      assertUrlOnly(wire, [wire], form);
      assert.deepEqual(stored, before, 'the seller record is unchanged');
    });

    test('toWireSyncGovernanceRow returns the url', () => {
      const wire = toWireSyncGovernanceRow(governanceRow(form));
      assertUrlOnly(wire, [wire], form);
    });

    test('toWireSyncAccountRow carries no governance agent', () => {
      const wire = toWireSyncAccountRow({ ...ACCOUNT_REF, ...account(form), action: 'updated' });
      assertUrlOnly(wire, [], form);
      assert.equal(form.key in wire, false);
    });

    test('a task result returns the url', () => {
      const result = {
        media_buy_id: 'mb_1',
        account: account(form),
        accounts: [governanceRow(form)],
        creatives: [{ creative_id: 'cr_1', account: account(form) }],
      };
      const stored = result.account;
      const wire = sanitizeTaskResultForWire(result);
      assertUrlOnly(wire, [wire.account, wire.accounts[0], wire.creatives[0].account], form);
      assert.deepEqual(stored, account(form), 'the seller record is unchanged');
    });
  });
}

const call = (server, name, args) =>
  server.dispatchTestRequest({ method: 'tools/call', params: { name, arguments: args } });

function rawServer(handlers, options = {}) {
  return createAdcpServer({
    name: 'raw-seller',
    version: '1.0.0',
    logger: silent,
    validation: { requests: 'off', responses: 'off' },
    resolveAccount: () => ({ account_id: 'acct_1', mode: 'sandbox' }),
    resolveAccountFromAuth: () => ({ account_id: 'acct_1', mode: 'sandbox' }),
    resolveSessionKey: () => 'buyer-1',
    idempotency: createIdempotencyStore({ backend: memoryBackend({ sweepIntervalMs: 0 }), ttlSeconds: 86400 }),
    ...handlers,
    ...options,
  });
}

for (const form of FORMS) {
  describe(`governance agent through createAdcpServer: ${form.name}`, () => {
    const syncArgs = key => ({
      idempotency_key: `governance-${form.key}-${key}`.padEnd(40, '0'),
      accounts: [{ account: ACCOUNT_REF, ...form.agent() }],
    });

    test('sync_governance gives the handler the full agent and returns the url, also on replay', async t => {
      let received;
      const server = rawServer({
        accounts: {
          syncGovernance: async params => {
            received = structuredClone(params.accounts);
            return { accounts: params.accounts.map(entry => ({ ...entry, status: 'synced' })) };
          },
        },
      });
      t.after(() => server.close());

      const first = await call(server, 'sync_governance', syncArgs('echo'));
      assert.deepEqual(received[0][form.key], form.agent()[form.key]);
      assertUrlOnly(first, [first.structuredContent.accounts[0]], form);

      received = undefined;
      const replay = await call(server, 'sync_governance', syncArgs('echo'));
      assert.equal(replay.structuredContent.replayed, true);
      assert.equal(received, undefined, 'the handler does not run again');
      assertUrlOnly(replay, [replay.structuredContent.accounts[0]], form);
    });

    test('a response the handler formats itself returns the url in both the body and its JSON text', async t => {
      const body = { status: 'completed', accounts: [governanceRow(form)] };
      const formatted = { content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body };
      const before = structuredClone(formatted);
      const server = rawServer({ accounts: { syncGovernance: async () => formatted } });
      t.after(() => server.close());

      const response = await call(server, 'sync_governance', syncArgs('formatted'));
      assertUrlOnly(response, [response.structuredContent.accounts[0]], form);
      assert.deepEqual(JSON.parse(response.content[0].text).accounts[0][form.key], form.expected);
      assert.deepEqual(formatted, before, 'the handler response is unchanged');
    });

    test('a replay of a response cached by an earlier version returns the url', async t => {
      const body = { status: 'completed', accounts: [governanceRow(form)] };
      const cached = { content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body };
      const store = createIdempotencyStore({ backend: memoryBackend({ sweepIntervalMs: 0 }), ttlSeconds: 86400 });
      const server = rawServer(
        { accounts: { syncGovernance: async () => assert.fail('the handler does not run on a replay') } },
        { idempotency: { ...store, check: async () => ({ kind: 'replay', response: structuredClone(cached) }) } }
      );
      t.after(() => server.close());

      const response = await call(server, 'sync_governance', syncArgs('cached'));
      assert.equal(response.structuredContent.replayed, true);
      assertUrlOnly(response, [response.structuredContent.accounts[0]], form);
    });

    test('a submitted envelope with account rows returns the url', async t => {
      const server = rawServer({
        accounts: {
          syncAccounts: async () => ({ status: 'submitted', task_id: 'task_1', accounts: [account(form)] }),
        },
      });
      t.after(() => server.close());

      const response = await call(server, 'sync_accounts', {
        idempotency_key: `submitted-${form.key}`.padEnd(40, '0'),
        accounts: [{ ...ACCOUNT_REF, billing: 'operator' }],
      });
      assert.equal(response.structuredContent.task_id, 'task_1');
      assertUrlOnly(response, [response.structuredContent.accounts[0]], form);
    });

    test('seeded list_accounts rows return the url', async t => {
      const server = rawServer(
        { accounts: { listAccounts: async () => ({ accounts: [] }) } },
        { testController: { getSeededAccounts: () => [account(form)] } }
      );
      t.after(() => server.close());

      const response = await call(server, 'list_accounts', { account: SANDBOX_REF });
      assertUrlOnly(response, [response.structuredContent.accounts[0]], form);
    });
  });

  describe(`governance agent through createAdcpServerFromPlatform: ${form.name}`, () => {
    const stored = () => ({ id: 'acct_1', name: 'Acme', status: 'active', ctx_metadata: {}, ...form.agent() });

    function platformServer({ accounts = {}, sales = {}, options = {} } = {}) {
      return createAdcpServerFromPlatform(
        {
          capabilities: {
            specialisms: ['sales-non-guaranteed'],
            creative_agents: [],
            channels: ['display'],
            pricingModels: ['cpm'],
            config: {},
          },
          accounts: {
            resolution: 'explicit',
            resolve: async () => stored(),
            list: async () => ({ items: [stored()] }),
            ...accounts,
          },
          statusMappers: {},
          sales: {
            getProducts: async () => ({ cache_scope: 'account', products: [] }),
            createMediaBuy: async () => ({ media_buy_id: 'mb_1' }),
            updateMediaBuy: async () => ({ media_buy_id: 'mb_1' }),
            syncCreatives: async () => [],
            getMediaBuyDelivery: async () => ({ media_buys: [] }),
            ...sales,
          },
        },
        {
          name: 'platform-seller',
          version: '1.0.0',
          logger: silent,
          validation: { requests: 'off', responses: 'off' },
          ...options,
        }
      );
    }

    test('list_accounts returns the url', async t => {
      const server = platformServer();
      t.after(() => server.close());
      const response = await call(server, 'list_accounts', {});
      assertUrlOnly(response, [response.structuredContent.accounts[0]], form);
    });

    test('sync_governance gives the platform the full agent and returns the url', async t => {
      let received;
      const server = platformServer({
        accounts: {
          syncGovernance: async entries => {
            received = structuredClone(entries);
            return entries.map(entry => ({ ...entry, status: 'synced' }));
          },
        },
      });
      t.after(() => server.close());
      const response = await call(server, 'sync_governance', {
        idempotency_key: `platform-${form.key}`.padEnd(40, '0'),
        accounts: [{ account: { account_id: 'acct_1' }, ...form.agent() }],
      });
      assert.deepEqual(received[0][form.key], form.agent()[form.key]);
      assertUrlOnly(response, [response.structuredContent.accounts[0]], form);
    });

    test('a create_media_buy task returns the url from polling and in its webhook', async t => {
      const taskRegistry = createInMemoryTaskRegistry();
      const delivered = [];
      const server = platformServer({
        sales: {
          createMediaBuy: async (_request, ctx) =>
            ctx.handoffToTask(async () => ({ media_buy_id: 'mb_1', packages: [], account: account(form) })),
        },
        options: {
          taskRegistry,
          taskWebhookEmitter: {
            emit: async params => {
              delivered.push(params.payload);
              return {
                delivery_id: params.delivery_id,
                idempotency_key: 'k',
                attempts: 1,
                delivered: true,
                errors: [],
              };
            },
          },
        },
      });
      t.after(() => server.close());

      const submitted = await call(server, 'create_media_buy', {
        idempotency_key: `task-${form.key}`.padEnd(40, '0'),
        account: { account_id: 'acct_1' },
        buyer_ref: 'buy_1',
        brand: { domain: 'acme.example' },
        packages: [],
        start_time: '2027-02-01T00:00:00Z',
        end_time: '2027-03-01T00:00:00Z',
        push_notification_config: { url: 'https://buyer.example/webhook', operation_id: 'op_1' },
      });
      const taskId = submitted.structuredContent.task_id;
      assert.ok(taskId, JSON.stringify(submitted.structuredContent));
      await server.awaitTaskUnsafe(taskId);

      const polled = await call(server, 'get_task_status', {
        task_id: taskId,
        account: { account_id: 'acct_1' },
        include_result: true,
      });
      assertUrlOnly(polled, [polled.structuredContent.result.account], form);
      assert.equal(delivered.length, 1);
      assertUrlOnly(delivered[0], [delivered[0].result.account], form);
    });
  });
}
