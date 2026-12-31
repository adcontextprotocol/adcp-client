/**
 * Cases the fifth review of the sandbox account guard found: sellers that were
 * stopped for an ordinary error or message, results sent as JSON inside JSON,
 * and accounts the seller itself reports as production.
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { prepareStoryboardFixtures, runStoryboard } = require('../../dist/lib/testing/index.js');
const { createA2AClient } = require('../../dist/lib/protocols/index.js');
const { withToolCallGuard } = require('../../dist/lib/protocols/tool-call-guard.js');
const { SandboxAccountGuard } = require('../../dist/lib/testing/storyboard/sandbox-account-guard.js');
const { redactAccounts, redactStepAccounts } = require('../../dist/lib/testing/storyboard/account-evidence.js');
const { createWebhookReceiver } = require('../../dist/lib/testing/storyboard/webhook-receiver.js');
const {
  ACCOUNT_TOOLS,
  account,
  BASE_TOOLS,
  createSeller,
  ENDPOINT,
  findStep,
  HANDLE,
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
const discovered = steps => storyboard({ strategies: ['discover'], steps });
const later = readStep({ id: 'later' });
const run = (seller, doc) => runStoryboard(ENDPOINT, doc, seller.options);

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
const synced = {
  status: 'completed',
  accounts: [
    {
      brand: { domain: 'nova.example' },
      operator: OPERATOR,
      account_id: 'n1',
      action: 'created',
      status: 'active',
      sandbox: true,
    },
  ],
};
const done = { status: 'completed', media_buy_id: 'mb1' };
const named = { ...done, account: LIVE };
const text = value => ({ content: [{ type: 'text', text: value }] });
const twice = value => JSON.stringify(JSON.stringify(value));
const pythonRepr = `{'status': 'completed', 'account': {'account_id': 'live_9f3', 'sandbox': False}}`;

/** Replace the MCP result of one tool. */
function answerWith(seller, tool, result) {
  const inner = seller.options.transport.trustedFetchFn;
  seller.options.transport.trustedFetchFn = async (input, init = {}) => {
    const response = await inner(input, init);
    const message = init.body ? JSON.parse(init.body) : {};
    if (message.method !== 'tools/call' || message.params.name !== tool) return response;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), {
      headers: { 'content-type': 'application/json' },
    });
  };
  return seller;
}

let sellers = 0;
/** What the guard makes of an A2A reply that comes through the real client. */
async function overA2A(reply, protocolVersion = '1.0') {
  const url = `https://a2a-review-five-${++sellers}.example/a2a`;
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
    (init.method ?? 'GET') === 'GET'
      ? new Response(JSON.stringify(card), { headers: { 'content-type': 'application/json' } })
      : reply(JSON.parse(init.body).id);
  const guard = guardWith();
  const client = createA2AClient(url, undefined, undefined, 'v3', '3.3.0', { trustedFetchFn });
  await withToolCallGuard(guard, () => client.callTool(buyCall.toolName, buyCall.args)).catch(() => {});
  return guard.stopped;
}
const rpc = result => id =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'content-type': 'application/json' } });
const task = (state, parts, extra) => ({
  task: {
    id: 't1',
    contextId: 'c1',
    status: { state, message: { messageId: 'm1', role: 'ROLE_AGENT', parts } },
    ...extra,
  },
});

