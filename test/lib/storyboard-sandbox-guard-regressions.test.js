/**
 * Cases a review of the sandbox account guard found: responses it did not
 * inspect, accounts it dropped or kept wrongly, and evidence that showed too
 * much or hid the run's own account.
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { prepareStoryboardFixtures, runStoryboard, runStoryboardStep } = require('../../dist/lib/testing/index.js');
const { SandboxAccountGuard } = require('../../dist/lib/testing/storyboard/sandbox-account-guard.js');
const { checkLateWebhooks, withStoryboardAccountGuard } = require('../../dist/lib/testing/storyboard/guarded-run.js');
const {
  account,
  ACCOUNT_TOOLS,
  BASE_TOOLS,
  BRAND,
  createSeller,
  ENDPOINT,
  findStep,
  HANDLE,
  OPERATOR,
  readStep,
  storyboard,
} = require('../helpers/account-resolution-seller.js');

const SANDBOX = account('sb_1');
const LIVE = {
  account_id: 'live_9f3',
  name: 'Zephyr Motors Q4',
  brand: { domain: 'zephyr-motors.example' },
  operator: 'zephyr-agency.example',
  billing: 'operator',
  status: 'active',
  sandbox: false,
};
const LIVE_TEXT = /live_9f3|zephyr/i;
const TOOLS = [...BASE_TOOLS, ...ACCOUNT_TOOLS];
const OPENED = 'production_account_may_have_been_opened';

const run = (seller, doc = storyboard(), options = {}) =>
  runStoryboard(ENDPOINT, doc, { ...seller.options, ...options });
const step = (id, task, sample_request, extra = {}) => ({
  id,
  title: id,
  task,
  stateful: false,
  sample_request,
  ...extra,
});
const later = readStep({ id: 'later' });
const buysWith = extra => () => ({ status: 'completed', media_buys: [], ...extra });
const provision = (...domains) => ({
  accounts: domains.map(domain => ({ brand: { domain }, operator: OPERATOR, billing: 'operator', sandbox: true })),
});
const conflict = (message, details) => () => ({
  adcp_error: { code: 'CONFLICT', message, ...(details && { details }) },
});

/** Replace the JSON-RPC body of every response from one tool. */
function rawResponse(seller, tool, body) {
  const inner = seller.options.transport.trustedFetchFn;
  seller.options.transport.trustedFetchFn = async (input, init = {}) => {
    const response = await inner(input, init);
    const message = init.body ? JSON.parse(init.body) : {};
    if (message.method !== 'tools/call' || message.params.name !== tool) return response;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...body }), {
      headers: { 'content-type': 'application/json' },
    });
  };
  return seller;
}

const guardChecks = (result, id) =>
  findStep(result, id)
    .validations.filter(validation => !validation.passed)
    .map(validation => validation.check);

