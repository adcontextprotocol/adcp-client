/**
 * Cases the eighth review of the sandbox account guard found: values and names
 * of another account that got through, stops an ordinary run doesn't deserve,
 * and replies that kept the runner busy.
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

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

const event = data => `event: message\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
const envelope = (id, result = { structuredContent: other, content: [] }) => ({ jsonrpc: '2.0', id, result });
const conflict = { adcp_error: { code: 'CONFLICT', message: 'x', details: { account_id: 'live_9f3' } } };
const conflictText = { type: 'text', text: `Conflict: ${JSON.stringify(conflict)}` };
/** An order that is expected to fail, and whose result the next step reads `path` from. */
const refusedBuy = path => buy({ expect_error: true, context_outputs: [{ key: 'media_buy_id', path }] });

describe('an account that looks like the capabilities of the seller', () => {
  const account = {
    display_name: 'Zephyr Motors',
    contact: 'cfo@zephyr-motors.example',
    require_operator_auth: true,
    authorization_endpoint: 'https://login.zephyr-motors.example/authorize',
  };

  test('stays out of the report, and so do the values beside it', async () => {
    const details = { media_buy_id: 'mb_other_77', account };
    const error = { adcp_error: { code: 'ACCOUNT_SETUP_REQUIRED', message: 'Connect the account first', details } };
    const { result, canceled, later } = await order(
      answered({ isError: true, structuredContent: error }),
      refusedBuy('adcp_error.details.media_buy_id')
    );
    assert.deepEqual([canceled, later], [[], 1]);
    assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
  });

  test('stops the run in a result', async () => {
    const { result, later } = await order(answered({ structuredContent: { ...own, account } }));
    assert.match(findStep(result, 'buy').error, OTHER_ACCOUNT);
    assert.equal(later, 0);
    assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
  });
});

describe('an error about another account that only the client takes for one', () => {
  for (const [name, result, path] of [
    [
      'a rejected status and data',
      {
        structuredContent: {
          status: 'rejected',
          errors: [{ code: 'CONFLICT', message: 'x' }],
          media_buy_id: 'mb_other_77',
        },
        content: [conflictText],
      },
      'media_buy_id',
    ],
    [
      'success: false and data',
      { structuredContent: { success: false, error_code: 'CONFLICT', media_buy_id: 'mb_other_77' }, _meta: conflict },
      'media_buy_id',
    ],
    [
      'errors and data of its own',
      {
        structuredContent: { errors: [{ code: 'CONFLICT', message: 'x' }], existing_buy: 'mb_other_77' },
        content: [conflictText],
      },
      'existing_buy',
    ],
  ]) {
    test(`keeps its values from the next request with ${name}`, async () => {
      const { result: report, canceled, later } = await order(answered({ content: [], ...result }), refusedBuy(path));
      assert.equal(findStep(report, 'buy').passed, true);
      assert.deepEqual([canceled, later], [[], 1]);
    });
  }

  test('does not stop the run when it is an error field and nothing else', () => {
    const guard = guardWith();
    guard.after(buyCall, { content: [{ type: 'text', text: 'Conflict' }], error: conflict.adcp_error });
    expectStop(guard.stopped);
    assert.equal(guard.takeOtherAccountInError(), true);
  });

  test('still stops the run when the error field is beside a result', () => {
    const guard = guardWith();
    guard.after(buyCall, { content: [], ...other, error: conflict.adcp_error });
    expectStop(guard.stopped, OTHER_ACCOUNT);
  });

  test('is noticed when the result has nothing but quoted text', () => {
    const guard = guardWith();
    guard.after(buyCall, { content: [conflictText] });
    assert.equal(guard.takeOtherAccountInError(), true);
  });

  test('costs nothing when it is beside a successful payload', () => {
    const guard = guardWith();
    guard.after(buyCall, { structuredContent: own, content: [], ...conflict });
    expectStop(guard.stopped);
    assert.equal(guard.takeOtherAccountInError(), false);
  });
});

