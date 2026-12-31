/**
 * Cases the fourth review of the sandbox account guard found: results the
 * guard did not read, evidence that still named another advertiser, notices
 * about sellers that conform, and responses that stalled the runner.
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { runStoryboard } = require('../../dist/lib/testing/index.js');
const { createA2AClient } = require('../../dist/lib/protocols/index.js');
const { withToolCallGuard } = require('../../dist/lib/protocols/tool-call-guard.js');
const { SandboxAccountGuard } = require('../../dist/lib/testing/storyboard/sandbox-account-guard.js');
const { redactAccounts, redactStepAccounts } = require('../../dist/lib/testing/storyboard/account-evidence.js');
const {
  account,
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
const OPENED = 'production_account_may_have_been_opened';
const run = (seller, doc) => runStoryboard(ENDPOINT, doc, seller.options);
const discovered = (steps, extra = {}) => storyboard({ strategies: ['discover'], steps, ...extra });
const later = readStep({ id: 'later' });
const opened = result => result.notices.filter(notice => notice.code === OPENED);
const entry = (domain, extra) => ({
  brand: { domain },
  operator: OPERATOR,
  billing: 'operator',
  sandbox: true,
  ...extra,
});
const row = (id, domain, extra) => ({
  ...entry(domain),
  account_id: id,
  action: 'created',
  status: 'active',
  ...extra,
});
const syncStep = (id, accounts) => ({
  id,
  title: id,
  task: 'sync_accounts',
  stateful: false,
  sample_request: { accounts },
});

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
const syncCall = (...accounts) => call('sync_accounts', { accounts });
const done = { status: 'completed', media_buy_id: 'mb1' };
const named = { ...done, account: LIVE };
const synced = (accounts, extra = {}) => ({ structuredContent: { status: 'completed', accounts, ...extra } });
const problemsOf = guard => guard.provisioningProblems.map(({ detail }) => detail);

/** Replace the MCP result of one tool. A string is sent as the whole HTTP body. */
function answerWith(seller, tool, makeBody) {
  const inner = seller.options.transport.trustedFetchFn;
  seller.options.transport.trustedFetchFn = async (input, init = {}) => {
    const response = await inner(input, init);
    const message = init.body ? JSON.parse(init.body) : {};
    if (message.method !== 'tools/call' || message.params.name !== tool) return response;
    const body = makeBody(message.id);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      headers: { 'content-type': 'application/json' },
    });
  };
  return seller;
}
const result = value => id => ({ jsonrpc: '2.0', id, result: value });

describe('sellers that conform get no notice about an opened account', () => {
  for (const [name, handler, entries] of [
    [
      'a repeated sync with the canonical operator',
      ({ accounts }) => accounts.map(({ brand }) => row('n1', brand.domain, { operator: 'canonical.example' })),
      [entry('nova.example')],
    ],
    [
      'one agency account for two brands',
      ({ accounts }) => accounts.map(({ brand }) => row('agency_1', brand.domain, { account_scope: 'operator' })),
      [entry('nova.example'), entry('vega.example')],
    ],
    [
      "a shared account listed under the agency's brand",
      () => [row('agency_1', OPERATOR, { account_scope: 'operator', action: 'unchanged' })],
      [entry('nova.example')],
    ],
  ]) {
    test(name, async () => {
      const seller = createSeller({
        accounts: [account('sb_1')],
        handlers: {
          sync_accounts: (request, { state }) => {
            const accounts = handler(request);
            for (const { action: _action, ...added } of accounts) {
              if (!state.accounts.some(known => known.account_id === added.account_id)) state.accounts.push(added);
            }
            return { status: 'completed', accounts };
          },
        },
      });
      const graded = await run(seller, discovered([syncStep('first', entries), syncStep('again', entries)]));
      assert.equal(graded.overall_passed, true);
      assert.deepEqual(opened(graded), []);
    });
  }

  test('one account for two currencies of a brand', () => {
    const guard = guardWith();
    guard.after(
      syncCall(entry('nova.example', { currency: 'USD' }), entry('nova.example', { currency: 'EUR' })),
      synced([row('n1', 'nova.example'), row('n1', 'nova.example')])
    );
    assert.deepEqual(problemsOf(guard), []);
  });

  const failure = { task_id: 't1', status: 'failed', message: 'no' };
  for (const [name, deliver] of Object.entries({
    poll: guard => guard.after(call('get_task_status', { task_id: 't1' }), { structuredContent: failure }),
    webhook: guard => guard.noteWebhooks([{ id: 'w1', body: failure }]),
  })) {
    test(`a sync task that fails without a result, reported by ${name}`, () => {
      const guard = guardWith();
      guard.after(syncCall(entry('nova.example')), { structuredContent: { status: 'submitted', task_id: 't1' } });
      assert.equal(guard.provisioningProblems.length, 1);
      deliver(guard);
      assert.deepEqual(problemsOf(guard), []);
    });
  }
});