describe('responses that name another account', () => {
  const { account_id: _id, sandbox: _sandbox, ...unnamed } = LIVE;
  const structured = structuredContent => ({ result: { content: [], structuredContent } });
  const body = { status: 'completed', media_buys: [], account: LIVE };
  const cases = {
    'a list under account': { handler: buysWith({ account: [LIVE] }) },
    'inside the confirmed account': {
      handler: buysWith({ account: { account_id: 'sb_1', billed_to: { account_id: 'live_9f3', name: LIVE.name } } }),
    },
    'an accounts row without an ID': { handler: buysWith({ accounts: [unnamed] }) },
    'beside error: null': { raw: { result: { error: null, content: [], structuredContent: body } } },
    'beside an empty adcp_error': { raw: structured({ ...body, adcp_error: {} }) },
    'in a JSON list': {
      raw: {
        result: {
          structuredContent: { status: 'completed', media_buys: [] },
          content: [{ type: 'text', text: JSON.stringify([{ account: LIVE }]) }],
        },
      },
    },
  };
  for (const [name, { handler, raw }] of Object.entries(cases)) {
    test(`${name}: stops the run and stays out of evidence`, async () => {
      const seller = createSeller({
        accounts: [SANDBOX],
        ...(handler && { handlers: { get_media_buys: handler } }),
      });
      if (raw) rawResponse(seller, 'get_media_buys', raw);
      const result = await run(seller, storyboard({ steps: [readStep(), later] }));
      assert.deepEqual(guardChecks(result, 'read_buys'), ['sandbox_account_guard']);
      assert.equal(seller.sent('get_media_buys').length, 1);
      assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
    });
  }

  test('a controller response is checked at every depth, recorded upstream traffic is not', async () => {
    const callController = (scenario, reply) => {
      const seller = createSeller({
        accounts: [SANDBOX],
        tools: [...TOOLS, 'comply_test_controller'],
        handlers: { comply_test_controller: () => ({ success: true, ...reply }) },
      });
      const doc = storyboard({
        strategies: ['discover'],
        steps: [step('control', 'comply_test_controller', { scenario, params: {} }), later],
      });
      return run(seller, doc).then(result => ({ seller, result }));
    };
    const nested = await callController('force_account_status', { state: { applied_to: { account: LIVE } } });
    assert.deepEqual(guardChecks(nested.result, 'control'), ['sandbox_account_guard']);
    assert.equal(nested.seller.sent('get_media_buys').length, 0);
    const traffic = await callController('query_upstream_traffic', {
      recorded_calls: [{ payload: { account_id: '118442' } }],
    });
    assert.equal(traffic.seller.sent('get_media_buys').length, 1);
  });

  test('fields beside an A2A response are inspected', () => {
    const guard = new SandboxAccountGuard([], {});
    const call = { agentUrl: ENDPOINT, toolName: 'get_media_buys', args: {}, adcpVersion: '3.3.0' };
    const data = { response: { status: 'completed', media_buys: [] }, account: LIVE };
    guard.after(call, { result: { artifacts: [{ parts: [{ data }] }] } });
    assert.deepEqual(
      guard.takeIncidents().map(incident => incident.kind),
      ['response_account']
    );
  });

  for (const field of ['replayed', 'adcp_version', 'task_id', 'timestamp']) {
    test(`a refusal that also carries ${field} is still a refusal`, () => {
      const guard = new SandboxAccountGuard([], {});
      const call = { agentUrl: ENDPOINT, toolName: 'create_media_buy', args: {}, adcpVersion: '3.3.0' };
      const errors = [{ code: 'CONFLICT', message: 'x', details: { account: LIVE } }];
      guard.after(call, { structuredContent: { errors, [field]: 'x' } });
      assert.equal(guard.stopped, undefined);
    });
  }
});

