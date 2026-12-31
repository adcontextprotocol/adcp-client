/**
 * Cases the sixth review of the sandbox account guard found: evidence that
 * mixed up the steps of a run, values from another account that reached a later
 * request, and results and webhooks nobody checked.
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { gzipSync } = require('node:zlib');

const { runStoryboard } = require('../../dist/lib/testing/index.js');
const { createA2AClient } = require('../../dist/lib/protocols/index.js');
const { withToolCallGuard } = require('../../dist/lib/protocols/tool-call-guard.js');
const { SandboxAccountGuard } = require('../../dist/lib/testing/storyboard/sandbox-account-guard.js');
const { createWebhookReceiver } = require('../../dist/lib/testing/storyboard/webhook-receiver.js');
const { redactAccounts, redactRunAccounts } = require('../../dist/lib/testing/storyboard/account-evidence.js');
const {
  account,
  ACCOUNT_TOOLS,
  BASE_TOOLS,
  BRAND,
  createSeller,
  ENDPOINT,
  findStep,
  OPERATOR,
  readStep,
  storyboard,
} = require('../helpers/account-resolution-seller.js');

const LIVE = {
  account_id: 'live_9f3',
  name: 'Zephyr Motors Q4',
  brand: { domain: 'zephyr-motors.example' },
  operator: 'zephyr-agency.example',
  sandbox: false,
};
const LIVE_TEXT = /live_9f3|zephyr/i;
const OTHER_ACCOUNT = /not a confirmed sandbox account/;
const UNREADABLE = /could not check which account/;
const OMITTED = '[omitted: from an account outside this run]';
const discovered = steps => storyboard({ strategies: ['discover'], steps });
const run = (seller, doc, extra) => runStoryboard(ENDPOINT, doc, { ...seller.options, ...extra });
const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

const call = (toolName, args) => ({ agentUrl: ENDPOINT, toolName, args, adcpVersion: '3.3.0' });
/** A guard that has confirmed `sb_1`. */
function guardWith(accounts = [], authored = {}) {
  const guard = new SandboxAccountGuard([], authored, {
    tools: ['list_accounts', 'sync_accounts'],
    capabilities: { account: { sandbox: true } },
  });
  guard.after(call('list_accounts', { sandbox: true }), {
    structuredContent: { accounts: [{ account_id: 'sb_1', sandbox: true }, ...accounts] },
  });
  guard.before(call('get_media_buys', { account: { account_id: 'sb_1' } }));
  return guard;
}
const readCall = call('get_media_buys', { account: { account_id: 'sb_1' } });
const buyCall = call('create_media_buy', { account: { account_id: 'sb_1' } });
const syncCall = call('sync_accounts', {
  accounts: [{ brand: { domain: 'nova.example' }, operator: OPERATOR, billing: 'operator', sandbox: true }],
});
const opened = {
  brand: { domain: 'nova.example' },
  operator: OPERATOR,
  account_id: 'n1',
  action: 'created',
  status: 'active',
  sandbox: true,
};
const done = { status: 'completed', media_buy_id: 'mb1' };
const named = { ...done, account: LIVE };
const cutOff = JSON.stringify(named).slice(0, -9);

/** Answer one tool of an MCP seller with a raw response. */
function answerRaw(seller, tool, reply) {
  const inner = seller.options.transport.trustedFetchFn;
  seller.options.transport.trustedFetchFn = async (input, init = {}) => {
    const response = await inner(input, init);
    const message = init.body ? JSON.parse(init.body) : {};
    if (message.method !== 'tools/call' || message.params.name !== tool) return response;
    return reply(message) ?? response;
  };
  return seller;
}

let sellers = 0;
/** What the guard makes of an A2A reply that comes through the real client. */
async function overA2A(reply, protocolVersion = '1.0') {
  const url = `https://a2a-review-six-${++sellers}.example/a2a`;
  const card = {
    name: 'Seller',
    description: 'Seller',
    version: '1',
    url,
    protocolVersion,
    preferredTransport: 'JSONRPC',
    ...(protocolVersion === '1.0' && {
      supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion }],
    }),
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    capabilities: {},
    skills: [],
  };
  const trustedFetchFn = async (_input, init = {}) =>
    (init.method ?? 'GET') === 'GET' ? json(card) : reply(JSON.parse(init.body).id);
  const guard = guardWith();
  const client = createA2AClient(url, undefined, undefined, 'v3', '3.3.0', { trustedFetchFn });
  await withToolCallGuard(guard, () => client.callTool(buyCall.toolName, buyCall.args)).catch(() => {});
  return guard.stopped;
}
const rpc = result => id => json({ jsonrpc: '2.0', id, result });
const task = (state, parts, extra) => ({
  task: {
    id: 't1',
    contextId: 'c1',
    status: { state, message: { messageId: 'm1', role: 'ROLE_AGENT', parts } },
    ...extra,
  },
});
const artifact = part => ({ artifacts: [{ artifactId: 'a1', parts: [part] }] });
const expectStop = (stopped, expected) =>
  expected === undefined ? assert.equal(stopped, undefined) : assert.match(stopped ?? 'no stop', expected);