describe('accounts a sync may have opened', () => {
  test('a dry run that the seller confirms opens nothing', () => {
    const guard = guardWith();
    const dryRun = call('sync_accounts', { dry_run: true, accounts: [entry('nova.example')] });
    guard.after(dryRun, synced([], { dry_run: true }));
    assert.deepEqual(problemsOf(guard), []);
  });

  test('a settings row does not answer an entry that provisions', () => {
    const guard = guardWith();
    guard.after(
      syncCall(entry('nova.example')),
      synced([{ account: { account_id: 'sb_1', ...entry('nova.example') }, action: 'updated' }])
    );
    assert.match(problemsOf(guard).join(), /leaves out an account/);
  });

  test('rows that answer an entry are looked up first', () => {
    const guard = guardWith();
    guard.after(syncCall(entry('nova.example')), synced([row('other', 'www.nova.example'), row('n1', 'nova.example')]));
    assert.deepEqual(guard.pendingAccountIds(), ['n1']);
  });

  test('also when another entry got no answer', () => {
    const guard = guardWith();
    guard.after(
      syncCall(entry('nova.example'), entry('vega.example')),
      synced([row('x1', 'one.example'), row('x2', 'two.example'), row('n1', 'nova.example')])
    );
    assert.deepEqual(guard.pendingAccountIds(), ['n1', 'x1']);
  });

  test('metadata is not the answer to the request', () => {
    const guard = guardWith();
    guard.after(syncCall(entry('nova.example')), {
      structuredContent: { status: 'completed' },
      _meta: { accounts: [row('n1', 'nova.example')] },
    });
    assert.match(problemsOf(guard).join(), /has no accounts/);
    assert.deepEqual(guard.pendingAccountIds(), []);
  });

  test('a response that could not be checked is reported', () => {
    const guard = guardWith();
    guard.after(syncCall(entry('nova.example')), { content: [{ type: 'text', text: '{"accounts":[{"account_id":' }] });
    assert.match(guard.stopped, /could not check/);
    assert.match(problemsOf(guard).join(), /could not be checked/);
  });

  test('a result the client cannot read is reported', async () => {
    const seller = answerWith(createSeller(), 'sync_accounts', id =>
      JSON.stringify(result({ structuredContent: { accounts: [] }, content: [] })(id)).slice(0, -4)
    );
    const graded = await run(seller, storyboard({ strategies: ['construct'] }));
    assert.equal(seller.sent('sync_accounts').length, 1);
    assert.equal(opened(graded).length, 1);
  });
});