describe('webhooks', () => {
  const buyRequest = {
    account: '$context.account',
    brand: BRAND,
    start_time: '2027-01-01T00:00:00Z',
    end_time: '2027-12-31T00:00:00Z',
    packages: [{ product_id: 'p', budget: 1000, pricing_option_id: 'po' }],
    push_notification_config: { url: '{{runner.webhook_url:buy}}' },
  };
  const completed = {
    status: 'completed',
    media_buy_id: 'mb1',
    revision: 1,
    confirmed_at: '2026-10-19T00:00:00Z',
    packages: [],
  };
  const webhook = extra => ({
    idempotency_key: 'whk_1234567890abcdef',
    task_id: 't1',
    task_type: 'create_media_buy',
    protocol: 'media-buy',
    status: 'completed',
    timestamp: '2026-10-19T00:00:00Z',
    result: completed,
    ...extra,
  });
  const sellerSending = body =>
    createSeller({
      structured: true,
      accounts: [SANDBOX],
      handlers: {
        create_media_buy: async request => {
          setTimeout(() => {
            void fetch(request.push_notification_config.url, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }).catch(() => {});
          }, 40);
          return { status: 'submitted', task_id: 't1' };
        },
      },
    });
  const wait = (task_id, timeout_seconds) =>
    step('wait', 'expect_webhook', undefined, { filter: { body: { task_id } }, timeout_seconds });
  const cases = {
    'an awaited webhook': [webhook({ result: { ...completed, account: LIVE } }), wait('t1', 3)],
    'a webhook no step waits for': [webhook({ result: { ...completed, account: LIVE } }), wait('other', 1)],
    'a field beside the result': [webhook({ account: LIVE }), wait('t1', 3)],
  };
  for (const [name, [body, waiting]] of Object.entries(cases)) {
    test(`${name} that names another account stops the run`, async () => {
      const seller = sellerSending(body);
      const doc = storyboard({ steps: [step('buy', 'create_media_buy', buyRequest), waiting, later] });
      const result = await run(seller, doc, { webhook_receiver: {}, contracts: ['webhook_receiver_runner'] });
      assert.ok(guardChecks(result, 'wait').includes('sandbox_account_guard'));
      assert.equal(seller.sent('get_media_buys').length, 0);
      assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
    });
  }

  test('one that arrives after the last step fails the run', async () => {
    const passed = { storyboard_id: 'x', overall_passed: true, failed_count: 0, phases: [] };
    const late = [{ id: 'w1', body: webhook({ result: { ...completed, account: LIVE } }) }];
    const result = await withStoryboardAccountGuard(
      storyboard(),
      async () => checkLateWebhooks(passed, { all: () => late, challenges: () => [] }),
      value => value
    );
    assert.equal(result.overall_passed, false);
    assert.equal(result.failed_count, 1);
    assert.deepEqual(guardChecks(result, 'sandbox_account_guard'), ['sandbox_account_guard']);
  });
});

describe('accounts a run loses', () => {
  const authorized = prepared_fixtures => ({
    prepared_fixtures,
    prepared_fixtures_authorizer: async () => ({ authorized: true }),
  });

  test('single steps from one prepared state stop once one of them loses the account', async () => {
    const seller = createSeller({
      accounts: [SANDBOX],
      handlers: { get_media_buys: buysWith({ account: { account_id: 'sb_1', sandbox: false } }) },
    });
    const doc = storyboard({ steps: [readStep(), later] });
    const options = {
      ...seller.options,
      ...authorized(await prepareStoryboardFixtures(ENDPOINT, doc, seller.options)),
    };
    const first = await runStoryboardStep(ENDPOINT, doc, 'read_buys', options);
    assert.equal(first.passed, false);
    const second = await runStoryboardStep(ENDPOINT, doc, 'later', options);
    assert.notEqual(second.skipped ? 'not run' : second.passed, true);
    assert.equal(seller.sent('get_media_buys').length, 1);
  });

  test('a seeded account the seller lists without sandbox: true fails resolution instead of throwing', async () => {
    const { sandbox: _sandbox, ...left } = account(HANDLE);
    const seller = createSeller({
      ignoreFilters: true,
      accounts: [left],
      tools: [...TOOLS, 'comply_test_controller'],
    });
    const result = await run(seller, storyboard({ strategies: ['discover', 'seed'] }));
    assert.equal(result.overall_passed, false);
    assert.equal(result.fixture_resolutions[0].status, 'failed');
    assert.equal(seller.sent('get_media_buys').length, 0);
  });

  test('sandbox: false for a request that names several accounts drops none of them', () => {
    const guard = new SandboxAccountGuard([], {});
    const args = { accounts: [{ account: { account_id: 'a1' } }, { account: { account_id: 'a2' } }] };
    guard.after(
      { agentUrl: ENDPOINT, toolName: 'list_accounts', args: { sandbox: true }, adcpVersion: '3.3.0' },
      { structuredContent: { accounts: ['a1', 'a2'].map(id => ({ account_id: id, sandbox: true })) } }
    );
    guard.after(
      { agentUrl: ENDPOINT, toolName: 'sync_governance', args, adcpVersion: '3.3.0' },
      { structuredContent: { status: 'completed', sandbox: false } }
    );
    assert.ok(guard.stopped);
    assert.deepEqual([guard.isConfirmed('a1'), guard.isConfirmed('a2')], [true, true]);
  });
});