describe('a webhook challenge once sync_accounts returned an ID for every entry', () => {
  const entry = {
    brand: { domain: 'nova.example' },
    operator: OPERATOR,
    billing: 'operator',
    sandbox: true,
    notification_configs: [{ subscriber_id: 'sub1', url: 'https://hooks.example/x' }],
  };
  const sync = call('sync_accounts', { accounts: [entry] });
  const challenged = (guard, account_id, subscriber_id = 'sub1') => {
    guard.noteWebhooks([{ id: `w${account_id}`, body: { type: 'webhook.challenge', account_id, subscriber_id } }]);
    return guard.stopped;
  };

  for (const [name, parties] of Object.entries({
    'the operator': { brand: entry.brand, operator: 'canonical-operator.example' },
    'the brand': { brand: { domain: 'www.nova.example' }, operator: OPERATOR },
    'no party at all': {},
  })) {
    test(`stops the run for another account, though the row spells ${name} its own way`, () => {
      const guard = guardWith();
      guard.before(sync);
      const row = { ...parties, account_id: 'n1', action: 'created', status: 'active', sandbox: true };
      guard.after(sync, { structuredContent: { accounts: [row] } });
      expectStop(challenged(guard, 'n1'));
      expectStop(challenged(guard, 'n2'), OTHER_ACCOUNT);
    });
  }

  test('stops the run for an account that an error called a production account', () => {
    const guard = guardWith();
    guard.before(sync);
    guard.failed(sync, new Error('timed out'));
    const details = { account: { account_id: 'live_9f3', sandbox: false } };
    guard.after(buyCall, { isError: true, structuredContent: { adcp_error: { code: 'C', message: 'x', details } } });
    expectStop(challenged(guard, 'live_9f3'), OTHER_ACCOUNT);
  });

  test('is accepted for the subscribers of every unanswered request', () => {
    const second = { ...entry, notification_configs: [{ subscriber_id: 'sub2', url: 'https://hooks.example/y' }] };
    const guard = guardWith();
    for (const accounts of [[entry], [second]]) {
      guard.before(call('sync_accounts', { accounts }));
      guard.failed(call('sync_accounts', { accounts }), new Error('timed out'));
    }
    expectStop(challenged(guard, 'n1', 'sub1'));
    expectStop(challenged(guard, 'n2', 'sub2'));
  });
});

describe('a reply to a step with an auth override', () => {
  const stream = (body, status) => reply(body, 'text/event-stream', status);
  const probed = answer => order(answer, buy({ auth: 'none' }));
  const lines = (id, result) => event(JSON.stringify(envelope(id, result), null, 1).replaceAll('\n', '\ndata: '));
  const nested = '['.repeat(30_000) + ']'.repeat(30_000);
  const progress = { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } };
  const refusal = (id, data) => ({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Refused', data } });

  for (const [name, answer, stop] of [
    ['that is JSON labelled as a stream', id => stream(JSON.stringify(envelope(id))), OTHER_ACCOUNT],
    [
      'that starts with a byte-order mark',
      id => stream(`\ufeffdata: ${JSON.stringify(envelope(id))}\n\n${event(progress)}`),
      OTHER_ACCOUNT,
    ],
    ['that has only progress', () => stream(event(progress)), UNREADABLE],
    ['that ends an error with a [DONE] line', id => stream(event(refusal(id)) + event('[DONE]'))],
    ['that is JSON after a byte-order mark', id => reply(`\ufeff${JSON.stringify(envelope(id))}`), OTHER_ACCOUNT],
    [
      'that is a redirect with a result the client reads its own way',
      id => stream(`data: {"x": 1}\n${event(envelope(id))}`.replace('event: message\n', ''), 300),
      UNREADABLE,
    ],
    [
      'with an account beside the result',
      id => reply({ ...envelope(id, { content: [] }), account: LIVE }),
      OTHER_ACCOUNT,
    ],
    ['whose result is a list', id => reply(envelope(id, [other])), OTHER_ACCOUNT],
    ['nested too deeply to read', () => reply(nested), UNREADABLE],
    [
      'with a result nested too deeply to read',
      id => reply(`{"jsonrpc":"2.0","id":${id},"result":{"a":${nested}}}`),
      UNREADABLE,
    ],
    [
      'with one event on several lines that end in CRLF',
      id => stream(lines(id, { structuredContent: own }).replaceAll('\n', '\r\n')),
    ],
    ['that refuses it with a long page', () => reply(`<html>${'x'.repeat(70_000)}`, 'text/html', 401)],
    [
      'that refuses it with a page whose script has a content field',
      () => reply('<!doctype html><script>var page = {"title": "Sign in", "content": load()}</script>', 'text/html'),
    ],
    ['that is an HTTP error about another account', id => reply(envelope(id), 'application/json', 409)],
  ]) {
    test(`${name} ${stop ? 'stops' : 'does not stop'} the run`, async () => {
      const { result, canceled, later } = await probed(answer);
      if (stop) assert.match(findStep(result, 'buy').error ?? 'no error', stop);
      assert.deepEqual([canceled, later], [[], stop ? 0 : 1]);
      assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
    });
  }

  test('keeps the values of an error about another account from the next request', async () => {
    const failure = { isError: true, structuredContent: { ...conflict, existing_buy: 'mb_other_77' } };
    const quiet = {
      isError: true,
      structuredContent: { adcp_error: { code: 'C', message: 'x' }, existing_buy: 'mb_other_77' },
    };
    for (const answer of [
      id => reply(envelope(id, failure)),
      id => reply(envelope(id, failure), 'application/json', 409),
      id => stream(event(envelope(id, quiet)) + event(refusal(id, conflict))),
    ]) {
      const step = { ...refusedBuy('existing_buy'), auth: 'none' };
      const { result, canceled, later } = await order(answer, step);
      assert.deepEqual([canceled, later], [[], 1], String(answer));
      assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
    }
    const { canceled } = await order(id => reply(envelope(id, quiet)), { ...refusedBuy('existing_buy'), auth: 'none' });
    assert.deepEqual(canceled, ['mb_other_77'], 'an error about no account can be captured from');
  });

  test("the run's own result passes before an event that is not JSON", async () => {
    for (const last of ['[DONE]', 'ping', '{"jsonrpc": "2.0", "met']) {
      const { result, canceled } = await probed(id =>
        stream(event(envelope(id, { structuredContent: own })) + event(last))
      );
      assert.equal(findStep(result, 'buy').passed, true);
      assert.deepEqual(canceled, ['mb_own']);
    }
  });

  test('says whether sync_accounts can have opened an account, as it does without the override', async () => {
    const request = { brand: { domain: 'nova.example' }, operator: OPERATOR, billing: 'operator', sandbox: true };
    for (const [answer, opened] of [
      [id => reply({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } }), true],
      [() => reply({ error: 'gateway timeout' }, 'application/json', 504), true],
      [() => reply('gateway timeout', 'text/plain', 504), true],
      [() => reply({ error: 'unauthorized' }, 'application/json', 401), false],
      [() => reply('no', 'text/plain', 401), false],
      [id => reply({ jsonrpc: '2.0', id, error: { code: -32601, message: 'No such tool' } }), false],
    ]) {
      const seller = createSeller({ accounts: [account('sb_1')] });
      const inner = seller.options.transport.trustedFetchFn;
      seller.options.transport.trustedFetchFn = async (input, init = {}) => {
        const message = init.body ? JSON.parse(init.body) : {};
        return message.params?.name === 'sync_accounts' ? answer(message.id) : inner(input, init);
      };
      const step = {
        id: 'sync',
        title: 'Sync',
        task: 'sync_accounts',
        stateful: false,
        auth: 'none',
        sample_request: { accounts: [request] },
      };
      const { notices = [] } = await run(seller, discovered([step, readStep({ id: 'later' })]));
      const warned = notices.some(({ code }) => code === 'production_account_may_have_been_opened');
      assert.equal(warned, opened, String(answer));
    }
  });
});

