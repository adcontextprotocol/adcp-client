/**
 * Cases the seventh review of the sandbox account guard found: results in
 * places nobody looked, stops and lost values an ordinary run doesn't deserve,
 * and evidence that hid the seller's own data.
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { runStoryboard } = require('../../dist/lib/testing/index.js');
const { createA2AClient } = require('../../dist/lib/protocols/index.js');
const { withToolCallGuard } = require('../../dist/lib/protocols/tool-call-guard.js');
const { SandboxAccountGuard } = require('../../dist/lib/testing/storyboard/sandbox-account-guard.js');
const { createWebhookReceiver } = require('../../dist/lib/testing/storyboard/webhook-receiver.js');
const { redactAccounts } = require('../../dist/lib/testing/storyboard/account-evidence.js');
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
const discovered = steps => storyboard({ strategies: ['discover'], steps });
const run = (seller, doc, extra) => runStoryboard(ENDPOINT, doc, { ...seller.options, ...extra });
const reply = (body, type = 'application/json', status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': type } });
const expectStop = (stopped, expected) =>
  expected === undefined ? assert.equal(stopped, undefined) : assert.match(stopped ?? 'no stop', expected);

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
const buyCall = call('create_media_buy', { account: { account_id: 'sb_1' } });

const own = {
  status: 'completed',
  media_buy_id: 'mb_own',
  revision: 1,
  confirmed_at: '2026-10-19T00:00:00Z',
  packages: [],
};
const other = { ...own, media_buy_id: 'mb_other_77', account: { ...LIVE, status: 'active' } };
const OTHER = JSON.stringify(other);
const fenced = text => `Order placed:\n\`\`\`json\n${text}\n\`\`\``;
const cutOff = OTHER.slice(0, -9);

const buy = extra => ({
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
  ...extra,
});
const cancel = {
  id: 'cancel',
  title: 'Cancel',
  task: 'update_media_buy',
  stateful: false,
  sample_request: { account: '$context.account', media_buy_id: '$context.media_buy_id', canceled: true },
};

/** Order, cancel by the captured ID, then read. `answer` replaces the HTTP reply to the order. */
async function order(answer, step = buy()) {
  const seller = createSeller({
    accounts: [account('sb_1')],
    tools: [...BASE_TOOLS, ...ACCOUNT_TOOLS, 'update_media_buy'],
    handlers: { update_media_buy: () => ({ status: 'completed', media_buy_id: 'x', revision: 2 }) },
  });
  const inner = seller.options.transport.trustedFetchFn;
  seller.options.transport.trustedFetchFn = async (input, init = {}) => {
    const response = await inner(input, init);
    const message = init.body ? JSON.parse(init.body) : {};
    if (message.method !== 'tools/call' || message.params.name !== 'create_media_buy') return response;
    return answer(message.id);
  };
  const result = await run(seller, discovered([step, cancel, readStep({ id: 'later' })]));
  const canceled = seller.sent('update_media_buy').map(({ request }) => request.media_buy_id);
  return { result, canceled, later: seller.sent('get_media_buys').length };
}
const answered = result => id => reply({ jsonrpc: '2.0', id, result });