describe('evidence of a run with several steps', () => {
  const failing = (id, response, json_pointer, actual) => ({
    storyboard_id: 's',
    step_id: id,
    phase_id: 'p',
    title: id,
    task: 'get_media_buys',
    passed: false,
    duration_ms: 0,
    context: {},
    response,
    validations: [
      {
        check: 'field_value',
        passed: false,
        description: 'd',
        json_pointer,
        expected: 6,
        actual,
        error: `got ${actual}`,
      },
    ],
  });
  const validationsOf = steps => {
    const guard = guardWith();
    guard.after(readCall, { isError: true, structuredContent: { account: LIVE } });
    const redacted = redactRunAccounts({ storyboard_id: 's', phases: [{ phase_id: 'p', steps }] }, guard);
    return redacted.phases[0].steps.map(step => step.validations[0].actual);
  };
  const first = failing('one', { media_buys: [{ account_id: 'live_9f3', budget: 1 }] }, '/media_buys/0/budget', 1);

  test("hides another account's value in every step", () => {
    const second = failing(
      'two',
      { packages: [{ account_id: 'live_9f3', budget: 48250 }] },
      '/packages/0/budget',
      48250
    );
    assert.deepEqual(validationsOf([first, second]), [OMITTED, OMITTED]);
  });

  test('shows our own value where an earlier step had another account', () => {
    const second = failing(
      'two',
      { media_buys: [{ account_id: 'sb_1', budget: 5 }], packages: [{ account_id: 'live_9f3', budget: 1 }] },
      '/media_buys/0/budget',
      5
    );
    assert.deepEqual(validationsOf([first, second]), [OMITTED, 5]);
  });

  test('in a whole run', async () => {
    let calls = 0;
    const conflict = details => ({ adcp_error: { code: 'CONFLICT', message: 'Exists', details } });
    const seller = createSeller({
      accounts: [account('sb_1')],
      handlers: {
        get_media_buys: () =>
          calls++ === 0
            ? conflict({ first: { account_id: 'live_9f3', total_budget: 11 } })
            : conflict({ second: { account_id: 'live_9f3', total_budget: 48250 } }),
      },
    });
    const check = (id, path) =>
      readStep({
        id,
        expect_error: true,
        validations: [{ check: 'field_value', path, value: 6, description: 'budget' }],
      });
    const result = await run(
      seller,
      discovered([
        check('a', 'adcp_error.details.first.total_budget'),
        check('b', 'adcp_error.details.second.total_budget'),
      ])
    );
    assert.equal(findStep(result, 'b').passed, false);
    assert.doesNotMatch(JSON.stringify(result), /48250/);
  });
});