describe("a seller's own error text", () => {
  for (const code of [-32602, -32000]) {
    test(`that mentions a content type does not stop the run (${code})`, async () => {
      const message = 'creative asset: Unexpected content type: image/bmp';
      const { result, later } = await order(
        id => reply({ jsonrpc: '2.0', id, error: { code, message } }),
        buy({ expect_error: true })
      );
      assert.equal(findStep(result, 'buy').passed, true);
      assert.equal(later, 1);
    });
  }
});

describe('an example in an A2A message', () => {
  let sellers = 0;
  /** What the guard makes of a reply that comes through the real client. */
  async function overA2A(result, guard = guardWith()) {
    const url = `https://a2a-review-eight-${++sellers}.example/a2a`;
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

  const example = '{"account": {"account_id": "acct_123"}, "total_budget": {"amount": 5000}, "packages": []}';
  const reference = JSON.stringify({ account: { brand: BRAND, operator: OPERATOR }, budget: 1000 });

  for (const [name, result, stop] of [
    ['a question with a request in it', task('TASK_STATE_INPUT_REQUIRED', `Which budget? For example ${example}`)],
    ['a question about our own account', task('TASK_STATE_INPUT_REQUIRED', `Confirm ${reference}`)],
    ['progress about an account', task('TASK_STATE_WORKING', 'Checking {"account_id": "live_9f3", "step": "credit"}')],
    [
      'a direct message with blanks to fill in',
      { message: says('I need more. Send {"product_id": "...", "budget": <amount>, "start": ...}') },
    ],
    ['a question after a result', task('TASK_STATE_INPUT_REQUIRED', `Placed ${OTHER}. Continue?`), OTHER_ACCOUNT],
    ['a direct message that is cut off', { message: says(`Placed ${OTHER.slice(0, 90)}...`) }, UNREADABLE],
  ]) {
    test(`${name} ${stop ? 'stops' : 'does not stop'} the run`, async () =>
      expectStop((await overA2A(result)).stopped, stop));
  }
});

describe('an MCP result inside a webhook', () => {
  const sent = (status, result) => {
    const guard = guardWith();
    const body = { task_id: 't1', task_type: 'create_media_buy', status, result };
    guard.noteWebhooks([{ id: 'w1', body }]);
    return guard.stopped;
  };
  const text = value => [{ type: 'text', text: value }];

  test('can have a shortened preview beside its payload', () => {
    const preview = text('Created: {"media_buy_id": "mb_own", "revision": 1, "pack...');
    expectStop(sent('completed', { structuredContent: own, content: preview }));
    expectStop(sent('completed', { structuredContent: other, content: preview }), OTHER_ACCOUNT);
    expectStop(sent('completed', { content: preview }), UNREADABLE);
  });

  test('can report progress while the task is open', () => {
    expectStop(sent('working', { content: text(`Progress: ${cutOff}`) }));
    expectStop(sent('working', { content: text('See {"account_id": "live_9f3"}') }));
    expectStop(sent('working', { content: text(fenced(OTHER)) }), OTHER_ACCOUNT);
    expectStop(sent('working', { content: text(cutOff) }), UNREADABLE);
  });
});

describe('a small reply cannot keep the runner busy', () => {
  const zeros = Array.from({ length: 400_000 }, () => 0);
  const wrap = (levels, inside, layer) => {
    let value = inside;
    for (let level = 0; level < levels; level++) value = layer(value);
    return value;
  };
  const timed = check => {
    const started = Date.now();
    check();
    return Date.now() - started;
  };

  for (const [name, layer] of Object.entries({
    'accounts inside each other': value => ({ account: value }),
    'lists of accounts inside each other': value => ({ account: [value] }),
    'rows of accounts inside each other': value => ({ accounts: [value] }),
  })) {
    test(`with ${name}`, () => {
      const guard = guardWith();
      const body = wrap(500, { zeros }, layer);
      const spent = timed(() => {
        guard.after(buyCall, { content: [], structuredContent: body });
        guard.after(buyCall, { content: [], isError: true, structuredContent: { adcp_error: { code: 'C' }, ...body } });
        redactAccounts({ response: body }, guard);
      });
      assert.ok(spent < 4000, `took ${spent} ms`);
      // An account is not read again as part of the one it is in.
      if (name === 'accounts inside each other') assert.doesNotMatch(guard.stopped ?? '', UNREADABLE);
    });
  }

  for (const field of ['payload', 'task']) {
    test(`with webhook events inside each other in ${field}`, () => {
      const guard = guardWith();
      const body = wrap(1000, { zeros }, value => ({ status: {}, [field]: value }));
      const spent = timed(() => guard.noteWebhooks([{ id: 'w1', body }]));
      assert.ok(spent < 2000, `took ${spent} ms`);
      expectStop(guard.stopped, UNREADABLE);
    });
  }
});

test("another account's domain is not looked for inside the run's own", () => {
  const guard = guardWith([{ ...LIVE, brand: { domain: 'outdoor24.example' } }]);
  const shown = text => redactAccounts({ error: text }, guard).error;
  assert.equal(shown('see https://acme-outdoor24.example/x'), 'see https://acme-outdoor24.example/x');
  assert.equal(shown('see https://outdoor24.example/x'), 'see https://[omitted]/x');
});

test('the webhook receiver stops reading a refused request that never ends', async () => {
  const receiver = await createWebhookReceiver();
  try {
    const chunk = `10000\r\n${'x'.repeat(0x10000)}\r\n`;
    const answer = await new Promise((resolve, reject) => {
      let received = '';
      const socket = net.connect(new URL(receiver.base_url).port, '127.0.0.1');
      const timer = setTimeout(() => reject(new Error('still reading')), 5000);
      const send = () => {
        if (socket.destroyed) return;
        if (socket.write(chunk)) setImmediate(send);
        else socket.once('drain', send);
      };
      socket.on('data', data => (received += data));
      socket.on('error', () => {});
      socket.on('close', () => {
        clearTimeout(timer);
        resolve(received);
      });
      socket.write('POST /nowhere HTTP/1.1\r\nhost: x\r\ntransfer-encoding: chunked\r\n\r\n');
      send();
    });
    assert.match(answer, /^HTTP\/1.1 404/);
    assert.equal(receiver.dropped(), 1);
  } finally {
    await receiver.close();
  }
});