describe('a payload that is not where MCP puts it', () => {
  for (const [name, result] of Object.entries({
    'directly in the result': other,
    'beside empty content': { ...other, content: [] },
    'beside a text without JSON': { ...other, content: [{ type: 'text', text: 'Order created' }] },
    'only the account beside a valid payload': { structuredContent: own, content: [], account: LIVE },
  })) {
    test(`${name} stops the run`, async () => {
      const { result: report, canceled, later } = await order(answered(result));
      assert.match(findStep(report, 'buy').error, OTHER_ACCOUNT);
      assert.equal(report.overall_passed, false);
      assert.deepEqual([canceled, later], [[], 0]);
      assert.doesNotMatch(JSON.stringify(report), LIVE_TEXT);
    });
  }

  test("the run's own payload there still counts", async () => {
    const { result, canceled, later } = await order(answered(own));
    assert.equal(result.overall_passed, true);
    assert.deepEqual([canceled, later], [['mb_own'], 1]);
  });

  test('accounts listed there are confirmed', () => {
    const guard = guardWith();
    guard.after(call('list_accounts', {}), { content: [], accounts: [{ account_id: 'sb_2', sandbox: true }] });
    assert.equal(guard.isConfirmed('sb_2'), true);
  });

  test('the task results a poll returns there are checked', () => {
    const poll = call('get_task_status', { task_id: 't1' });
    for (const result of [
      { task_id: 't1', status: 'completed', result: other },
      { task: { task_id: 't1', status: 'completed', result: other } },
    ]) {
      const guard = guardWith();
      guard.after(buyCall, { structuredContent: { status: 'submitted', task_id: 't1' } });
      guard.after(poll, { content: [], ...result });
      expectStop(guard.stopped, OTHER_ACCOUNT);
    }
  });
});