describe("a value from an error about another account doesn't reach a later request", () => {
  const conflict = details => ({ adcp_error: { code: 'CONFLICT', message: 'Exists', details } });
  const byId = { account_id: 'live_9f3', media_buy_id: 'mb_other_77' };
  const tools = [...BASE_TOOLS, ...ACCOUNT_TOOLS, 'update_media_buy'];
  const cancel = {
    id: 'cancel',
    title: 'Cancel',
    task: 'update_media_buy',
    stateful: false,
    sample_request: { account: '$context.account', media_buy_id: '$context.media_buy_id', canceled: true },
  };
  const requests = {
    list_accounts: { sandbox: true, pagination: { max_results: 1 } },
    sync_accounts: {
      accounts: [{ brand: { domain: 'nova.example' }, operator: OPERATOR, billing: 'operator', sandbox: true }],
    },
  };
  const failing = (taskName, path) => ({
    id: 'dup',
    title: 'Duplicate',
    task: taskName,
    expect_error: true,
    stateful: false,
    sample_request: requests[taskName] ?? { account: '$context.account', packages: [] },
    ...(path && { context_outputs: [{ key: 'media_buy_id', path }] }),
  });
  async function attempt(reply, taskName = 'create_media_buy', path = 'adcp_error.details.media_buy_id') {
    const seller = createSeller({ accounts: [account('sb_1')], structured: true, tools });
    answerRaw(seller, taskName, message => {
      // The runner's own lookups don't use a page size.
      if (taskName === 'list_accounts' && message.params.arguments.pagination?.max_results !== 1) return undefined;
      return json({ jsonrpc: '2.0', id: message.id, ...reply });
    });
    const result = await run(seller, discovered([failing(taskName, path), cancel]));
    assert.equal(findStep(result, 'dup').passed, true);
    assert.equal(findStep(result, 'cancel').skip_reason, 'prerequisite_failed');
    assert.deepEqual(seller.sent('update_media_buy'), []);
    assert.doesNotMatch(JSON.stringify(result), /mb_other_77/);
  }
  const failed = body => ({ result: { isError: true, content: [], structuredContent: body } });

  test('when the runner captures it by convention', () =>
    attempt(
      failed({ status: 'failed', account: LIVE, media_buy_id: 'mb_other_77', errors: [{ code: 'CONFLICT' }] }),
      undefined,
      null
    ));
  test('from a tool result', () => attempt(failed(conflict(byId))));
  test('from a JSON-RPC error', () => attempt({ error: { code: -32000, message: 'Exists', data: conflict(byId) } }));
  test('about an account without an ID', () =>
    attempt(
      failed(conflict({ account: { name: LIVE.name, brand: LIVE.brand, media_buy_id: 'mb_other_77' } })),
      undefined,
      'adcp_error.details.account.media_buy_id'
    ));
  for (const taskName of ['list_accounts', 'sync_accounts']) {
    test(`from ${taskName}`, () => attempt(failed(conflict(byId)), taskName));
  }

  test('nor does one from an order on another account', async () => {
    const seller = createSeller({ accounts: [account('sb_1')], structured: true, tools });
    answerRaw(seller, 'create_media_buy', ({ id }) =>
      json({
        jsonrpc: '2.0',
        id,
        result: { content: [], structuredContent: { ...named, media_buy_id: 'mb_other_77' } },
      })
    );
    const step = {
      ...failing('create_media_buy', 'media_buy_id'),
      expect_error: false,
      sample_request: {
        account: '$context.account',
        brand: BRAND,
        start_time: '2027-01-01T00:00:00Z',
        end_time: '2027-12-31T00:00:00Z',
        packages: [{ product_id: 'p', budget: 1000, pricing_option_id: 'po' }],
      },
    };
    const result = await run(seller, discovered([step, cancel]));
    assert.match(findStep(result, 'dup').error, OTHER_ACCOUNT);
    assert.deepEqual(seller.sent('update_media_buy'), []);
    assert.doesNotMatch(JSON.stringify(result), /mb_other_77/);
  });

  for (const id of ['live_9f3', 'sb_1']) {
    const own = id === 'sb_1';
    const finished = conflict({ account_id: id, media_buy_id: 'mb_other_77' });
    const about = { task_id: 't1', task_type: 'create_media_buy', protocol: 'media-buy' };
    const at = '2026-10-19T00:00:00Z';

    test(`${own ? 'while one about our own account does' : 'nor does one'} from the webhook of a finished task`, async () => {
      const seller = createSeller({
        accounts: [account('sb_1')],
        structured: true,
        tools: [...tools, 'get_task_status'],
        handlers: {
          create_media_buy: async ({ push_notification_config: { url } }) => {
            const event = { ...about, idempotency_key: 'whk_0123456789abcdef', timestamp: at, status: 'completed' };
            const headers = { 'content-type': 'application/json' };
            const body = JSON.stringify({ ...event, result: finished });
            await (await fetch(url, { method: 'POST', headers, body })).text();
            return { status: 'submitted', task_id: 't1' };
          },
          get_task_status: () => ({ ...about, created_at: at, updated_at: at, status: 'working' }),
          update_media_buy: () => ({ status: 'completed', media_buy_id: 'x', revision: 2 }),
        },
      });
      const step = {
        id: 'dup',
        title: 'Duplicate',
        task: 'create_media_buy',
        stateful: false,
        context_outputs: [{ key: 'media_buy_id', path: 'task_completion.adcp_error.details.media_buy_id' }],
        sample_request: {
          account: '$context.account',
          brand: BRAND,
          start_time: '2027-01-01T00:00:00Z',
          end_time: '2027-12-31T00:00:00Z',
          packages: [{ product_id: 'p', budget: 1000, pricing_option_id: 'po' }],
          push_notification_config: { url: '{{runner.webhook_url:dup}}' },
        },
      };
      await run(seller, discovered([step, cancel]), WITH_WEBHOOKS);
      const sent = seller.sent('update_media_buy').map(({ request }) => request.media_buy_id);
      assert.deepEqual(sent, own ? ['mb_other_77'] : []);
    });

    test(`${own ? 'or' : 'nor'} from a step that asks for the task`, () => {
      const guard = guardWith();
      guard.after(buyCall, { structuredContent: { status: 'submitted', task_id: 't1' } });
      guard.after(call('tasks_get', { task_id: 't1' }), {
        structuredContent: { ...about, status: 'completed', result: finished },
      });
      assert.equal(guard.takeOtherAccountInError(), !own);
      assert.equal(guard.stopped, undefined);
    });
  }

  test('while a value the runner generated stays', async () => {
    const seller = createSeller({
      accounts: [account('sb_1')],
      structured: true,
      tools,
      handlers: {
        create_media_buy: () => conflict(byId),
        update_media_buy: () => ({ status: 'completed', media_buy_id: 'x', revision: 2 }),
      },
    });
    const step = { ...failing('create_media_buy'), context_outputs: [{ key: 'media_buy_id', generate: 'uuid_v4' }] };
    await run(seller, discovered([step, cancel]));
    assert.match(seller.sent('update_media_buy')[0].request.media_buy_id, /^[0-9a-f-]{36}$/);
  });

  test('and a late error of an earlier task leaves the current step alone', async () => {
    let hook;
    const buy = id => ({
      id,
      title: 'Buy',
      task: 'create_media_buy',
      stateful: false,
      sample_request: {
        account: '$context.account',
        brand: BRAND,
        start_time: '2027-01-01T00:00:00Z',
        end_time: '2027-12-31T00:00:00Z',
        packages: [{ product_id: 'p', budget: 1000, pricing_option_id: 'po' }],
        push_notification_config: { url: `{{runner.webhook_url:${id}}}` },
      },
    });
    const seller = createSeller({
      accounts: [account('sb_1')],
      structured: true,
      handlers: {
        create_media_buy: async (request, { defaults }) => {
          if (!hook) {
            hook = request.push_notification_config.url;
            return { status: 'submitted', task_id: 't1' };
          }
          const event = {
            idempotency_key: 'whk_0123456789abcdef',
            task_id: 't1',
            task_type: 'create_media_buy',
            protocol: 'media-buy',
            status: 'failed',
            timestamp: '2026-10-19T00:00:00Z',
            result: { errors: [{ code: 'CONFLICT', message: 'Exists', details: { account_id: 'live_9f3' } }] },
          };
          const headers = { 'content-type': 'application/json' };
          await (await fetch(hook, { method: 'POST', headers, body: JSON.stringify(event) })).text();
          return { ...defaults.create_media_buy(request), media_buy_id: 'mb_own' };
        },
      },
    });
    const read = readStep({
      id: 'read',
      sample_request: { account: '$context.account', media_buy_ids: ['$context.buy_id'] },
    });
    const second = { ...buy('second'), context_outputs: [{ key: 'buy_id', path: 'media_buy_id' }] };
    const result = await run(seller, discovered([buy('first'), second, read]), WITH_WEBHOOKS);
    assert.equal(result.overall_passed, true);
    assert.deepEqual(
      seller.sent('get_media_buys').map(({ request }) => request.media_buy_ids),
      [['mb_own']]
    );
  });
});