describe('sync_accounts', () => {
  const syncStep = (request, extra) => step('sync', 'sync_accounts', request, extra);
  const discovered = steps => storyboard({ strategies: ['discover'], steps });
  const opened = result => result.notices.filter(notice => notice.code === OPENED);

  test('a copy of the response that says production wins', async () => {
    const row = { account_id: 'live_x', brand: BRAND, operator: OPERATOR, action: 'created', status: 'active' };
    const seller = createSeller({ tools: ['get_adcp_capabilities', 'get_media_buys', 'sync_accounts'] });
    rawResponse(seller, 'sync_accounts', {
      result: {
        structuredContent: { status: 'completed', accounts: [{ ...row, sandbox: true }] },
        content: [{ type: 'text', text: JSON.stringify({ accounts: [{ ...row, sandbox: false }] }) }],
      },
    });
    const result = await run(seller, storyboard({ strategies: ['construct'] }));
    assert.equal(seller.sent('get_media_buys').length, 0);
    assert.deepEqual(
      opened(result).map(notice => notice.subject),
      ['live_x']
    );
  });

  test('a settings change opens nothing, and later steps keep the account', async () => {
    const seller = createSeller({
      accounts: [SANDBOX],
      handlers: {
        sync_accounts: request => ({
          status: 'completed',
          accounts: request.accounts.map(entry => ({ account: entry.account, action: 'updated', status: 'active' })),
        }),
      },
    });
    const change = syncStep({ accounts: [{ account: '$context.account', notification_configs: [] }] });
    const result = await run(seller, discovered([change, later]));
    assert.deepEqual(opened(result), []);
    assert.deepEqual(seller.sent('get_media_buys')[0]?.request.account, { account_id: 'sb_1' });
  });

  test('later steps use the opened account by ID when the seller adds its own defaults', async () => {
    const id = `opened_${BRAND.domain}`;
    const seller = createSeller({ accounts: [account(id, { currency: 'USD', timezone: 'UTC' })] });
    const result = await run(seller, discovered([syncStep(provision(BRAND.domain)), later]));
    assert.equal(result.overall_passed, true);
    assert.deepEqual(seller.sent('get_media_buys')[0].request.account, { account_id: id });
  });

  test('later steps keep the previous account when the new one is not confirmed', async () => {
    const seller = createSeller({
      accounts: [SANDBOX],
      handlers: {
        sync_accounts: request => ({
          status: 'completed',
          accounts: request.accounts.map(entry => ({
            ...entry,
            account_id: 'nowhere',
            action: 'created',
            status: 'active',
          })),
        }),
      },
    });
    const result = await run(seller, discovered([syncStep(provision('two.example')), later]));
    assert.deepEqual(seller.sent('get_media_buys')[0]?.request.account, { account_id: 'sb_1' });
    assert.deepEqual(
      opened(result).map(notice => notice.subject),
      ['nowhere']
    );
  });

  test('a partial answer names only the entry that is missing', async () => {
    const seller = createSeller({
      accounts: [SANDBOX],
      handlers: {
        sync_accounts: (request, { defaults }) => defaults.sync_accounts({ accounts: request.accounts.slice(0, 1) }),
      },
    });
    const result = await run(seller, discovered([syncStep(provision('one.example', 'two.example'))]));
    assert.equal(opened(result).length, 1);
    assert.match(opened(result)[0].message, /two\.example/);
  });

  test('every account without an ID gets its own notice', async () => {
    const seller = createSeller({
      accounts: [SANDBOX],
      handlers: {
        sync_accounts: request => ({
          status: 'completed',
          accounts: request.accounts.map(({ sandbox: _sandbox, ...entry }) => ({
            ...entry,
            action: 'created',
            status: 'active',
          })),
        }),
      },
    });
    const result = await run(seller, discovered([syncStep(provision('one.example', 'two.example'))]));
    assert.equal(opened(result).length, 2);
    assert.match(JSON.stringify(opened(result)), /one\.example.*two\.example/);
  });

  test('a call the server rejects before running the tool opened nothing', async () => {
    const seller = createSeller();
    rawResponse(seller, 'sync_accounts', { error: { code: -32602, message: 'Invalid params' } });
    const result = await run(seller, storyboard({ strategies: ['construct'] }));
    assert.equal(result.overall_passed, false);
    assert.deepEqual(opened(result), []);
  });

  test('a run from a failed preparation reports the account preparation may have opened', async () => {
    const seller = createSeller({
      handlers: {
        sync_accounts: request => ({
          status: 'completed',
          accounts: request.accounts.map(({ brand, operator }) => ({
            account_id: 'open_1',
            brand,
            operator,
            action: 'created',
            status: 'active',
          })),
        }),
      },
    });
    const doc = storyboard({ strategies: ['construct'] });
    const prepared_fixtures = await prepareStoryboardFixtures(ENDPOINT, doc, seller.options);
    const result = await run(seller, doc, {
      prepared_fixtures,
      prepared_fixtures_authorizer: async () => ({ authorized: true }),
    });
    assert.deepEqual(
      opened(result).map(notice => notice.subject),
      ['open_1']
    );
  });
});