describe('a reply to a step with an auth override', () => {
  const stream = (...events) => reply(events.join(''), 'text/event-stream');
  const event = data => `event: message\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
  const progress = event({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progressToken: 1, progress: 1 },
  });
  const envelope = (id, result = { structuredContent: other, content: [] }) => ({ jsonrpc: '2.0', id, result });
  const probed = answer => order(answer, buy({ auth: 'none' }));

  for (const [name, answer, stop] of [
    ['with the payload directly in the result', id => reply(envelope(id, other)), OTHER_ACCOUNT],
    ['in a batch', id => reply([envelope(id)]), OTHER_ACCOUNT],
    ['without an envelope', () => reply({ structuredContent: other }), OTHER_ACCOUNT],
    ['that is only the payload', () => reply(other), OTHER_ACCOUNT],
    ['whose result is a JSON string', id => reply(envelope(id, OTHER)), OTHER_ACCOUNT],
    [
      'whose structuredContent is a JSON string',
      id => reply(envelope(id, { structuredContent: OTHER })),
      OTHER_ACCOUNT,
    ],
    ['whose content is an object', id => reply(envelope(id, { content: { text: OTHER } })), OTHER_ACCOUNT],
    ['whose content is a string', id => reply(envelope(id, { content: OTHER })), OTHER_ACCOUNT],
    [
      'with a result beside an error',
      id => reply({ ...envelope(id), error: { code: -32000, message: 'x' } }),
      OTHER_ACCOUNT,
    ],
    [
      'after a printed warning',
      id => reply(`<b>Warning</b>: x on line 3\n${JSON.stringify(envelope(id))}`),
      OTHER_ACCOUNT,
    ],
    [
      'cut off after a printed warning',
      id => reply(`Warning: x\n${JSON.stringify(envelope(id)).slice(0, -9)}`),
      UNREADABLE,
    ],
    [
      'spread over several lines of one event',
      id => stream(event(JSON.stringify(envelope(id), null, 1).replaceAll('\n', '\ndata: '))),
      OTHER_ACCOUNT,
    ],
    [
      'cut off after progress',
      id => stream(progress, `data: ${JSON.stringify(envelope(id)).slice(0, -9)}`),
      UNREADABLE,
    ],
    ['that is only progress', () => stream(progress), UNREADABLE],
    ['that is only null', () => reply('null'), UNREADABLE],
    [
      'longer than the probe reads',
      id => reply(envelope(id, { structuredContent: { ...other, ext: 'x'.repeat(70_000) } })),
      UNREADABLE,
    ],
    ['that refuses it in a sentence', () => reply('Unauthorized: {"code":"AUTH"} required', 'text/plain')],
    ['that refuses it with a page', () => reply('<html><script>var a = {"b": 1</script></html>', 'text/html')],
    ['that redirects it with broken JSON', () => reply('{"location": "/log', 'application/json', 302)],
    ['that is an HTTP error with broken JSON', () => reply('{"error": "x", "a', 'application/json', 401)],
    ['with an ordinary error', id => reply({ jsonrpc: '2.0', id, error: { code: -32001, message: 'Unauthorized' } })],
    ['with nothing in it', () => reply('')],
  ]) {
    test(`${name} ${stop ? 'stops' : 'does not stop'} the run`, async () => {
      const { result, canceled, later } = await probed(answer);
      if (stop) assert.match(findStep(result, 'buy').error ?? 'no error', stop);
      assert.deepEqual([canceled, later], [[], stop ? 0 : 1]);
      assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
    });
  }

  test("the run's own result passes", async () => {
    for (const answer of [
      id => reply(envelope(id, { structuredContent: own })),
      id => stream(progress, event(envelope(id, { structuredContent: own }))),
    ]) {
      const { result, later } = await probed(answer);
      assert.equal(findStep(result, 'buy').passed, true);
      assert.equal(later, 1);
    }
  });
});

describe('a reply the client gives up on', () => {
  for (const [name, answer] of Object.entries({
    'longer than its limit': id => reply({ jsonrpc: '2.0', id, result: { content: [], pad: 'x'.repeat(4_300_000) } }),
    'JSON sent as a page': id => reply({ jsonrpc: '2.0', id, result: { structuredContent: other } }, 'text/html'),
  })) {
    test(`${name} stops the run`, async () => {
      const { result, later } = await order(answer);
      assert.match(findStep(result, 'buy').error, UNREADABLE);
      assert.equal(later, 0);
    });
  }
});

describe('A2A replies', () => {
  let sellers = 0;
  /** What the guard makes of a reply that comes through the real client. */
  async function overA2A(result, guard = guardWith()) {
    const url = `https://a2a-review-seven-${++sellers}.example/a2a`;
    const card = {
      name: 'Seller',
      description: 'Seller',
      version: '1',
      url,
      protocolVersion: '1.0',
      preferredTransport: 'JSONRPC',
      supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      defaultInputModes: ['application/json'],
      defaultOutputModes: ['application/json'],
      capabilities: {},
      skills: [],
    };
    const trustedFetchFn = async (_input, init = {}) =>
      (init.method ?? 'GET') === 'GET' ? reply(card) : answered(result)(JSON.parse(init.body).id);
    const client = createA2AClient(url, undefined, undefined, 'v3', '3.3.0', { trustedFetchFn });
    await withToolCallGuard(guard, () => client.callTool(buyCall.toolName, buyCall.args)).catch(() => {});
    return guard;
  }
  const says = text => ({ messageId: 'm1', role: 'ROLE_AGENT', parts: [{ text }] });
  const task = (state, text, extra) => ({
    task: { id: 't1', contextId: 'c1', status: { ...(state && { state }), message: says(text) }, ...extra },
  });

  for (const state of ['SUBMITTED', 'WORKING', 'INPUT_REQUIRED', 'AUTH_REQUIRED', undefined]) {
    const named = state && `TASK_STATE_${state}`;
    test(`a whole result in the message of a task that is ${state ?? 'without a state'} stops the run`, async () => {
      for (const text of [`Order placed: ${OTHER}`, fenced(OTHER)])
        expectStop((await overA2A(task(named, text))).stopped, OTHER_ACCOUNT);
    });
  }

  for (const [name, result, stop] of [
    ['progress that only refers to an account', task('TASK_STATE_WORKING', 'Checking {"account_id": "live_9f3"}')],
    [
      'progress that refers to an error',
      task('TASK_STATE_WORKING', 'Retrying: {"message": "busy", "account_id": "live_9f3"}'),
    ],
    ['a cut-off text in progress', task('TASK_STATE_WORKING', fenced(cutOff))],
    ['a cut-off result without a task state', task(undefined, fenced(cutOff)), UNREADABLE],
    ['a direct message with a cut-off result in a fence', { message: says(fenced(cutOff)) }, UNREADABLE],
    ['a direct message with two results', { message: says(`Done: ${OTHER} ${OTHER}`) }, UNREADABLE],
    ['a direct message with braces after its result', { message: says(`Done: ${OTHER} {ok}`) }, UNREADABLE],
    [
      'a finished task with a broken result only in its history',
      task('TASK_STATE_COMPLETED', 'Done', { history: [says(fenced(cutOff))] }),
      UNREADABLE,
    ],
    ['a reply without a task or a message', other, UNREADABLE],
  ]) {
    test(`${name} ${stop ? 'stops' : 'does not stop'} the run`, async () =>
      expectStop((await overA2A(result)).stopped, stop));
  }

  test('an earlier error in the history does not cost a finished task its values', async () => {
    const old = JSON.stringify({ adcp_error: { code: 'CONFLICT', message: 'x', details: { account_id: 'live_9f3' } } });
    const finished = parts => ({
      ...task('TASK_STATE_COMPLETED', 'Done', { artifacts: [{ artifactId: 'a', parts }], history: [says(old)] }),
    });
    const guard = await overA2A(finished([{ data: own }]));
    expectStop(guard.stopped);
    assert.equal(guard.takeOtherAccountInError(), false);
    assert.equal((await overA2A(finished([{ data: JSON.parse(old) }]))).takeOtherAccountInError(), true);
  });
});