describe('a response the guard cannot read stops the storyboard', () => {
  const body = { status: 'completed', media_buys: [], account: LIVE };
  const text = value => ({ content: [{ type: 'text', text: value }] });
  const cases = {
    'an `error` field beside the result': result({ structuredContent: body, content: [], error: 'warning' }),
    'JSON in a code fence': result(text(`\`\`\`json\n${JSON.stringify(body)}\n\`\`\``)),
    'cut-off JSON text': result(text(JSON.stringify(body).slice(0, -9))),
    'JSON text beside a clean result': result({
      structuredContent: { status: 'completed', media_buys: [] },
      ...text(`Result: ${JSON.stringify(body)}`),
    }),
    'an unknown content type': result({ structuredContent: body, content: [{ type: 'bogus' }] }),
    'a result that is a list': result({ structuredContent: [body], content: [] }),
    'metadata that is not an object': result({ structuredContent: body, content: [], _meta: 'x' }),
    'a cut-off HTTP body': id => JSON.stringify(result({ structuredContent: body, content: [] })(id)).slice(0, -5),
  };
  for (const [name, makeBody] of Object.entries(cases)) {
    test(name, async () => {
      const seller = answerWith(createSeller({ accounts: [account('sb_1')] }), 'get_media_buys', makeBody);
      const graded = await run(seller, discovered([readStep(), later]));
      assert.equal(seller.sent('get_media_buys').length, 1);
      assert.equal(findStep(graded, 'read_buys').passed, false);
      assert.doesNotMatch(JSON.stringify(graded), LIVE_TEXT);
    });
  }

  test('plain text, and an error that quotes cut-off JSON, do not', () => {
    const guard = guardWith();
    guard.after(readCall, text('No media buys [yet]'));
    guard.after(readCall, { isError: true, ...text('Bad request: {"account":{"account_id"') });
    guard.failed(readCall, new Error('timed out'));
    assert.equal(guard.stopped, undefined);
  });
});

describe('A2A 1.0', () => {
  const data = value => ({ data: value });
  const finished = extra => ({
    id: 't1',
    contextId: 'c1',
    status: { state: 'TASK_STATE_COMPLETED' },
    artifacts: [{ artifactId: 'a1', parts: [data(done)] }],
    ...extra,
  });
  const message = (role, ...parts) => ({ messageId: `m_${role}`, role, parts });

  let sellers = 0;
  /** What the guard makes of `task` when it comes through the real A2A client. */
  async function received(task) {
    const url = `https://a2a-review-${++sellers}.example/a2a`;
    const card = {
      name: 'Seller',
      description: 'Seller',
      version: '1',
      supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      defaultInputModes: ['application/json'],
      defaultOutputModes: ['application/json'],
      capabilities: {},
      skills: [],
    };
    const trustedFetchFn = async (_input, init = {}) => {
      const reply =
        (init.method ?? 'GET') === 'GET' ? card : { jsonrpc: '2.0', id: JSON.parse(init.body).id, result: { task } };
      return new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } });
    };
    const guard = guardWith();
    const client = createA2AClient(url, undefined, undefined, 'v3', '3.3.0', { trustedFetchFn });
    await withToolCallGuard(guard, () => client.callTool(buyCall.toolName, buyCall.args));
    return guard;
  }

  test("an agent's message in the history is checked", async () => {
    const guard = await received(finished({ history: [message('ROLE_AGENT', data(named))] }));
    assert.match(guard.stopped, /not a confirmed sandbox account/);
  });

  test("the runner's own message in the history is not", async () => {
    const guard = await received(finished({ history: [message('ROLE_USER', data(named))] }));
    assert.equal(guard.stopped, undefined);
  });

  const noted = body => {
    const guard = guardWith();
    guard.noteWebhooks([{ id: 'w1', body }]);
    return guard.stopped;
  };
  for (const [name, body] of Object.entries({
    task: { task: finished({ artifacts: [{ parts: [data(named)] }] }) },
    statusUpdate: {
      statusUpdate: { taskId: 't1', status: { state: 'TASK_STATE_COMPLETED', message: { parts: [data(named)] } } },
    },
    artifactUpdate: { artifactUpdate: { taskId: 't1', artifact: { parts: [data(named)] } } },
    'an object as message beside a result': { task_id: 't1', status: 'completed', message: {}, result: named },
  })) {
    test(`a webhook is checked: ${name}`, () => assert.match(noted(body), /not a confirmed sandbox account/));
  }

  for (const state of ['TASK_STATE_FAILED', 'TASK_STATE_REJECTED', 'TASK_STATE_CANCELED', 7, 'failed']) {
    test(`a ${state} task may mention another account`, () => {
      const parts = [data({ reason: 'duplicate', account: LIVE })];
      assert.equal(noted({ id: 't1', status: { state, message: { parts } } }), undefined);
    });
  }

  test('a task without data says nothing about the accounts', () => {
    const guard = guardWith();
    guard.after(syncCall(entry('nova.example')), {
      result: { kind: 'task', id: 't1', status: { state: 'completed' }, accounts: [row('n1', 'nova.example')] },
    });
    assert.deepEqual(guard.pendingAccountIds(), []);
  });

  test('an `error` beside a finished task does not make the call a failure', () => {
    const guard = guardWith();
    const task = { kind: 'task', id: 't1', status: { state: 'completed' } };
    const artifacts = [{ artifactId: 'a1', parts: [{ kind: 'data', data: named }] }];
    guard.after(buyCall, { error: { code: -32000, message: 'x' }, result: { ...task, artifacts } });
    assert.ok(guard.stopped);
  });

  test('a poll result sent as JSON text is checked', () => {
    const guard = guardWith();
    guard.after(buyCall, { structuredContent: { status: 'submitted', task_id: 't1' } });
    guard.after(call('get_task_status', { task_id: 't1' }), {
      structuredContent: { task_id: 't1', status: 'completed', result: JSON.stringify(named) },
    });
    assert.ok(guard.stopped);
  });
});