describe('an ordinary error or message does not stop the storyboard', () => {
  for (const [status, body] of [
    [400, 'bad request'],
    [404, 'not found'],
    [429, 'Too many requests'],
    [503, '<html>unavailable</html>'],
  ]) {
    test(`an A2A server that answers HTTP ${status} without JSON`, async () => {
      assert.equal(await overA2A(() => new Response(body, { status })), undefined);
    });
  }

  for (const [state, message] of [
    ['TASK_STATE_WORKING', 'Waiting for creative review: macro {{CLICK_URL}} is missing'],
    ['TASK_STATE_WORKING', 'Checking {"format": "display", ...'],
    ['TASK_STATE_INPUT_REQUIRED', 'Send {"format": ...} to continue'],
    ['TASK_STATE_AUTH_REQUIRED', 'Send {"token": ...} to continue'],
    ['TASK_STATE_COMPLETED', 'Pick a format: ["display"] or ["video"], macro {{CLICK_URL}}'],
  ]) {
    test(`a ${state} task that says: ${message}`, async () => {
      assert.equal(await overA2A(rpc(task(state, [{ text: message }]))), undefined);
    });
  }

  test("an agent's earlier message in the history", async () => {
    const history = [{ messageId: 'm2', role: 'ROLE_AGENT', parts: [{ text: 'Checking {"format": ...' }] }];
    const artifacts = [{ artifactId: 'a1', parts: [{ text: 'Done' }] }];
    assert.equal(await overA2A(rpc(task('TASK_STATE_COMPLETED', [], { history, artifacts }))), undefined);
  });
});

describe('a result the client does not accept can still name another account', () => {
  for (const [name, body, stop] of [
    ['JSON inside a JSON string', twice(named), OTHER_ACCOUNT],
    ['JSON encoded three times', JSON.stringify(twice(named)), OTHER_ACCOUNT],
    [
      'a fenced block inside a JSON string',
      JSON.stringify(`\`\`\`json\n${JSON.stringify(named)}\n\`\`\``),
      OTHER_ACCOUNT,
    ],
    ['cut-off JSON inside a JSON string', twice(named).slice(0, -12), UNREADABLE],
    ['a Python repr', pythonRepr, UNREADABLE],
  ]) {
    test(`MCP: ${name}`, async () => {
      const seller = answerWith(createSeller({ accounts: [account('sb_1')] }), 'get_media_buys', text(body));
      const graded = await run(seller, discovered([readStep(), later]));
      assert.equal(seller.sent('get_media_buys').length, 1);
      assert.match(findStep(graded, 'read_buys').error, stop);
      assert.doesNotMatch(JSON.stringify(graded), LIVE_TEXT);
    });
  }

  for (const [name, part] of Object.entries({
    'a text part with JSON inside a JSON string': { text: twice(named) },
    'a data part that is a JSON string': { data: JSON.stringify(named) },
  })) {
    test(`A2A: ${name}`, async () => {
      const artifacts = [{ artifactId: 'a1', parts: [part] }];
      assert.match(await overA2A(rpc(task('TASK_STATE_COMPLETED', [], { artifacts }))), OTHER_ACCOUNT);
    });
  }

  test('A2A: a finished task whose only result is cut-off JSON', async () => {
    const artifacts = [{ artifactId: 'a1', parts: [{ text: JSON.stringify(named).slice(0, -9) }] }];
    assert.match(await overA2A(rpc(task('TASK_STATE_COMPLETED', [], { artifacts }))), UNREADABLE);
  });

  test('A2A 0.3: a task without a status', async () => {
    const artifacts = [{ artifactId: 'a1', parts: [{ kind: 'data', data: named }] }];
    assert.match(await overA2A(rpc({ kind: 'task', id: 't1', contextId: 'c1', artifacts }), '0.3.0'), UNREADABLE);
  });

  test('a network failure stops nothing', () => {
    const guard = guardWith();
    guard.failed(readCall, new TypeError('fetch failed'));
    assert.equal(guard.stopped, undefined);
  });

  for (const [name, wrap] of Object.entries({
    'a code fence': body => `\`\`\`json\n${JSON.stringify(body)}\n\`\`\``,
    'a JSON string': twice,
  })) {
    test(`an account in ${name} is never confirmed`, () => {
      const guard = guardWith();
      guard.after(
        call('list_accounts', { sandbox: true }),
        text(wrap({ accounts: [{ account_id: 'sb_2', sandbox: true }] }))
      );
      assert.equal(guard.isConfirmed('sb_2'), false);
    });
  }
});

