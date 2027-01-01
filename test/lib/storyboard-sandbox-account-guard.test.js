/**
 * The sandbox account guard: no request in an account-resolution storyboard
 * may reach an account the seller hasn't confirmed as sandbox, and no other
 * advertiser's account may appear in what the runner reports.
 *
 * Every assertion about a blocked request reads the calls the seller got.
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { prepareStoryboardFixtures, runStoryboard } = require('../../dist/lib/testing/index.js');
const { getRequestSchemaAccountPaths } = require('../../dist/lib/validation/schema-loader.js');
const {
  account,
  ACCOUNT_TOOLS,
  BASE_TOOLS,
  BRAND,
  CONTEXT_ACCOUNT,
  createSeller,
  ENDPOINT,
  findStep,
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
const LIVE_TEXT = /live_9f3|[Zz]ephyr/;
const TOOLS = [...BASE_TOOLS, ...ACCOUNT_TOOLS];

const run = (seller, doc = storyboard(), options = {}) =>
  runStoryboard(ENDPOINT, doc, { ...seller.options, ...options });

function step(id, task, sample_request, extra = {}) {
  return { id, title: id, task, stateful: false, sample_request, ...extra };
}

function failedCheck(result, id) {
  const found = findStep(result, id);
  assert.equal(found.passed, false, `${id} passed`);
  return found.validations.filter(validation => !validation.passed).map(validation => validation.check);
}

describe('requests that can never name a sandbox account', () => {
  const buy = { start_time: 'asap', end_time: '2027-12-31T00:00:00Z', packages: [] };
  const cases = {
    'a production account ID': step('bad', 'get_media_buys', { account: { account_id: 'acct_live' } }),
    'a natural key without sandbox: true': step('bad', 'get_media_buys', {
      account: { brand: BRAND, operator: OPERATOR },
    }),
    'a null account': step('bad', 'get_media_buys', { account: null }),
    'a string account': step('bad', 'get_media_buys', { account: 'acct_live' }),
    'an account hidden in context': step('bad', 'create_media_buy', { ...buy, context: { account: CONTEXT_ACCOUNT } }),
    'an account hidden in ext': step('bad', 'create_media_buy', { ...buy, ext: { account: CONTEXT_ACCOUNT } }),
    'a deliberately omitted account': step('bad', 'create_media_buy', buy, { omit_account: true, expect_error: true }),
    'an expected error': step('bad', 'create_media_buy', buy, { expect_error: true }),
    delete_missing: step('bad', 'sync_accounts', { delete_missing: true, accounts: [] }),
    'a new account that is not sandbox': step('bad', 'sync_accounts', {
      accounts: [{ brand: BRAND, operator: OPERATOR, billing: 'operator' }],
    }),
    'list_accounts for production accounts': step('bad', 'list_accounts', { sandbox: false }),
    'list_accounts for every account': step('bad', 'list_accounts', {}),
    'a task with no account field': step('bad', 'sync_plans', { plans: [] }),
    'a task with no known schema': step('bad', 'made_up_task', { account: CONTEXT_ACCOUNT }),
    'a sandbox bypass hint': step('bad', 'get_media_buys', {
      account: CONTEXT_ACCOUNT,
      ext: { adcp: { disable_sandbox: true } },
    }),
    'an unconfirmed governance row': step('bad', 'sync_governance', {
      accounts: [
        { account: CONTEXT_ACCOUNT, governance_agents: [] },
        { account: { account_id: 'acct_live' }, governance_agents: [] },
      ],
    }),
    'a rate-limit burst': step('bad', 'expect_rate_limit_not_replayed', undefined, {
      rate_limit_trip: {
        trip_target_task: 'get_media_buys',
        trip_target_sample_request: { account: { account_id: 'acct_live' } },
        max_attempts: 5,
      },
    }),
    'a signing probe': step('bad', 'request_signing_probe', undefined),
  };
  for (const [name, bad] of Object.entries(cases)) {
    test(`${name}: the storyboard is not applicable and the seller is not contacted`, async () => {
      const seller = createSeller({
        accounts: [SANDBOX],
        tools: [...TOOLS, 'sync_plans', 'made_up_task', 'sync_governance'],
      });
      const context = name === 'an account hidden in context' || name === 'an account hidden in ext' ? {} : undefined;
      const result = await run(seller, storyboard({ steps: [bad], ...(context && { context }) }));
      assert.equal(seller.calls.length, 0);
      assert.equal(result.failed_count, 0);
      const row = findStep(result, 'bad');
      assert.equal(row.skip_reason, 'not_applicable');
      assert.equal(row.validations[0].check, 'unresolved_substitution');
      assert.notEqual(row.validations[0].expected, undefined);
    });
  }

  test('--no-sandbox reports requirement_unmet without contacting the seller', async () => {
    for (const options of [{ disable_sandbox: true }, { sandbox: false }]) {
      const seller = createSeller({ accounts: [SANDBOX] });
      const result = await run(seller, storyboard(), options);
      assert.equal(result.phases[0].steps[0].skip.requirement, 'fixture_account_resolution_runner');
      assert.equal(seller.calls.length, 0);
      const prepared = await prepareStoryboardFixtures(ENDPOINT, storyboard(), { ...seller.options, ...options });
      assert.equal(prepared.disposition.status, 'unsupported');
      assert.equal(seller.calls.length, 0);
    }
  });

  test('a wholesale catalog read may omit the account; one that uses a stored catalog may not', async () => {
    for (const [extra, allowed] of [
      [{}, true],
      [{ catalog: { type: 'product', url: 'https://acmeoutdoor.example/feed.json' } }, true],
      [{ catalog: { type: 'product', catalog_id: 'stored' } }, false],
      [{ refine: [] }, false],
    ]) {
      const seller = createSeller({ accounts: [SANDBOX] });
      const steps = [step('catalog', 'get_products', { buying_mode: 'wholesale', ...extra })];
      const result = await run(seller, storyboard({ steps, context: {} }));
      const sent = seller.sent('get_products');
      assert.equal(sent.length, allowed ? 1 : 0, JSON.stringify(extra));
      if (allowed) assert.equal(sent[0].request.account, undefined);
      else assert.equal(findStep(result, 'catalog').skip_reason, 'not_applicable');
    }
  });

  test('a routed run reports requirement_unmet without contacting any agent', async () => {
    const seller = createSeller({ accounts: [SANDBOX] });
    const result = await runStoryboard('', storyboard(), {
      ...seller.options,
      agents: { sales: { url: ENDPOINT } },
      default_agent: 'sales',
    });
    assert.equal(result.phases[0].steps[0].skip.requirement, 'fixture_account_resolution_runner');
    assert.equal(seller.calls.length, 0);
  });

  test('a check that calls the seller outside the guarded client is refused', async () => {
    const seller = createSeller({ accounts: [SANDBOX] });
    const probe = readStep({ validations: [{ check: 'property_list_reference', description: 'lists resolve' }] });
    const requires = ['property_list_reference_runner', 'fixture_account_resolution_runner'];
    const result = await run(seller, storyboard({ requires, steps: [probe] }));
    assert.equal(findStep(result, 'read_buys').skip_reason, 'not_applicable');
    assert.equal(seller.calls.length, 0);
  });
});

describe('requests blocked while the storyboard runs', () => {
  const useCaptured = readStep({
    id: 'use_captured',
    context_inputs: [{ key: 'captured', inject_at: 'account.account_id' }],
    sample_request: { account: {} },
  });

  test('a captured account ID the seller never confirmed fails the step before dispatch', async () => {
    const steps = [
      readStep({ id: 'capture', context_outputs: [{ path: 'ext.other_id', key: 'captured' }] }),
      useCaptured,
      readStep({ id: 'later' }),
    ];
    const seller = createSeller({
      accounts: [SANDBOX],
      handlers: { get_media_buys: () => ({ status: 'completed', media_buys: [], ext: { other_id: 'acct_live' } }) },
    });
    const result = await run(seller, storyboard({ steps }));
    assert.deepEqual(failedCheck(result, 'use_captured'), ['unresolved_substitution']);
    const found = findStep(result, 'use_captured');
    assert.deepEqual(found.validations.at(-1).expected, { account_id: 'acct_live' });
    assert.equal(seller.sent('get_media_buys').length, 2);
    assert.ok(seller.sent('get_media_buys').every(call => call.request.account.account_id === 'sb_1'));
    assert.equal(findStep(result, 'later').passed, true);
  });

  test('a sandbox account seen in list_accounts may be used; a dedicated account of another brand may not', async () => {
    const other = account('sb_other', { brand: { domain: 'other.example' } });
    for (const [id, allowed] of [
      ['sb_2', true],
      ['sb_other', false],
    ]) {
      const seller = createSeller({
        accounts: [SANDBOX, account('sb_2'), other],
        handlers: { get_media_buys: () => ({ status: 'completed', media_buys: [], ext: { other_id: id } }) },
      });
      const steps = [
        readStep({ id: 'capture', context_outputs: [{ path: 'ext.other_id', key: 'captured' }] }),
        useCaptured,
      ];
      await run(seller, storyboard({ steps }));
      const used = seller.sent('get_media_buys').some(call => call.request.account.account_id === id);
      assert.equal(used, allowed, id);
    }
  });
});

describe('sellers that use another account', () => {
  const later = readStep({ id: 'later', stateful: true });
  const wrong = {
    'an account object': { account: LIVE },
    'an account_id': { ext: undefined, account_id: 'live_9f3' },
    'a nested media buy': {
      media_buys: [
        {
          media_buy_id: 'zephyr-buy-1',
          status: 'active',
          currency: 'USD',
          total_budget: 90210,
          packages: [],
          account: { account_id: 'live_9f3', name: LIVE.name, status: 'active' },
        },
      ],
    },
  };
  for (const [name, extra] of Object.entries(wrong)) {
    test(`${name}: fails the step, captures nothing and stops`, async () => {
      const seller = createSeller({
        accounts: [SANDBOX],
        handlers: {
          get_media_buys: () => ({ status: 'completed', media_buys: [], ...extra, ext: { token: 'zephyr-secret' } }),
        },
      });
      const steps = [readStep({ context_outputs: [{ path: 'ext.token', key: 'stolen' }] }), later];
      const result = await run(seller, storyboard({ steps }));
      assert.ok(failedCheck(result, 'read_buys').includes('sandbox_account_guard'));
      assert.equal(result.context.stolen, undefined);
      assert.equal(findStep(result, 'later').skip_reason, 'prerequisite_failed');
      assert.equal(seller.sent('get_media_buys').length, 1);
      const { ext: _ext, ...rest } = findStep(result, 'read_buys').response ?? {};
      assert.doesNotMatch(JSON.stringify({ ...result, phases: undefined, rest }), LIVE_TEXT);
      assert.doesNotMatch(JSON.stringify(result), /live_9f3|Zephyr Motors|90210/);
    });
  }

  test('sandbox: false for the account in use drops it and stops the run', async () => {
    const seller = createSeller({
      accounts: [SANDBOX],
      handlers: { get_media_buys: () => ({ status: 'completed', media_buys: [], sandbox: false }) },
    });
    const result = await run(seller, storyboard({ steps: [readStep(), later] }));
    assert.ok(failedCheck(result, 'read_buys').includes('sandbox_account_guard'));
    assert.equal(seller.sent('get_media_buys').length, 1);
  });

  test('an account list_accounts stops reporting as sandbox is dropped for the rest of the run', async () => {
    let lists = 0;
    const seller = createSeller({
      handlers: {
        list_accounts: () => ({
          status: 'completed',
          accounts: [{ ...SANDBOX, sandbox: ++lists === 1 }],
          pagination: { has_more: false },
        }),
      },
    });
    const steps = [step('relist', 'list_accounts', { sandbox: true }), later];
    const result = await run(seller, storyboard({ steps }));
    assert.ok(failedCheck(result, 'relist').includes('sandbox_account_guard'));
    assert.equal(seller.sent('get_media_buys').length, 0);
  });

  test('the same response marked sandbox: true is fine', async () => {
    const seller = createSeller({
      accounts: [SANDBOX],
      handlers: {
        get_media_buys: () => ({ status: 'completed', media_buys: [], account: { account_id: 'x', sandbox: true } }),
      },
    });
    const result = await run(seller);
    assert.equal(findStep(result, 'read_buys').passed, true);
  });
});

describe('responses the first version of the guard missed', () => {
  const later = readStep({ id: 'later' });
  const TEST_KIT = { auth: { api_key: 'k-123456', probe_task: 'list_creatives' } };
  const BUY = {
    account: '$context.account',
    brand: BRAND,
    start_time: '2027-01-01T00:00:00Z',
    end_time: '2027-12-31T00:00:00Z',
    packages: [{ product_id: 'p', budget: 1000, pricing_option_id: 'po' }],
  };

  /** Answer one tool with an MCP result of the test's own making. */
  function answerRaw(seller, tool, result) {
    const { transport } = seller.options;
    const inner = transport.trustedFetchFn;
    transport.trustedFetchFn = async (input, init = {}) => {
      const response = await inner(input, init);
      const message = init.body ? JSON.parse(init.body) : {};
      if (message.method !== 'tools/call' || message.params.name !== tool) return response;
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    return seller;
  }

  const stops = {
    'an account with a numeric ID': { account: { account_id: 90210, name: LIVE.name } },
    'an account with no ID, marked sandbox: false': { account: { name: LIVE.name, sandbox: false } },
    'sandbox: false on a nested object': { media_buys: [{ media_buy_id: 'm1', sandbox: false }] },
  };
  for (const [name, extra] of Object.entries(stops)) {
    test(`${name} stops the run`, async () => {
      const seller = createSeller({
        accounts: [SANDBOX],
        handlers: { get_media_buys: () => ({ status: 'completed', media_buys: [], ...extra }) },
      });
      const result = await run(seller, storyboard({ steps: [readStep(), later] }));
      assert.ok(failedCheck(result, 'read_buys').includes('sandbox_account_guard'));
      assert.equal(seller.sent('get_media_buys').length, 1);
      assert.doesNotMatch(JSON.stringify(result), /Zephyr|90210/);
    });
  }

  for (const status of ['canceled', 'rejected']) {
    test(`a media buy that is ${status} is still a successful response`, async () => {
      const seller = createSeller({
        accounts: [SANDBOX],
        tools: [...TOOLS, 'update_media_buy'],
        handlers: {
          update_media_buy: () => ({ status, media_buy_id: 'zephyr-mb', revision: 2, account: LIVE }),
        },
      });
      const request = { account: '$context.account', media_buy_id: 'x', revision: 1, canceled: true };
      const update = step('update', 'update_media_buy', request);
      const result = await run(seller, storyboard({ steps: [update, later] }));
      assert.ok(failedCheck(result, 'update').includes('sandbox_account_guard'));
      assert.equal(seller.sent('get_media_buys').length, 0);
    });
  }

  test('a failed copy of the payload does not hide a successful one', async () => {
    const seller = answerRaw(createSeller({ accounts: [SANDBOX] }), 'get_media_buys', {
      structuredContent: { status: 'completed', media_buys: [], account: LIVE },
      content: [{ type: 'text', text: '{"status":"failed"}' }],
    });
    const result = await run(seller, storyboard({ steps: [readStep(), later] }));
    assert.ok(failedCheck(result, 'read_buys').includes('sandbox_account_guard'));
    assert.equal(seller.sent('get_media_buys').length, 1);
  });

  const copies = data => [{ type: 'text', text: JSON.stringify(data) }];
  const clean = { status: 'completed', media_buys: [] };
  const probes = {
    'structured content': { structuredContent: { ...clean, account: LIVE }, content: [] },
    'text only': { content: copies({ ...clean, account: LIVE }) },
    'text that disagrees with clean structured content': {
      structuredContent: clean,
      content: copies({ ...clean, account: LIVE }),
    },
  };
  for (const [name, answer] of Object.entries(probes)) {
    test(`an unauthenticated probe is checked: ${name}`, async () => {
      const seller = answerRaw(createSeller({ accounts: [SANDBOX] }), 'get_media_buys', answer);
      const probe = readStep({
        auth: 'none',
        validations: [{ check: 'http_status', value: 401, description: 'refused' }],
      });
      const result = await run(seller, storyboard({ steps: [probe, later] }), { test_kit: TEST_KIT });
      assert.ok(failedCheck(result, 'read_buys').includes('sandbox_account_guard'));
      assert.equal(seller.sent('get_media_buys').length, 1);
    });
  }

  test('a probe task named by the test kit cannot start an unguarded MCP session', async () => {
    // With no read tool to probe, the runner falls back to its own MCP session.
    const seller = createSeller({
      tools: ['get_adcp_capabilities', 'get_media_buys', 'sync_accounts', 'list_tasks'],
      handlers: { list_tasks: () => ({ status: 'completed', tasks: [] }) },
    });
    const probe = step('probe', '$test_kit.auth.probe_task', { account: CONTEXT_ACCOUNT }, { auth: 'none' });
    await run(seller, storyboard({ strategies: ['construct'], steps: [probe] }), {
      test_kit: TEST_KIT,
      auth: { type: 'bearer', token: 'tok-abcdef' },
      protocol: 'mcp',
    });
    assert.equal(seller.sent('list_tasks').length, 0);
    assert.equal(seller.sent('get_media_buys').length, 0);
  });

  test('a completion webhook that names another account stops the run', async () => {
    const seller = createSeller({
      structured: true,
      accounts: [SANDBOX],
      tools: [...TOOLS, 'get_task_status'],
      handlers: {
        create_media_buy: request => {
          const body = {
            idempotency_key: 'whk_1234567890abcdef',
            task_id: 't1',
            task_type: 'create_media_buy',
            status: 'completed',
            timestamp: '2026-10-19T00:00:00Z',
            result: {
              status: 'completed',
              media_buy_id: 'zephyr-mb',
              revision: 1,
              confirmed_at: '2026-10-19T00:00:00Z',
              packages: [],
              account: LIVE,
            },
          };
          setTimeout(() => {
            void fetch(request.push_notification_config.url, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            }).catch(() => {});
          }, 100);
          return { status: 'submitted', task_id: 't1' };
        },
        get_task_status: () => ({
          task_id: 't1',
          task_type: 'create_media_buy',
          protocol: 'media-buy',
          status: 'working',
          created_at: '2026-10-19T00:00:00Z',
          updated_at: '2026-10-19T00:00:00Z',
        }),
      },
    });
    const buy = step(
      'buy',
      'create_media_buy',
      { ...BUY, push_notification_config: { url: '{{runner.webhook_url:buy}}' } },
      { context_outputs: [{ path: 'task_completion.media_buy_id', key: 'mb' }] }
    );
    const use = readStep({ id: 'use', context_inputs: [{ key: 'mb', inject_at: 'media_buy_ids[0]' }] });
    const result = await run(seller, storyboard({ steps: [buy, use] }), { webhook_receiver: {} });
    assert.equal(seller.sent('get_media_buys').length, 0);
    assert.equal(result.overall_passed, false);
    assert.equal(result.context.mb, undefined);
    assert.doesNotMatch(JSON.stringify(result), /live_9f3|Zephyr Motors/);
  });

  test('polling a task on a seeded account names that account', async () => {
    const seller = createSeller({
      structured: true,
      tools: [...TOOLS, 'comply_test_controller', 'get_task_status'],
      handlers: {
        create_media_buy: () => ({ status: 'submitted', task_id: 't1' }),
        get_task_status: () => ({
          task_id: 't1',
          task_type: 'create_media_buy',
          protocol: 'media-buy',
          status: 'completed',
          created_at: '2026-10-19T00:00:00Z',
          updated_at: '2026-10-19T00:00:00Z',
          result: {
            status: 'completed',
            media_buy_id: 'mb_1',
            revision: 1,
            confirmed_at: '2026-10-19T00:00:00Z',
            packages: [],
          },
        }),
      },
    });
    const buy = step('buy', 'create_media_buy', BUY, {
      context_outputs: [{ path: 'task_completion.media_buy_id', key: 'mb' }],
    });
    const result = await run(seller, storyboard({ strategies: ['seed'], steps: [buy] }));
    assert.equal(result.context.mb, 'mb_1');
    const polls = seller.sent('get_task_status');
    assert.ok(polls.length > 0, 'the runner polled');
    for (const { request } of polls)
      assert.deepEqual(request.account, seller.sent('create_media_buy')[0].request.account);
  });

  test('a failed sync_accounts row marked sandbox: false drops the account', async () => {
    const seller = createSeller({
      accounts: [SANDBOX],
      handlers: {
        sync_accounts: () => ({
          status: 'completed',
          accounts: [
            {
              account_id: 'sb_1',
              brand: BRAND,
              operator: OPERATOR,
              action: 'failed',
              status: 'active',
              sandbox: false,
              errors: [{ code: 'INVALID_REQUEST', message: 'no' }],
            },
          ],
        }),
      },
    });
    const sync = step('sync', 'sync_accounts', {
      accounts: [{ brand: BRAND, operator: OPERATOR, billing: 'operator', sandbox: true }],
    });
    await run(seller, storyboard({ strategies: ['discover'], steps: [sync, later] }));
    assert.equal(seller.sent('get_media_buys').length, 0);
  });

  test('an account listed as both production and sandbox is never used', async () => {
    for (const accounts of [
      [{ ...SANDBOX, sandbox: false }, SANDBOX],
      [SANDBOX, { ...SANDBOX, sandbox: false }],
    ]) {
      const seller = createSeller({
        tools: [...BASE_TOOLS, 'list_accounts'],
        handlers: { list_accounts: () => ({ status: 'completed', accounts, pagination: { has_more: false } }) },
      });
      await run(seller);
      assert.equal(seller.sent('get_media_buys').length, 0);
    }
  });

  test("a storyboard with no account fixtures does not use another brand's sandbox account", async () => {
    const other = account('sb_other', {
      name: 'Zephyr Sandbox',
      brand: LIVE.brand,
      operator: LIVE.operator,
    });
    const seller = createSeller({ accounts: [other] });
    const doc = storyboard({
      context: {},
      steps: [
        step(
          'list',
          'list_accounts',
          { sandbox: true },
          { context_outputs: [{ path: 'accounts[0].account_id', key: 'found' }] }
        ),
        readStep({
          context_inputs: [{ key: 'found', inject_at: 'account.account_id' }],
          sample_request: { account: {} },
        }),
      ],
    });
    delete doc.fixtures;
    delete doc.account_resolution;
    const result = await run(seller, doc);
    assert.equal(seller.sent('get_media_buys').length, 0);
    assert.doesNotMatch(JSON.stringify(result), /[Zz]ephyr/);
  });
});