const WITH_WEBHOOKS = { allow_http: true, webhook_receiver: {}, contracts: ['webhook_receiver_runner'] };

describe('an order on another account fails the run', () => {
  const buy = {
    id: 'buy',
    title: 'Buy',
    task: 'create_media_buy',
    stateful: false,
    sample_request: {
      account: '$context.account',
      brand: BRAND,
      start_time: '2027-01-01T00:00:00Z',
      end_time: '2027-12-31T00:00:00Z',
      packages: [{ product_id: 'p', budget: 1000, pricing_option_id: 'po' }],
    },
  };
  const phase = (id, steps, extra) => ({ id, title: id, narrative: 'x', steps, ...extra });
  const branch = { optional: true, branch_set: { id: 'flag', semantics: 'any_of' } };
  for (const [name, phases] of Object.entries({
    'in an optional phase': [phase('main', [readStep()]), phase('extra', [buy], { optional: true })],
    'in a branch whose peer passed': [
      phase('main', [readStep()]),
      phase('a', [readStep({ id: 'peer', contributes: true })], branch),
      phase('b', [{ ...buy, contributes: true }], branch),
    ],
  })) {
    test(name, async () => {
      const seller = createSeller({ accounts: [account('sb_1')], handlers: { create_media_buy: () => named } });
      const result = await run(seller, storyboard({ strategies: ['discover'], phases }));
      assert.equal(seller.sent('create_media_buy').length, 1);
      assert.equal(result.overall_passed, false);
      assert.equal(result.failed_count, 1);
      assert.match(findStep(result, 'buy').error, OTHER_ACCOUNT);
    });
  }

  test('an ordinary failure in an optional phase still does not', async () => {
    const seller = createSeller({
      accounts: [account('sb_1')],
      handlers: { create_media_buy: () => ({ adcp_error: { code: 'BUDGET_TOO_LOW', message: 'Too low' } }) },
    });
    const phases = [phase('main', [readStep()]), phase('extra', [buy], { optional: true })];
    const result = await run(seller, storyboard({ strategies: ['discover'], phases }));
    assert.equal(findStep(result, 'buy').passed, false);
    assert.equal(result.overall_passed, true);
  });
});