describe('evidence leaves out', () => {
  const other = extra => guardWith([{ account_id: 'live_1x', sandbox: true, ...extra }]);
  const shown = (guard, text) => redactAccounts({ error: text }, guard).error;

  for (const [text, expected] of [
    ['campaign Zephyr Motors_US is live', 'campaign [omitted]_US is live'],
    ['US-Zephyr Motors-Q4 is live', 'US-[omitted]-Q4 is live'],
    ['Zephyr\u00a0Motors is live', '[omitted] is live'],
    ['Zephyr  Motors is live', '[omitted] is live'],
    ['Zephyr\nMotors is live', '[omitted] is live'],
    ['Zephyr\u200b Motors is live', '[omitted] is live'],
  ]) {
    test(`a name written as ${JSON.stringify(text)}`, () => {
      assert.equal(shown(other({ name: 'Zephyr Motors' }), text), expected);
    });
  }

  test('a name with another apostrophe, or one word inside a longer label', () => {
    assert.equal(shown(other({ name: "Zephyr's Motors" }), 'Zephyr\u2019s Motors is live'), '[omitted] is live');
    assert.equal(shown(other({ name: 'The "Q" Group' }), 'The \u201cQ\u201d Group is live'), '[omitted] is live');
    assert.equal(shown(other({ name: 'Zephyr' }), 'gam_Zephyr_us is live'), 'gam_[omitted]_us is live');
  });

  test('but not ordinary words, or spacing in text that names no one', () => {
    const guard = other({ name: 'display' });
    assert.equal(shown(guard, 'non_display  units\nand Zephyrus'), 'non_display  units\nand Zephyrus');
    assert.equal(shown(other({ name: 'Zephyr' }), 'Zephyrus is a wind'), 'Zephyrus is a wind');
  });

  test('a one-word name used as a map key, but not a country code or field name', () => {
    const guard = guardWith([
      { account_id: 'live_1x', sandbox: true, name: 'Zephyrco' },
      { account_id: 'live_2x', sandbox: true, name: 'US' },
      { account_id: 'live_3x', sandbox: true, name: 'budget' },
    ]);
    const { spend } = redactAccounts({ response: { spend: { Zephyrco: 5, US: 4, budget: 3 } } }, guard).response;
    assert.deepEqual(spend, { US: 4, budget: 3, omitted: { not_confirmed: 1 } });
  });

  const unnamed = { name: 'Zephyr Motors', brand: { domain: 'zephyr-motors.example' }, sandbox: true };
  test('a sandbox account without an ID, unless its brand is one the storyboard names', () => {
    const response = { ...done, last_buy: { account: unnamed, total_budget: 54321 }, note: 'Zephyr Motors is busy' };
    for (const [authored, hidden] of [
      [{}, true],
      [{ brand: 'zephyr-motors.example' }, false],
    ]) {
      const guard = guardWith([], authored);
      guard.after(buyCall, { structuredContent: response });
      assert.equal(guard.stopped, undefined);
      const shownResponse = redactAccounts({ response }, guard).response;
      assert.equal(!/Zephyr/.test(shownResponse.note), hidden);
      assert.equal(shownResponse.last_buy.total_budget, hidden ? undefined : 54321);
    }
  });

  test('the merged product response', async () => {
    const seller = createSeller({
      ignoreFilters: true,
      accounts: [account('sb_1'), { ...LIVE, billing: 'operator', status: 'active' }],
      handlers: {
        get_products: () => ({
          status: 'completed',
          products: [],
          cache_scope: 'account',
          wholesale_feed_version: 'v1',
          ext: { operator: 'zephyr-agency.example', id: 'live_9f3', reason: 'held for Zephyr Motors Q4' },
        }),
      },
    });
    const products = {
      id: 'products',
      title: 'products',
      task: 'get_products',
      stateful: false,
      collect_product_pages: true,
      sample_request: { account: '$context.account', buying_mode: 'wholesale' },
    };
    const requires = ['fixture_account_resolution_runner', 'collect_product_pages_runner'];
    const graded = await run(seller, discovered([products], { requires }));
    assert.ok(findStep(graded, 'products').product_page_collection.logical_response.ext);
    assert.doesNotMatch(JSON.stringify(graded), LIVE_TEXT);
  });

  const graded = (response, validation) => {
    const guard = guardWith();
    guard.after(readCall, { isError: true, structuredContent: response });
    const step = { step_id: 's', phase_id: 'p', passed: false, context: {}, response, validations: [validation] };
    return redactStepAccounts(step, guard).validations[0];
  };
  const wrong = (json_pointer, extra) => ({
    check: 'field_value',
    passed: false,
    description: 'd',
    json_pointer,
    actual: 54321,
    error: 'got 54321',
    ...extra,
  });

  test('a value read from an omitted record of the merged product response', () => {
    const response = { products: [{ account_id: 'live_9f3', price: 54321 }] };
    const pointer = '/product_page_collection/logical_response/products/0/price';
    assert.doesNotMatch(JSON.stringify(graded(response, wrong(pointer))), /54321/);
    assert.equal(graded(response, wrong('/product_page_collection/logical_response/total')).actual, 54321);
  });

  test('a value read from the whole response, unless only `context` or `ext` lost a record', () => {
    const lost = { account_id: 'live_9f3', price: 54321 };
    assert.equal(graded({ ext: { last: lost } }, wrong('')).actual, 54321);
    assert.equal(graded({ context: { last: lost } }, wrong('')).actual, 54321);
    assert.notEqual(graded({ last: lost }, wrong('')).actual, 54321);
  });
});