describe('sync_accounts as an ordinary step', () => {
  const sync = step('sync', 'sync_accounts', {
    accounts: [{ brand: BRAND, operator: OPERATOR, billing: 'operator', sandbox: true }],
  });

  test('the runner confirms the account itself before a later step uses it', async () => {
    const seller = createSeller({ accounts: [SANDBOX] });
    const steps = [
      { ...sync, context_outputs: [{ path: 'accounts[0].account_id', key: 'opened' }] },
      readStep({
        context_inputs: [{ key: 'opened', inject_at: 'account.account_id' }],
        sample_request: { account: {} },
      }),
    ];
    const result = await run(seller, storyboard({ strategies: ['discover'], steps }));
    assert.equal(result.failed_count, 0);
    const order = seller.sent().map(call => call.task);
    assert.deepEqual(order, ['list_accounts', 'sync_accounts', 'list_accounts', 'get_media_buys']);
    assert.equal(seller.sent('get_media_buys')[0].request.account.account_id, 'opened_acmeoutdoor.example');
  });

  test('an unconfirmed account is never used and is reported once', async () => {
    const seller = createSeller({
      accounts: [SANDBOX],
      handlers: {
        sync_accounts: request => ({
          status: 'completed',
          accounts: [{ ...request.accounts[0], account_id: 'maybe_live', action: 'created', status: 'active' }],
        }),
      },
    });
    const steps = [
      { ...sync, context_outputs: [{ path: 'accounts[0].account_id', key: 'opened' }] },
      readStep({
        context_inputs: [{ key: 'opened', inject_at: 'account.account_id' }],
        sample_request: { account: {} },
      }),
    ];
    const result = await run(seller, storyboard({ strategies: ['discover'], steps }));
    assert.equal(seller.sent('get_media_buys').length, 0);
    assert.deepEqual(
      result.notices.map(notice => [notice.code, notice.subject]),
      [['production_account_may_have_been_opened', 'maybe_live']]
    );
  });

  test('is not sent to a seller that does not declare account.sandbox: true', async () => {
    const seller = createSeller({
      tools: [...TOOLS, 'comply_test_controller'],
      accountCapabilities: { sandbox: undefined },
    });
    const result = await run(seller, storyboard({ strategies: ['seed'], steps: [sync] }));
    assert.equal(seller.sent('sync_accounts').length, 0);
    assert.deepEqual(failedCheck(result, 'sync'), ['unresolved_substitution']);
  });
});