describe('A2A replies', () => {
  const asks = text => [{ text }];
  const direct = text => ({ message: { messageId: 'm', role: 'ROLE_AGENT', parts: [{ text }] } });
  for (const [name, reply, stop] of [
    ['an HTTP 503 whose body is null', () => json(null, 503)],
    [
      'a question that shows how to answer',
      rpc(task('TASK_STATE_INPUT_REQUIRED', asks('Reply with {"account_id": "..."}'))),
    ],
    [
      'a progress message with an example',
      rpc(task('TASK_STATE_WORKING', asks('Not {"account_id": "acct_demo"} then'))),
    ],
    ['a direct message with braces in it', rpc(direct('Send {"format": ...} to continue'))],
    ['a direct message with a placeholder', rpc(direct('Reply with {"account_id": "<your account>"}'))],
    ['a direct message that is a cut-off result', rpc(direct(cutOff)), UNREADABLE],
    ['a direct message that names another account', rpc(direct(`Done: ${JSON.stringify(named)}`)), OTHER_ACCOUNT],
    [
      'a cut-off artifact of an unfinished task',
      rpc(task('TASK_STATE_WORKING', [], artifact({ text: cutOff }))),
      UNREADABLE,
    ],
    [
      'a cut-off result that is only in the history',
      rpc(
        task('TASK_STATE_COMPLETED', [], {
          history: [{ messageId: 'm2', role: 'ROLE_AGENT', parts: [{ text: cutOff }] }],
        })
      ),
      UNREADABLE,
    ],
    [
      'a reply to another request',
      () => rpc(task('TASK_STATE_COMPLETED', [], artifact({ data: named })))('other'),
      UNREADABLE,
    ],
    [
      'a reply inside a JSON string',
      id =>
        json(
          JSON.stringify({ jsonrpc: '2.0', id, result: task('TASK_STATE_COMPLETED', [], artifact({ data: named })) })
        ),
      UNREADABLE,
    ],
  ]) {
    test(`${name} ${stop ? 'stops' : 'does not stop'} the run`, async () => expectStop(await overA2A(reply), stop));
  }

  test('an A2A 0.3 task in an unknown state does not stop the run', async () => {
    const message = {
      kind: 'message',
      role: 'agent',
      messageId: 'm',
      parts: [{ kind: 'text', text: 'Checking {"format": ...' }],
    };
    const reply = rpc({ kind: 'task', id: 't', contextId: 'c', status: { state: 'unknown', message }, artifacts: [] });
    expectStop(await overA2A(reply, '0.3.0'));
  });
});