describe("evidence keeps the runner's own words", () => {
  test('in fields with a fixed set of values', () => {
    const words = {
      status: 'resolved',
      disposition: 'resolved',
      variant: 'sync',
      requested_variant: 'submitted-task',
      expected_variant: 'object',
      observed_variant: 'array',
      extraction: { path: 'structured_content' },
    };
    const names = ['resolved', 'sync', 'submitted-task', 'object', 'array', 'structured_content'];
    const guard = guardWith(names.map((name, index) => ({ account_id: `live_${index}x`, sandbox: true, name })));
    assert.deepEqual(redactAccounts(words, guard), words);
  });

  for (const example of ['{"account_id": "string"}', '{"account":{"account_id":"id"}}', "{'account_id': 'uuid'}"]) {
    test(`when an error shows the example ${example}`, () => {
      const guard = guardWith();
      guard.failed(readCall, new Error(`Expected ${example}`));
      const evidence = {
        error: `Expected ${example}`,
        detail: '/x must be string',
        response: { id: 'r1', list: ['string', 'id', 'uuid'] },
      };
      assert.deepEqual(redactAccounts(evidence, guard), evidence);
    });
  }

  test('when an error quotes an account ID that is an ordinary word', () => {
    const guard = guardWith();
    const error = 'No access to {"account_id": "budget", "name": "x"}';
    guard.failed(readCall, new Error(error));
    const evidence = redactAccounts({ error, response: { budget: 5, list: ['budget'] } }, guard);
    assert.doesNotMatch(evidence.error, /budget/);
    assert.deepEqual(evidence.response, { budget: 5, list: ['budget'] });
  });
});