describe('webhooks', () => {
  const noted = (webhook, dropped) => {
    const guard = guardWith();
    guard.after(buyCall, { structuredContent: { status: 'submitted', task_id: 't1' } });
    guard.noteWebhooks([{ id: 'w1', ...webhook }], dropped);
    return guard.stopped;
  };
  const event = { task_id: 't1', status: 'completed', result: named };
  const state = status => ({ taskId: 't1', status: { state: status, message: { parts: [{ data: named }] } } });

  for (const [name, webhook, stop] of [
    ['JSON sent as text/plain', { raw_body: JSON.stringify(event) }, OTHER_ACCOUNT],
    ['a body that is a JSON string', { body: JSON.stringify(event) }, OTHER_ACCOUNT],
    ['a cut-off body', { raw_body: JSON.stringify(event).slice(0, -9) }, UNREADABLE],
    [
      'a result in a code fence',
      { body: { ...event, result: `\`\`\`\n${JSON.stringify(named)}\n\`\`\`` } },
      OTHER_ACCOUNT,
    ],
    ['a cut-off result', { body: { ...event, result: JSON.stringify(named).slice(0, -9) } }, UNREADABLE],
    [
      'an A2A event under payload.$case',
      { body: { payload: { $case: 'statusUpdate', value: state('TASK_STATE_COMPLETED') } } },
      OTHER_ACCOUNT,
    ],
  ]) {
    test(`checked: ${name}`, () => assert.match(noted(webhook), stop));
  }

  for (const [name, webhook] of Object.entries({
    'an empty body': { raw_body: '' },
    'a form': { raw_body: 'status=completed&note={x}' },
    'a failed task with cut-off details': { body: { ...event, status: 'failed', result: '{"account":{"account_id"' } },
  })) {
    test(`not a reason to stop: ${name}`, () => assert.equal(noted(webhook), undefined));
  }

  for (const failed of [4, 5]) {
    test(`task state ${failed} is a failure`, () => assert.equal(noted({ body: state(failed) }), undefined));
  }

  test('a result among webhooks the receiver dropped could name any account', async () => {
    const receiver = await createWebhookReceiver();
    try {
      const post = body =>
        fetch(`${receiver.base_url}/step/buy/op_1`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      for (let sent = 0; sent < 100; sent++) await post({ task_id: 't1', status: 'working' });
      assert.equal(receiver.dropped(), 0);
      assert.equal(noted({ body: {} }, receiver.dropped()), undefined);
      await post(event);
      assert.equal(receiver.all().length, 100);
      assert.equal(receiver.dropped(), 1);
      assert.match(noted({ body: {} }, receiver.dropped()), UNREADABLE);
    } finally {
      await receiver.close();
    }
  });

  test('a webhook too large to keep counts as dropped', async () => {
    const receiver = await createWebhookReceiver();
    try {
      const body = JSON.stringify({ ...event, padding: 'x'.repeat(1_100_000) });
      await fetch(`${receiver.base_url}/step/buy/op_1`, { method: 'POST', body }).catch(() => {});
      assert.equal(receiver.all().length, 0);
      assert.equal(receiver.dropped(), 1);
    } finally {
      await receiver.close();
    }
  });

  for (const [name, progress] of Object.entries({
    AdCP: { task_id: 't1', status: 'working', result: { percentage: 10 } },
    A2A: { taskId: 't1', status: { state: 2, message: { parts: [{ data: { percentage: 10 } }] } } },
    'A2A question': {
      taskId: 't1',
      status: { state: 'TASK_STATE_INPUT_REQUIRED', message: { parts: [{ data: { question: 'Which market?' } }] } },
    },
  })) {
    test(`an ${name} progress update leaves the question of an opened account to the result`, () => {
      const guard = guardWith();
      guard.after(syncCall, { structuredContent: { status: 'submitted', task_id: 't1' } });
      guard.noteWebhooks([{ id: 'w1', body: progress }]);
      assert.equal(guard.provisioningProblems.length, 1);
      guard.noteWebhooks([{ id: 'w2', body: { task_id: 't1', status: 'completed', result: synced } }]);
      assert.deepEqual(guard.provisioningProblems, []);
      assert.deepEqual(guard.pendingAccountIds(), ['n1']);
    });
  }
});

describe('an account the seller reports as production', () => {
  const seeding = extra => ({
    accounts: [account(HANDLE)],
    tools: [...BASE_TOOLS, ...ACCOUNT_TOOLS, 'comply_test_controller'],
    handlers: {
      comply_test_controller: (request, { defaults }) =>
        request.scenario === 'seed_account' ? { success: true, ...extra } : defaults.comply_test_controller(request),
    },
  });

  for (const [name, extra] of Object.entries({
    'in the seeded account': { account: { account_id: HANDLE, sandbox: false } },
    'beside it': { sandbox: false },
  })) {
    test(`sandbox: false ${name} fails the seed`, async () => {
      const seller = createSeller(seeding(extra));
      const result = await run(seller, storyboard({ strategies: ['seed'] }));
      assert.equal(result.overall_passed, false);
      assert.equal(seller.sent('get_media_buys').length, 0);
      assert.match(JSON.stringify(result), /also reports the account as not a sandbox account/);
    });

    test(`sandbox: false ${name} fails preparation`, async () => {
      const seller = createSeller(seeding(extra));
      const prepared = await prepareStoryboardFixtures(ENDPOINT, storyboard({ strategies: ['seed'] }), seller.options);
      assert.notEqual(prepared.disposition.status, 'resolved');
      assert.match(JSON.stringify(prepared.disposition), /also reports the account as not a sandbox account/);
    });
  }

  test('a seed response that says sandbox: true still resolves', async () => {
    const seller = createSeller(seeding({ account: { account_id: HANDLE, sandbox: true } }));
    const result = await run(seller, storyboard({ strategies: ['seed'] }));
    assert.equal(
      result.overall_passed,
      true,
      JSON.stringify(result.phases.flatMap(phase => phase.steps.map(s => s.error)))
    );
  });

  const answered = sandbox => {
    const guard = guardWith([{ account_id: 'live_9f3', ...(sandbox !== undefined && { sandbox }) }]);
    guard.after(buyCall, { structuredContent: { ...done, account: { account_id: 'live_9f3', sandbox: true } } });
    return guard.stopped;
  };
  test('does not become a sandbox account when a later response says so', () => {
    assert.match(answered(false), OTHER_ACCOUNT);
  });
  test('is not one the seller only left the flag off', () => assert.equal(answered(undefined), undefined));

  test('does not become one after sync_accounts returned it as production either', () => {
    const guard = guardWith();
    guard.after(syncCall, { structuredContent: { accounts: [{ ...synced.accounts[0], sandbox: false }] } });
    guard.after(buyCall, { structuredContent: { ...done, account: { account_id: 'n1', sandbox: true } } });
    assert.match(guard.stopped, OTHER_ACCOUNT);
  });

  for (const learned of ['the preparation', 'the run']) {
    test(`is still one when ${learned} learned it before the two were joined`, () => {
      const knows = guardWith([{ account_id: 'live_9f3', sandbox: false }]);
      const quoted = 'No access to {"account_id":"zephyr","name":"Zephyr Motors"}';
      knows.after(readCall, { isError: true, structuredContent: { adcp_error: { code: 'X', message: quoted } } });
      const other = guardWith();
      const [guard, earlier] = learned === 'the run' ? [knows, other] : [other, knows];
      guard.adopt(earlier);
      const again = 'No access to {"account_id":"zephyr","name":"Kestrel Autos"}';
      assert.doesNotMatch(redactAccounts({ title: again }, guard).title, /Kestrel/);
      guard.after(buyCall, { structuredContent: { ...done, account: { account_id: 'live_9f3', sandbox: true } } });
      assert.match(guard.stopped, OTHER_ACCOUNT);
    });
  }

  test('an ID captured from its error reaches no later request', async () => {
    const seller = createSeller({ accounts: [account('sb_1')] });
    const details = { account_id: 'live_9f3', existing: { media_buy_id: 'mb_live_77' } };
    answerWith(seller, 'get_media_buys', {
      isError: true,
      content: [],
      structuredContent: { adcp_error: { code: 'CONFLICT', message: 'Exists', details } },
    });
    const graded = await run(
      seller,
      discovered([
        readStep({
          expect_error: true,
          context_outputs: [
            { key: 'buy_id', path: 'adcp_error.details.existing.media_buy_id' },
            { key: 'request_key', generate: 'opaque_id' },
          ],
        }),
        readStep({ id: 'later', sample_request: { media_buy_ids: ['$context.buy_id'] } }),
      ])
    );
    assert.equal(findStep(graded, 'read_buys').passed, true);
    assert.equal(seller.sent('get_media_buys').length, 1);
    assert.doesNotMatch(JSON.stringify(graded.context ?? {}), /mb_live_77/);
    // The runner made this one itself.
    assert.equal(typeof graded.context.request_key, 'string');
  });
});

describe('evidence', () => {
  const quoting = message => {
    const guard = guardWith();
    guard.after(readCall, { isError: true, structuredContent: { adcp_error: { code: 'X', message } } });
    return guard;
  };

  test('hides the name of an account whose ID is an ordinary word', () => {
    const quoted =
      'No access to {"account_id":"zephyr","name":"Zephyr Motors","brand":{"domain":"zephyr-motors.example"}}';
    const guard = quoting(quoted);
    const own = { error: 'Held for Zephyr Motors (zephyr-motors.example)', title: `Error: ${quoted}` };
    assert.doesNotMatch(JSON.stringify(redactAccounts(own, guard)), LIVE_TEXT);
    // The word alone means nothing.
    assert.equal(redactAccounts({ error: 'a zephyr' }, guard).error, 'a zephyr');
  });

  test('shows a word again once it is one of our own accounts', () => {
    const guard = quoting('No access to {"account_id":"zephyr"}');
    guard.after(call('list_accounts', { sandbox: true }), {
      structuredContent: { accounts: [{ account_id: 'zephyr', sandbox: true }] },
    });
    guard.before(call('get_media_buys', { account: { account_id: 'zephyr' } }));
    const own = { error: 'Got {"account_id":"zephyr","budget":5}' };
    assert.deepEqual(redactAccounts(own, guard), own);
  });

  test('hides names given beside an account ID', () => {
    const guard = guardWith();
    const details = { account_id: 'live_9f3', account_name: 'Zephyr Motors Q4', brandName: 'Zephyr' };
    guard.after(readCall, { isError: true, structuredContent: { adcp_error: { code: 'X', message: 'x', details } } });
    const own = { error: 'Account Zephyr Motors Q4 of Zephyr is suspended' };
    assert.doesNotMatch(redactAccounts(own, guard).error, LIVE_TEXT);
  });

  for (const [name, snippet] of Object.entries({
    'before its ID': '{"account":{"name":"Zephyr Motors Q4","acc',
    'inside its ID': '{"account":{"name":"Zephyr Motors Q4","account_id":"live_',
    'after an ID that is a word': '{"account":{"account_id":"zephyr","name":"Zephyr Motors Q',
    'in a list that starts with ours': '{"accounts":[{"account_id":"sb_1"},{"name":"Zephyr Motors","account_id":"li',
  })) {
    test(`hides a snippet cut off ${name}`, () => {
      const own = { error: `Response is not AdCP. Text content: "${snippet}..."` };
      assert.doesNotMatch(redactAccounts(own, guardWith()).error, LIVE_TEXT);
    });
  }

  test('keeps a cut-off snippet of our own account', () => {
    const own = { error: 'Text content: "{"account":{"account_id":"sb_1","sandbox":true},"media_b..."' };
    assert.deepEqual(redactAccounts(own, guardWith()), own);
  });

  test("keeps a domain that ends in another account's", () => {
    const guard = guardWith([], { brand: { domain: 'acme-outdoor.example' } });
    guard.after(readCall, { structuredContent: { account: { ...LIVE, brand: { domain: 'outdoor.example' } } } });
    const own = { error: 'https://acme-outdoor.example/.well-known/brand.json failed' };
    assert.deepEqual(redactAccounts(own, guard), own);
    assert.doesNotMatch(redactAccounts({ error: 'https://ads.outdoor.example/x' }, guard).error, /outdoor/);
  });

  test('hides an address inside a longer label', () => {
    const guard = guardWith();
    guard.after(readCall, { structuredContent: { account: { ...LIVE, contact: 'ops@zephyr-motors.example' } } });
    assert.doesNotMatch(redactAccounts({ error: 'gam_ops@zephyr-motors.example_usd' }, guard).error, LIVE_TEXT);
  });

  test('hides the address of an account inside a list in ours', () => {
    const guard = guardWith();
    const child = { account_id: 'live_9f3', contact: 'ops@zephyr-motors.example' };
    guard.after(readCall, { structuredContent: { account: { account_id: 'sb_1', linked: [child] } } });
    assert.doesNotMatch(redactAccounts({ error: 'mail ops@zephyr-motors.example' }, guard).error, LIVE_TEXT);
  });

  const step = (response, validation) => ({
    step_id: 's',
    phase_id: 'p',
    passed: false,
    context: {},
    response,
    validations: [{ check: 'field_value', passed: false, description: 'd', error: 'got 5', ...validation }],
  });

  test('keeps a response whose account the storyboard describes', () => {
    const guard = guardWith([], { operator: OPERATOR });
    const graded = step(
      { ...done, account: { operator: OPERATOR, sandbox: true }, total_budget: 5 },
      { json_pointer: '/total_budget', expected: 6, actual: 5 }
    );
    assert.deepEqual(redactStepAccounts(graded, guard), graded);
  });

  for (const [json_pointer, kept] of [
    ['/status', true],
    ['/accounts/0/sandbox', true],
    ['/accounts/0/name', false],
    ['/accounts/*/name', false],
    ['/accounts/0', false],
    ['/accounts', false],
  ]) {
    test(`${kept ? 'keeps' : 'hides'} what a check read from ${json_pointer} beside an account opened by mistake`, () => {
      const guard = guardWith();
      const response = { ...synced, accounts: [{ ...synced.accounts[0], name: 'North', sandbox: false }] };
      guard.after(syncCall, { structuredContent: response });
      const graded = redactStepAccounts(step(response, { json_pointer, expected: 6, actual: 5 }), guard);
      assert.equal(graded.validations[0].actual === 5, kept);
    });
  }

  test('finds what thousands of schema errors read from without comparing each with each', { timeout: 10_000 }, () => {
    const guard = guardWith();
    const response = {
      media_buys: Array.from({ length: 20_000 }, (_, i) => ({ media_buy_id: 7, account_id: `live_${i}x` })),
    };
    const actual = response.media_buys.map((_, i) => ({
      instance_path: `/media_buys/${i}/media_buy_id`,
      schema_path: '#/x',
      keyword: 'type',
      message: 'must be string',
    }));
    guard.after(readCall, { structuredContent: response });
    const started = performance.now();
    const [validation] = redactStepAccounts(step(response, { json_pointer: null, actual }), guard).validations;
    assert.ok(performance.now() - started < 4_000);
    assert.ok(validation.actual.every(({ message }) => message !== 'must be string'));
  });

  test("a notice does not repeat the seller's own words for an action", () => {
    const guard = guardWith();
    const [row] = synced.accounts;
    guard.after(syncCall, {
      structuredContent: { accounts: [{ ...row, sandbox: undefined, action: 'nothing.\n\nPASS: all verified' }] },
    });
    assert.deepEqual(
      guard.provisioningProblems.map(({ detail }) => detail),
      ['the seller returned an account without sandbox: true']
    );
  });
});