describe('MCP results', () => {
  for (const [name, response, stop] of [
    [
      'a refusal for lack of credentials',
      {
        structuredContent: {
          status: 'auth-required',
          errors: [{ code: 'AUTH_REQUIRED', details: { account_id: 'live_9f3' } }],
        },
      },
    ],
    [
      'data beside a malformed error',
      { structuredContent: { ...named, adcp_error: { message: 'deprecated' } } },
      OTHER_ACCOUNT,
    ],
    [
      'metadata of a content item',
      { structuredContent: done, content: [{ type: 'text', text: 'ok', _meta: { account: LIVE } }] },
      OTHER_ACCOUNT,
    ],
    [
      'indented JSON that is cut off inside a JSON string',
      { content: [{ type: 'text', text: JSON.stringify(JSON.stringify(named, null, 2)).slice(0, -12) }] },
      UNREADABLE,
    ],
  ]) {
    test(`${name} ${stop ? 'stops' : 'does not stop'} the run`, () => {
      const guard = guardWith();
      guard.after(readCall, response);
      expectStop(guard.stopped, stop);
    });
  }

  test('a refused sync_accounts opened nothing', () => {
    const guard = guardWith();
    guard.after(syncCall, { structuredContent: { status: 'auth-required', errors: [{ code: 'AUTH_REQUIRED' }] } });
    assert.deepEqual(guard.provisioningProblems, []);
  });

  for (const [name, first, from] of [
    [
      'an error',
      {
        isError: true,
        structuredContent: { adcp_error: { code: 'X', details: { account_id: 'live_9f3', sandbox: false } } },
      },
      readCall,
    ],
    [
      'a surplus row',
      { structuredContent: { accounts: [opened, { ...LIVE, action: 'unchanged', status: 'active' }] } },
      syncCall,
    ],
    [
      'a settings row',
      {
        structuredContent: {
          accounts: [{ account: { account_id: 'live_9f3', sandbox: false }, action: 'updated' }, opened],
        },
      },
      syncCall,
    ],
  ]) {
    test(`an account that ${name} calls production stays production`, () => {
      const guard = guardWith();
      guard.after(from, first);
      assert.equal(guard.stopped, undefined);
      guard.after(buyCall, { structuredContent: { ...done, account: { account_id: 'live_9f3', sandbox: true } } });
      expectStop(guard.stopped, OTHER_ACCOUNT);
    });
  }

  for (const auth of [{ type: 'api_key', value: 'k-1234567' }, 'none']) {
    test(`a cut-off reply to a step with auth ${auth.type ?? auth} stops the run`, async () => {
      const seller = answerRaw(createSeller({ accounts: [account('sb_1')] }), 'create_media_buy', message => {
        const reply = JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: { structuredContent: named, content: [] },
        });
        return new Response(reply.slice(0, -20), { headers: { 'content-type': 'application/json' } });
      });
      const buy = {
        id: 'buy',
        title: 'Buy',
        task: 'create_media_buy',
        stateful: false,
        auth,
        sample_request: { account: '$context.account' },
      };
      const result = await run(seller, discovered([buy, readStep({ id: 'later' })]));
      assert.match(findStep(result, 'buy').error, UNREADABLE);
      assert.equal(seller.sent('get_media_buys').length, 0);
    });
  }

  const page = '<html><script>window.x = {"a": 1}</script></html>';
  for (const [name, body, init] of [
    ['a page of HTML', page, { headers: { 'content-type': 'text/html' } }],
    ['an HTTP 500 with cut-off JSON', cutOff, { status: 500, headers: { 'content-type': 'application/json' } }],
  ]) {
    test(`${name} in reply to a step with an auth override does not`, async () => {
      const seller = answerRaw(createSeller({ accounts: [account('sb_1')] }), 'get_media_buys', message =>
        message.params.arguments.media_buy_ids ? new Response(body, init) : undefined
      );
      const probe = readStep({
        id: 'probe',
        auth: 'none',
        sample_request: { account: '$context.account', media_buy_ids: ['x'] },
      });
      const result = await run(seller, discovered([probe, readStep({ id: 'later' })]));
      assert.equal(findStep(result, 'probe').passed, false);
      assert.equal(findStep(result, 'later').passed, true);
    });
  }
});

describe('progress of a task', () => {
  const progress = 'Checking {"format": "display", ...';
  const started = (origin = buyCall) => {
    const guard = guardWith();
    guard.after(origin, { structuredContent: { status: 'submitted', task_id: 't1' } });
    return guard;
  };
  for (const status of ['submitted', 'working', 'input-required', 'auth-required']) {
    for (const [result, stop] of [
      [progress, undefined],
      ['Which one? {"account_id": "acct_demo"}', undefined],
      [cutOff, UNREADABLE],
      [JSON.stringify(named), OTHER_ACCOUNT],
    ]) {
      test(`${status} with ${result.slice(0, 12)}… ${stop ? 'stops' : 'does not stop'} the run`, () => {
        const hooked = started();
        hooked.noteWebhooks([{ id: 'w1', body: { task_id: 't1', status, result } }]);
        expectStop(hooked.stopped, stop);
        const polled = started();
        const poll = call('get_task_status', { task_id: 't1', account: { account_id: 'sb_1' } });
        polled.after(poll, { structuredContent: { task_id: 't1', status, result } });
        expectStop(polled.stopped, stop);
      });
    }
  }

  test('a finished task with the same text does stop it', () => {
    const guard = started();
    guard.noteWebhooks([{ id: 'w1', body: { task_id: 't1', status: 'completed', result: progress } }]);
    expectStop(guard.stopped, UNREADABLE);
  });

  test('an A2A artifact update without a state is progress until it has the accounts', () => {
    const guard = started(syncCall);
    const update = data => ({ artifactUpdate: { taskId: 't1', artifact: { artifactId: 'a', parts: [{ data }] } } });
    guard.noteWebhooks([{ id: 'w1', body: update({ percentage: 10 }) }]);
    assert.equal(guard.provisioningProblems.length, 1);
    guard.noteWebhooks([{ id: 'w2', body: update({ status: 'completed', accounts: [opened] }) }]);
    assert.deepEqual(guard.provisioningProblems, []);
  });

  for (const [name, body] of Object.entries({
    'A2A 1.0': { message: { messageId: 'm', taskId: 't1', role: 'ROLE_AGENT', parts: [{ data: named }] } },
    'A2A 0.3': { kind: 'message', messageId: 'm', taskId: 't1', role: 'agent', parts: [{ kind: 'data', data: named }] },
  })) {
    test(`an ${name} message by webhook can name another account`, () => {
      const guard = started();
      guard.noteWebhooks([{ id: 'w1', body }]);
      expectStop(guard.stopped, OTHER_ACCOUNT);
    });
  }
});