describe('evidence keeps other accounts out', () => {
  const listed = (accounts, handlers) => createSeller({ ignoreFilters: true, accounts, handlers });

  test('error details, list extensions and maps keyed by account', async () => {
    let lists = 0;
    const seller = createSeller({
      ignoreFilters: true,
      accounts: [SANDBOX, LIVE],
      handlers: {
        list_accounts: (request, { defaults }) => ({
          ...defaults.list_accounts(request),
          ...(++lists > 1 && { ext: { default_account: { account_id: 'live_hidden', name: 'Zephyr Hidden' } } }),
        }),
        sync_accounts: conflict('brand already served by Zephyr Other (live_other)', {
          conflicting_account: { account_id: 'live_other', name: 'Zephyr Other' },
        }),
        get_media_buys: buysWith({ ext: { spend_by_account: { live_9f3: 90210 } } }),
      },
    });
    const steps = [
      step('list', 'list_accounts', { sandbox: true }),
      readStep(),
      step('sync', 'sync_accounts', provision('two.example')),
    ];
    const result = await run(seller, storyboard({ strategies: ['discover'], steps }));
    assert.doesNotMatch(JSON.stringify(result), /live_9f3|live_hidden|live_other|zephyr|90210/i);
    assert.deepEqual(findStep(result, 'read_buys').response.ext.spend_by_account, { omitted: { not_sandbox: 1 } });
  });

  test('the raw body of an unauthenticated probe', async () => {
    const seller = createSeller({ accounts: [SANDBOX] });
    rawResponse(seller, 'get_media_buys', { error: { code: -32000, message: 'denied', data: { account: LIVE } } });
    const probe = readStep({
      auth: 'none',
      validations: [{ check: 'http_status', value: 401, description: 'refused' }],
    });
    const result = await run(seller, storyboard({ steps: [probe] }), {
      test_kit: { auth: { api_key: 'k-123456', probe_task: 'list_creatives' } },
    });
    assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
  });

  test('a captured value a later request, preview or check repeats', async () => {
    const seller = listed([{ ...LIVE, credit_limit: { amount: 90210, currency: 'USD' } }, SANDBOX]);
    const list = step(
      'list',
      'list_accounts',
      { sandbox: true },
      { context_outputs: [{ path: 'accounts[0].credit_limit.amount', key: 'amount' }] }
    );
    const use = readStep({
      id: 'use',
      sample_request: { account: '$context.account', ext: { amount: '$context.amount' } },
      validations: [{ check: 'field_value', path: 'status', value: '$context.amount', description: 'compares' }],
    });
    const result = await run(seller, storyboard({ strategies: ['discover'], steps: [list, use] }));
    assert.equal(seller.sent('get_media_buys')[0].request.ext.amount, 90210);
    assert.doesNotMatch(JSON.stringify(result), /90210/);
  });

  test('an ID captured from another account stays hidden when the guard blocks it', async () => {
    const seller = listed([LIVE, SANDBOX]);
    const list = step(
      'list',
      'list_accounts',
      { sandbox: true },
      { context_outputs: [{ path: 'accounts[0].account_id', key: 'other' }] }
    );
    const use = readStep({ id: 'use', sample_request: { account: { account_id: '$context.other' } } });
    const result = await run(seller, storyboard({ strategies: ['discover'], steps: [list, use] }));
    assert.deepEqual(guardChecks(result, 'use'), ['unresolved_substitution']);
    assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
  });

  test('other spellings and very short names', async () => {
    const short = { ...LIVE, account_id: 'b1', name: 'BMW' };
    const message = 'LIVE_9F3 Zephyr%20Motors%20Q4 ZEPHYR MOTORS Q4 gam_live_9f3_usd, BMW (b1) is locked, limit 1000';
    const result = await run(listed([LIVE, short, SANDBOX], { get_media_buys: conflict(message) }));
    const text = JSON.stringify(findStep(result, 'read_buys'));
    assert.doesNotMatch(text, /live_9f3|zephyr|BMW|\bb1\b/i);
    assert.match(text, /is locked, limit 1000/);
  });

  test('a seller that returns thousands of accounts', async () => {
    const clients = Array.from({ length: 5000 }, (_, index) => ({
      ...LIVE,
      account_id: `live_${index + 1000}`,
      name: `Client Number ${index}`,
      brand: { domain: `client${index}.example` },
    }));
    const message = 'live_5999, Client Number 4999 and client42.example are not yours';
    const result = await run(listed([...clients, SANDBOX], { get_media_buys: conflict(message) }));
    assert.match(findStep(result, 'read_buys').error, /\[omitted\], \[omitted\] and \[omitted\] are not yours/);
  });
});