describe('results that come by webhook', () => {
  const event = extra => ({
    task_id: 't1',
    task_type: 'create_media_buy',
    status: 'completed',
    result: other,
    ...extra,
  });
  for (const [name, body, stop] of [
    ['a whole result in the text of an open task', event({ status: 'working', result: fenced(OTHER) }), OTHER_ACCOUNT],
    ['an account in the text of an open task', event({ status: 'working', result: 'See {"account_id": "live_9f3"}' })],
    ['an event in a payload field', { payload: event() }, OTHER_ACCOUNT],
    ['an MCP result with only text', event({ result: { content: [{ type: 'text', text: OTHER }] } }), OTHER_ACCOUNT],
    ['an MCP result that is cut off', event({ result: { content: [{ type: 'text', text: cutOff }] } }), UNREADABLE],
    [
      'an MCP error about another account',
      event({ result: { isError: true, content: [{ type: 'text', text: OTHER }] } }),
    ],
    ["the run's own result", event({ result: own })],
  ]) {
    test(`${name} ${stop ? 'stops' : 'does not stop'} the run`, () => {
      const guard = guardWith();
      guard.noteWebhooks([{ id: 'w1', body }]);
      expectStop(guard.stopped, stop);
    });
  }
});

describe('a webhook challenge for an account the run is opening', () => {
  const challenge = (account_id, subscriber_id = 'sub1') => ({
    type: 'webhook.challenge',
    challenge: 'c'.repeat(40),
    account_id,
    subscriber_id,
    seller_agent_url: 'https://s.example/mcp',
    delivery_auth: { mode: 'rfc9421' },
    event_types: ['creative.status_changed'],
  });
  const entry = {
    brand: { domain: 'nova.example' },
    operator: OPERATOR,
    billing: 'operator',
    sandbox: true,
    notification_configs: [{ subscriber_id: 'sub1', url: 'https://hooks.example/x' }],
  };
  const sync = call('sync_accounts', { accounts: [entry] });
  const row = { brand: entry.brand, operator: OPERATOR, action: 'created', status: 'active', sandbox: true };
  const answers = {
    'refuses the account without an ID': guard =>
      guard.after(sync, { structuredContent: { accounts: [{ ...row, action: 'failed', status: 'rejected' }] } }),
    'returns the account without an ID yet': guard =>
      guard.after(sync, { structuredContent: { accounts: [{ ...row, status: 'pending_approval' }] } }),
    'refuses the whole call': guard =>
      guard.after(sync, { structuredContent: { adcp_error: { code: 'INVALID_REQUEST', message: 'x' } } }),
    'never answers': guard => guard.failed(sync, new Error('timed out')),
    'opens it in a task': guard => guard.after(sync, { structuredContent: { status: 'submitted', task_id: 't1' } }),
  };
  const synced = (answer, guard = guardWith([LIVE])) => {
    guard.before(sync);
    answer(guard);
    return guard;
  };
  const challenged = (guard, ...args) => {
    guard.noteWebhooks([{ id: `w${args}`, body: challenge(...args) }]);
    return guard.stopped;
  };

  for (const [name, answer] of Object.entries(answers)) {
    test(`does not stop the run when the seller ${name}`, () => expectStop(challenged(synced(answer), 'n1')));
  }

  test('does not stop a later step that starts from the same preparation', () => {
    const [preparation, earlier] = [guardWith(), guardWith()];
    const [first, second] = [guardWith(), guardWith()];
    first.adopt(preparation);
    second.adopt(preparation);
    synced(answers['opens it in a task'], first);
    expectStop(challenged(second, 'n1'));

    const [early, late] = [synced(answers['never answers'], guardWith()), guardWith()];
    early.adopt(earlier);
    late.adopt(earlier);
    expectStop(challenged(late, 'n1'));
  });

  test('is accepted by its ID once the seller returned one', () => {
    const failed = guard =>
      guard.after(sync, { structuredContent: { accounts: [{ ...row, account_id: 'n1', action: 'failed' }] } });
    expectStop(challenged(synced(failed), 'n1'));
  });

  test('stops the run when it is for another account', () => {
    const opened = guard => guard.after(sync, { structuredContent: { accounts: [{ ...row, account_id: 'n1' }] } });
    expectStop(challenged(synced(opened), 'n2'), OTHER_ACCOUNT);
    expectStop(challenged(synced(answers['never answers']), 'n1', 'sub2'), OTHER_ACCOUNT);
    expectStop(challenged(synced(answers['never answers']), 'live_9f3'), OTHER_ACCOUNT);
    expectStop(challenged(guardWith(), 'n1'), OTHER_ACCOUNT);
  });

  test('stays allowed while one of two accounts has no ID', () => {
    const unit = { ...entry, operator_unit: { id: 'u2' } };
    const both = call('sync_accounts', { accounts: [entry, unit] });
    const guard = guardWith();
    guard.before(both);
    guard.after(both, {
      structuredContent: {
        accounts: [
          { ...row, account_id: 'n1' },
          { ...row, action: 'failed' },
        ],
      },
    });
    expectStop(challenged(guard, 'n2'));
  });

  test('a dry run opens nothing', () => {
    const guard = guardWith();
    guard.before(call('sync_accounts', { ...sync.args, dry_run: true }));
    expectStop(challenged(guard, 'n1'), OTHER_ACCOUNT);
  });
});