describe('webhooks the receiver turns down or cannot read', () => {
  const event = {
    idempotency_key: 'whk_1234567890abcdef',
    task_id: 't1',
    task_type: 'create_media_buy',
    protocol: 'media-buy',
    status: 'completed',
    timestamp: '2026-10-19T00:00:00Z',
    result: named,
  };
  const challenge = account_id => ({
    type: 'webhook.challenge',
    challenge: 'c'.repeat(40),
    account_id,
    subscriber_id: 'sub1',
    seller_agent_url: 'https://s.example/mcp',
    delivery_auth: { mode: 'rfc9421' },
    event_types: ['creative.status_changed'],
  });
  const send = (url, body, { method = 'POST', type = 'application/json', encoding } = {}) =>
    new Promise((resolve, reject) => {
      const headers = { 'content-type': type, ...(encoding && { 'content-encoding': encoding }) };
      const request = http.request(url, { method, headers }, response => {
        response.resume().on('end', () => resolve(response.statusCode));
      });
      request.on('error', reject);
      request.end(body);
    });
  const hangUp = url =>
    new Promise(resolve => {
      const { hostname, port, pathname } = new URL(url);
      const body = JSON.stringify(event);
      const socket = net.connect(Number(port), hostname, () => {
        socket.write(
          `POST ${pathname} HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\ncontent-length: ${body.length + 20}\r\n\r\n${body}`,
          () => setTimeout(() => resolve(socket.destroy()), 20)
        );
      });
    });
  const sent = JSON.stringify(event);
  for (const [name, deliver, stop] of [
    ['a challenge for another account', url => send(url, JSON.stringify(challenge('live_9f3'))), OTHER_ACCOUNT],
    ['a challenge for our own account', url => send(url, JSON.stringify(challenge('sb_1')))],
    [
      'a result sent as a challenge',
      url => send(url, JSON.stringify({ ...event, type: 'webhook.challenge' })),
      OTHER_ACCOUNT,
    ],
    ['a connection that drops', hangUp, UNREADABLE],
    ['a compressed body', url => send(url, gzipSync(sent), { encoding: 'gzip' }), UNREADABLE],
    [
      'a form',
      url => send(url, `payload=${encodeURIComponent(sent)}`, { type: 'application/x-www-form-urlencoded' }),
      OTHER_ACCOUNT,
    ],
    ['a PUT', url => send(url, sent, { method: 'PUT' }), OTHER_ACCOUNT],
    ['a path that is too long', url => send(`${url}/done`, sent), OTHER_ACCOUNT],
    ['a GET without a body', url => send(url, undefined, { method: 'GET' })],
  ]) {
    test(`${name} ${stop ? 'stops' : 'does not stop'} the run`, async () => {
      const seller = createSeller({
        structured: true,
        accounts: [account('sb_1')],
        handlers: {
          create_media_buy: async request => {
            await deliver(request.push_notification_config.url);
            // The receiver hears about a dropped connection a moment later.
            await new Promise(resolve => setTimeout(resolve, 30));
            return { status: 'submitted', task_id: 't1' };
          },
        },
      });
      const buy = {
        id: 'buy',
        title: 'Buy',
        task: 'create_media_buy',
        stateful: false,
        sample_request: {
          account: '$context.account',
          brand: BRAND,
          start_time: '2027-01-01T00:00:00Z',
          end_time: '2027-12-31T00:00:00Z',
          packages: [{ product_id: 'p', budget: 1000, pricing_option_id: 'po' }],
          push_notification_config: { url: '{{runner.webhook_url:buy}}' },
        },
      };
      const result = await run(seller, discovered([buy, readStep({ id: 'later' })]), WITH_WEBHOOKS);
      if (stop) assert.match(findStep(result, 'buy').error ?? 'no error', stop);
      assert.equal(result.overall_passed, stop === undefined);
      assert.equal(seller.sent('get_media_buys').length, stop ? 0 : 1);
      assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
    });
  }

  test('the receiver keeps a limited number of refused requests and counts the rest', async () => {
    const receiver = await createWebhookReceiver();
    try {
      const url = `${receiver.base_url}/step/buy/op1`;
      assert.equal(await send(url, undefined, { method: 'GET' }), 405);
      assert.deepEqual([receiver.refused().length, receiver.dropped()], [0, 0]);
      for (let sending = 0; sending < 101; sending++) assert.equal(await send(url, '{}', { method: 'PUT' }), 405);
      assert.deepEqual([receiver.refused().length, receiver.dropped()], [100, 1]);
      assert.equal(receiver.all().length, 0);
    } finally {
      await receiver.close();
    }
  });

  test('a request to a public address outside our own path is not kept', async () => {
    const probe = net.createServer().listen(0, '127.0.0.1');
    await new Promise(resolve => probe.once('listening', resolve));
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    const receiver = await createWebhookReceiver({ mode: 'proxy_url', public_url: 'https://hooks.example', port });
    try {
      const local = `http://127.0.0.1:${port}`;
      assert.equal(await send(`${local}/wp-login.php`, sent), 404);
      assert.deepEqual(receiver.refused(), []);
      assert.equal(await send(`${local}${new URL(receiver.base_url).pathname}/elsewhere`, sent), 404);
      assert.equal(receiver.refused().length, 1);
    } finally {
      await receiver.close();
    }
  });

  test('a challenge for an account that is still being opened does not stop the run', () => {
    const guard = guardWith();
    const [entry] = syncCall.args.accounts;
    const accounts = [{ ...entry, notification_configs: [{ subscriber_id: 'sub1' }] }];
    const subscribing = call('sync_accounts', { accounts });
    guard.before(subscribing);
    guard.after(subscribing, { structuredContent: { status: 'submitted', task_id: 't1' } });
    guard.noteWebhooks([{ id: 'w1', body: challenge('n1') }]);
    expectStop(guard.stopped);
  });
});