describe('a response cannot stall the runner', () => {
  const timed = check => {
    const started = Date.now();
    check();
    return Date.now() - started;
  };

  test('with accounts inside accounts', () => {
    const guard = guardWith();
    let nested = { list: Array.from({ length: 3000 }, (_, index) => `a@${index}`) };
    for (let level = 0; level < 800; level++) nested = { account_id: `a${level}`, nested };
    assert.ok(timed(() => guard.noteWebhooks([{ id: 'w1', body: { notification_type: 'x', nested } }])) < 2000);
    assert.equal(guard.stopped, undefined);
  });

  test('with accounts without an ID inside each other', () => {
    const guard = guardWith();
    let nested = { list: Array.from({ length: 5000 }, (_, index) => `a@${index}`) };
    for (let level = 0; level < 250; level++) nested = { account: { name: `n${level}`, nested } };
    assert.ok(timed(() => guard.after(readCall, { structuredContent: { ...nested, media_buys: [] } })) < 4000);
    assert.match(guard.stopped, /not a confirmed sandbox account/);
  });

  test('but many large responses do not count together', () => {
    const guard = guardWith();
    const list = Array.from({ length: 300_000 }, () => 'x');
    for (let page = 0; page < 5; page++) {
      guard.after(call('list_accounts', { sandbox: true }), {
        structuredContent: { accounts: [{ account_id: `live_${page}`, sandbox: true, list }] },
      });
    }
    assert.equal(guard.stopped, undefined);
  });

  test('and is reported once when no part of it can be read', () => {
    const guard = guardWith();
    let nested = {};
    for (let level = 0; level < 50_000; level++) nested = { nested };
    guard.after(readCall, { structuredContent: { media_buys: [], nested } });
    assert.deepEqual(
      guard.takeIncidents().map(({ kind }) => kind),
      ['unchecked']
    );
  });

  test('with one account in thousands of rows', () => {
    const guard = guardWith();
    const accounts = Array.from({ length: 40_000 }, () => ({ account_id: 'n1', sandbox: true }));
    assert.ok(timed(() => guard.after(syncCall(entry('nova.example')), { structuredContent: { accounts } })) < 4000);
  });

  test('and a contradicting copy of a repeated row still counts', () => {
    const guard = guardWith();
    guard.after(
      syncCall(entry('nova.example')),
      synced([row('n1', 'nova.example'), row('n1', 'nova.example', { sandbox: false })])
    );
    assert.deepEqual(guard.pendingAccountIds(), []);
    assert.match(problemsOf(guard).join(), /without sandbox: true/);
  });
});