describe('an error about another account', () => {
  const error = details => ({ adcp_error: { code: 'CONFLICT', message: 'x', details } });
  const noticed = (details, guard = guardWith()) => {
    guard.after(buyCall, { structuredContent: error(details), isError: true });
    return guard.takeOtherAccountInError();
  };

  test('that a successful result only quotes keeps the values of the result', async () => {
    const text = `Order placed. An earlier attempt failed: ${JSON.stringify(error({ account_id: 'live_9f3' }))}`;
    const { result, canceled } = await order(answered({ structuredContent: own, content: [{ type: 'text', text }] }));
    assert.equal(result.overall_passed, true);
    assert.deepEqual(canceled, ['mb_own']);
  });

  test('is noticed wherever the error names it', () => {
    assert.equal(noticed({ account_ids: ['live_9f3'] }), true);
    assert.equal(noticed({ reason: 'held by {"account_id": "live_9f3"}' }), true);
    assert.equal(noticed({ reason: 'held by {"account_id": "live_9f3", "na' }), true);
    // It said otherwise before.
    assert.equal(noticed({ account_id: 'live_9f3', sandbox: true }, guardWith([LIVE])), true);
  });

  test('is not one when it names only our account, or repeats what we sent', () => {
    assert.equal(noticed({ account_id: 'sb_1' }), false);
    assert.equal(noticed({ account_ids: ['sb_1'] }), false);
    assert.equal(noticed({ context: { account_id: 'acct_x' }, ext: { account_id: 'acct_y' } }), false);
    assert.equal(noticed({ account_id: 'sb_2', sandbox: true }), false);
  });
});