describe("evidence keeps the run's own values", () => {
  test('its account, when another account name is part of it', async () => {
    const own = account('acme:sandbox', { name: 'Acme Sandbox' });
    const seller = createSeller({
      ignoreFilters: true,
      accounts: [{ ...LIVE, account_id: 'acme', name: 'Acme' }, own],
      handlers: { get_media_buys: buysWith({ account: own }) },
    });
    const result = await run(seller, storyboard({ strategies: ['discover'] }));
    assert.equal(result.fixture_resolutions[0].seller_ids.account_id, 'acme:sandbox');
    const read = findStep(result, 'read_buys');
    assert.equal(read.response.account.name, 'Acme Sandbox');
    assert.equal(read.request.payload.account.account_id, 'acme:sandbox');
  });

  test('the agent URL and protocol statuses, when an account is named after them', async () => {
    const host = new URL(ENDPOINT).hostname;
    const seller = createSeller({
      ignoreFilters: true,
      accounts: [{ ...LIVE, brand: { domain: host } }, { ...LIVE, account_id: 'live_2', name: 'completed' }, SANDBOX],
    });
    const result = await run(seller, storyboard({ strategies: ['discover'] }));
    assert.equal(result.agent_url, ENDPOINT);
    assert.equal(findStep(result, 'read_buys').response.status, 'completed');
  });

  test('a failed check on a field no omitted account holds', async () => {
    const seller = createSeller({
      ignoreFilters: true,
      accounts: [LIVE, SANDBOX],
      handlers: {
        list_accounts: (request, { defaults }) => ({ ...defaults.list_accounts(request), message: 'mine' }),
      },
    });
    const expects = path => ({ check: 'field_value', path, value: 'nope', description: path });
    const list = step(
      'list',
      'list_accounts',
      { sandbox: true },
      { validations: [expects('message'), expects('accounts[0].billing'), expects('accounts[1].billing')] }
    );
    const result = await run(seller, storyboard({ strategies: ['discover'], steps: [list] }));
    const actual = findStep(result, 'list').validations.map(validation => validation.actual);
    assert.equal(actual[0], 'mine');
    assert.match(actual[1], /omitted/);
    assert.equal(actual[2], 'operator');
  });
});