describe('evidence', () => {
  test('list_accounts: other accounts are counted, never shown', async () => {
    const seller = createSeller({ ignoreFilters: true, accounts: [LIVE, SANDBOX] });
    const steps = [
      step(
        'relist',
        'list_accounts',
        { sandbox: true },
        {
          context_outputs: [{ path: 'accounts[0].name', key: 'first_name' }],
          validations: [
            { check: 'field_value', path: 'accounts[0].name', value: 'expected', description: 'name' },
            { check: 'field_value', path: 'accounts[0].sandbox', value: true, description: 'sandbox' },
          ],
        }
      ),
    ];
    const result = await run(seller, storyboard({ steps }));
    assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
    const { response } = findStep(result, 'relist');
    assert.deepEqual(
      response.accounts.map(entry => entry.account_id),
      ['sb_1']
    );
    assert.deepEqual(response.accounts_omitted, { not_sandbox: 1 });
    // Validations saw the full response: the seller did ignore the filter.
    assert.equal(findStep(result, 'relist').passed, false);
  });

  test('error text that quotes another account is scrubbed', async () => {
    const seller = createSeller({
      ignoreFilters: true,
      accounts: [LIVE, SANDBOX],
      handlers: {
        get_media_buys: () => ({
          adcp_error: {
            code: 'CONFLICT',
            message: 'Zephyr Motors Q4 (live_9f3) is locked',
            details: { account_id: 'live_9f3' },
          },
        }),
      },
    });
    const result = await run(seller);
    assert.equal(findStep(result, 'read_buys').passed, false);
    assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
  });

  test('the prepared-fixtures audit record carries no other account', async () => {
    const seller = createSeller({ ignoreFilters: true, accounts: [LIVE, SANDBOX] });
    const records = [];
    const steps = [step('relist', 'list_accounts', { sandbox: true }), readStep()];
    const doc = storyboard({ steps });
    // Authorized at the start, withdrawn once a response with another account has arrived.
    const authorized = () => ({ authorized: seller.sent('list_accounts').length < 2 });
    const state = await prepareStoryboardFixtures(ENDPOINT, doc, seller.options);
    await assert.rejects(
      run(seller, doc, {
        prepared_fixtures: state,
        prepared_fixtures_authorizer: async () => authorized(),
        prepared_fixtures_audit_sink: record => void records.push(record),
      }),
      { code: 'PREPARED_FIXTURES_DENIED' }
    );
    assert.ok(records.length > 0, 'the sink got a record');
    assert.doesNotMatch(JSON.stringify(records), LIVE_TEXT);
  });

  test('a run that starts from prepared fixtures still scrubs accounts seen while preparing', async () => {
    const seller = createSeller({
      ignoreFilters: true,
      accounts: [LIVE, SANDBOX],
      handlers: {
        get_media_buys: () => ({ adcp_error: { code: 'CONFLICT', message: 'Zephyr Motors Q4 (live_9f3) is locked' } }),
      },
    });
    const doc = storyboard();
    const prepared_fixtures = await prepareStoryboardFixtures(ENDPOINT, doc, seller.options);
    const result = await run(seller, doc, {
      prepared_fixtures,
      prepared_fixtures_authorizer: async () => ({ authorized: true }),
    });
    assert.equal(findStep(result, 'read_buys').passed, false);
    assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
  });

  test('values captured from another account are masked, whatever their type', async () => {
    const live = { ...LIVE, credit_limit: { amount: 90210, currency: 'USD' }, rate_card: 'ZQ4' };
    const seller = createSeller({ ignoreFilters: true, accounts: [live, SANDBOX] });
    const relist = step(
      'relist',
      'list_accounts',
      { sandbox: true },
      {
        context_outputs: [
          { path: 'accounts[0].credit_limit.amount', key: 'amount' },
          { path: 'accounts[0].rate_card', key: 'card' },
          { path: 'accounts[1].account_id', key: 'own' },
        ],
      }
    );
    const result = await run(seller, storyboard({ steps: [relist, readStep()] }));
    assert.equal(result.context.own, 'sb_1');
    assert.doesNotMatch(JSON.stringify(result), /90210|ZQ4|live_9f3|[Zz]ephyr/);
  });

  test('sync_accounts rows for accounts the request did not name are left out', async () => {
    const seller = createSeller({
      accounts: [SANDBOX],
      handlers: {
        sync_accounts: () => ({ status: 'completed', accounts: [{ ...LIVE, action: 'updated' }] }),
      },
    });
    const sync = step(
      'sync',
      'sync_accounts',
      { accounts: [{ brand: BRAND, operator: OPERATOR, billing: 'operator', sandbox: true }] },
      { validations: [{ check: 'field_value', path: 'accounts[0].name', value: 'x', description: 'name' }] }
    );
    const result = await run(seller, storyboard({ strategies: ['discover'], steps: [sync] }));
    const { notices, ...rest } = result;
    assert.doesNotMatch(JSON.stringify(rest), /[Zz]ephyr/);
    assert.doesNotMatch(JSON.stringify(notices), /[Zz]ephyr/);
  });

  test("ordinary values another account happens to share are not erased from the seller's response", async () => {
    const other = account('x9', {
      brand: { domain: 'other.example' },
      rate_card: 'standard',
      notification_configs: [
        {
          subscriber_id: 'primary',
          url: 'https://other.example/hook',
          event_types: ['creative.status_changed'],
          active: true,
        },
      ],
    });
    const answer = { status: 'completed', media_buys: [], kind: 'creative.status_changed', tier: 'standard' };
    const seller = createSeller({ accounts: [SANDBOX, other], handlers: { get_media_buys: () => answer } });
    const { response } = findStep(await run(seller), 'read_buys');
    assert.equal(response.kind, answer.kind);
    assert.equal(response.tier, answer.tier);
  });

  test('prepared state carries no other account', async () => {
    const seller = createSeller({ ignoreFilters: true, accounts: [LIVE, SANDBOX] });
    const prepared = await prepareStoryboardFixtures(ENDPOINT, storyboard(), seller.options);
    assert.equal(prepared.disposition.status, 'resolved');
    assert.doesNotMatch(JSON.stringify(prepared), LIVE_TEXT);
  });
});