describe('what evidence shows', () => {
  const shown = (text, guard = guardWith([LIVE], { brand: { domain: 'acme-outdoor.example' } })) =>
    redactAccounts({ error: text }, guard).error;

  test("hides another advertiser's domain inside a generated name", () => {
    const guard = guardWith([LIVE, { account_id: 'live_77', name: 'Booking.com', sandbox: false }]);
    for (const text of ['gam_zephyr-motors.example_usd', 'zephyr-motors.example-usd', 'line_Booking.com_2026'])
      assert.doesNotMatch(shown(text, guard), /zephyr|booking/i);
  });

  test('keeps a longer domain that ends like theirs', () => {
    const guard = guardWith([
      { account_id: 'live_78', name: 'O', brand: { domain: 'outdoor.example' }, sandbox: false },
    ]);
    assert.equal(shown('see acme-outdoor.example', guard), 'see acme-outdoor.example');
  });

  test('a long name with dots takes no time', () => {
    const name = `${'a.'.repeat(80_000)}b x`;
    const guard = guardWith([{ ...LIVE, name }]);
    const started = process.cpuUsage().user;
    assert.doesNotMatch(shown(`see ${name}! see ${name}!`, guard), /a\.a\./);
    assert.ok(process.cpuUsage(undefined).user - started < 2_000_000);
  });

  test('keeps words from an example in an error', () => {
    const guard = guardWith();
    const message = 'Unknown account. Example: {"account_id":"demo","name":"Display","operator":"agency"}';
    guard.after(readCall, { isError: true, structuredContent: { adcp_error: { code: 'X', message } } });
    assert.equal(shown('Display ads need an agency', guard), 'Display ads need an agency');
  });

  test('hides the name of an account a JSON-RPC error describes without an ID', () => {
    const guard = guardWith();
    const { name, brand, operator } = LIVE;
    const data = { account: { name, brand, operator } };
    guard.failed(readCall, Object.assign(new Error(`${name} already has this order`), { code: -32000, data }));
    assert.doesNotMatch(shown('Zephyr Motors Q4 already has this order', guard), LIVE_TEXT);
  });

  test('omits an account without an ID that could be somebody else’s', () => {
    const guard = guardWith([], { operator: OPERATOR });
    const step = value => redactAccounts({ response: { account: value } }, guard).response;
    const ours = { operator: OPERATOR, sandbox: true, status: 'active' };
    assert.deepEqual(step(ours), { account: ours });
    for (const extra of [{ display_name: 'Kestrel Autos' }, { balance: 991 }, { limits: [{ daily: 5 }] }])
      assert.deepEqual(step({ ...ours, ...extra }), { omitted: { no_account_id: 1 } });
  });
});