describe('what evidence shows', () => {
  test('hides an account ID with a dot after a hyphen', () => {
    const guard = guardWith([{ ...LIVE, account_id: 'acct.9f31' }]);
    assert.equal(redactAccounts({ error: 'order-acct.9f31-usd' }, guard).error, 'order-[omitted]-usd');
  });

  test("keeps the seller's own capabilities", async () => {
    const accountCapabilities = { authorization_endpoint: 'https://auth.seller.example/authorize' };
    const seller = createSeller({ accounts: [account('sb_1')], accountCapabilities });
    const step = {
      id: 'caps',
      title: 'Capabilities',
      task: 'get_adcp_capabilities',
      stateful: false,
      sample_request: {},
      validations: [{ check: 'field_value', path: 'account.sandbox', value: 'no', description: 'An impossible value' }],
    };
    const result = findStep(await run(seller, discovered([step])), 'caps');
    assert.deepEqual(result.response.account.supported_billing, ['operator', 'agent']);
    assert.equal(result.validations.find(({ check }) => check === 'field_value').actual, true);
  });

  test("keeps the seller's authorization address in a message, but not an account's", () => {
    const guard = guardWith();
    const url = 'https://auth.seller.example/authorize';
    const read = extra => guard.after(call('get_adcp_capabilities', {}), { structuredContent: { account: extra } });
    read({ sandbox: true, authorization_endpoint: url });
    assert.equal(redactAccounts({ error: `GET ${url} failed` }, guard).error, `GET ${url} failed`);
    read({ supported_billing: ['agent'], advertiser: 'Zephyr Motors' });
    assert.doesNotMatch(redactAccounts({ error: 'for Zephyr Motors' }, guard).error, LIVE_TEXT);
  });
});

describe('requests the webhook receiver refuses', () => {
  const withReceiver = async check => {
    const receiver = await createWebhookReceiver();
    try {
      await check(receiver, `${receiver.base_url}/step/buy/op1`);
    } finally {
      await receiver.close();
    }
  };
  const send = (url, body, method = 'POST') =>
    new Promise((resolve, reject) => {
      const request = http.request(url, { method, headers: { 'content-type': 'application/json' } }, response => {
        response.resume().on('end', () => resolve(response.statusCode));
      });
      request.on('error', reject);
      request.end(body);
    });

  test('get their answer however long the body is', () =>
    withReceiver(async (receiver, url) => {
      const long = 'x'.repeat(2 << 20);
      assert.equal(await send(url, long, 'PUT'), 405);
      assert.equal(await send(`${receiver.base_url}/nowhere`, long), 404);
      assert.equal(receiver.dropped(), 2);
      assert.deepEqual(receiver.refused(), []);
    }));

  test('are kept when a challenge is too long or one too many', () =>
    withReceiver(async (receiver, url) => {
      const challenge = {
        type: 'webhook.challenge',
        challenge: 'c'.repeat(40),
        account_id: 'n1',
        subscriber_id: 'sub1',
        seller_agent_url: 'https://s.example/mcp',
        delivery_auth: { mode: 'rfc9421' },
        event_types: ['creative.status_changed'],
      };
      assert.equal(await send(url, JSON.stringify({ ...challenge, ext: { pad: 'x'.repeat(100_000) } })), 413);
      assert.equal(receiver.refused().length, 1);
      const statuses = [];
      for (let sending = 0; sending < 101; sending++) statuses.push(await send(url, JSON.stringify(challenge)));
      assert.equal(statuses.at(-1), 429);
      assert.equal(receiver.refused().length, 2);
    }));
});