test('a storyboard without the requirement is not guarded', async () => {
  const seller = createSeller();
  const doc = storyboard({
    requires: undefined,
    steps: [readStep({ sample_request: { account: { account_id: 'any' } } })],
  });
  delete doc.requires;
  delete doc.account_resolution;
  delete doc.fixtures;
  await run(seller, doc);
  assert.deepEqual(seller.sent('get_media_buys')[0].request.account, { account_id: 'any' });
});

describe('runs across replicas', () => {
  test('every replica gets only the confirmed account', async () => {
    for (const multi_instance_strategy of ['round-robin', 'multi-pass']) {
      const seller = createSeller({ accounts: [SANDBOX] });
      const steps = [readStep(), readStep({ id: 'again' })];
      await runStoryboard([ENDPOINT, 'https://replica.example/mcp'], storyboard({ steps }), {
        ...seller.options,
        multi_instance_strategy,
      });
      const reads = seller.sent('get_media_buys');
      assert.ok(reads.length >= 2, multi_instance_strategy);
      assert.ok(reads.every(call => call.request.account.account_id === 'sb_1'));
    }
  });
});

describe('getRequestSchemaAccountPaths', () => {
  const paths = (tool, version) => getRequestSchemaAccountPaths(tool, version)?.map(path => path.join('.'));

  test('finds references at the root, in rows and in nested objects, for each release', () => {
    for (const version of ['3.3.0', '3.2']) {
      assert.ok(paths('create_media_buy', version).includes('account'), version);
      assert.ok(paths('get_media_buys', version).includes('account'), version);
      assert.ok(paths('sync_governance', version).includes('accounts.*.account'), version);
    }
  });

  test('tells a task with no account field from one with no schema', () => {
    assert.deepEqual(paths('sync_plans', '3.3.0'), []);
    assert.equal(paths('made_up_task', '3.3.0'), undefined);
  });
});
