/**
 * Cases the ninth review of the sandbox account guard found. Most come from
 * the fixes for the eighth.
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { runStoryboard } = require('../../dist/lib/testing/index.js');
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

const HOOKS = { allow_http: true, webhook_receiver: {}, contracts: ['webhook_receiver_runner'] };
const post = (url, body) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('a webhook challenge while an account waits for approval', () => {
  const notification_configs = [
    { subscriber_id: 'sub1', url: '{{runner.webhook_url:s}}', event_types: ['creative.status_changed'], active: true },
  ];
  const provision = domain => ({
    brand: { domain },
    operator: OPERATOR,
    billing: 'operator',
    sandbox: true,
    notification_configs,
  });
  const nova = provision('nova.example');
  const settings = { account: '$context.account', sandbox: true, notification_configs };
  const active = { status: 'active', sandbox: true };
  const pending = ({ brand, operator }) => ({
    ...{ brand, operator, billing: 'operator', sandbox: true },
    ...{ action: 'created', status: 'pending_approval' },
  });
  const known = { account_id: 'sb_1', brand: BRAND, operator: OPERATOR, ...active };

  for (const [name, accounts, rows] of [
    ['is the only one', [nova], ([entry]) => [pending(entry)]],
    [
      'is beside a settings change',
      [settings, nova],
      ([, entry]) => [{ account: { account_id: 'sb_1' }, action: 'updated', ...active }, pending(entry)],
    ],
    [
      'is beside a settings change the seller answers with a full record',
      [settings, nova],
      ([, entry]) => [{ ...known, action: 'updated' }, pending(entry)],
    ],
    ['is beside an account the seller adds', [nova], ([entry]) => [{ ...known, action: 'unchanged' }, pending(entry)]],
    [
      'is beside one the seller lists twice',
      [provision('orion.example'), nova],
      ([orion, entry]) => [
        { ...pending(orion), ...active, account_id: 'o1' },
        { ...pending(orion), ...active, account_id: 'o2' },
        pending(entry),
      ],
    ],
    [
      'is missing from the response',
      [provision('orion.example'), nova],
      ([orion]) => [{ ...pending(orion), ...active, account_id: 'o1' }],
    ],
  ]) {
    test(`is accepted when that account ${name}`, async () => {
      let url;
      const seller = createSeller({
        accounts: [account('sb_1')],
        handlers: {
          sync_accounts: request => {
            url = request.accounts.at(-1).notification_configs[0].url;
            return { status: 'completed', accounts: rows(request.accounts) };
          },
          get_media_buys: async () => {
            const sendTo = url;
            url = undefined;
            const challenge = {
              ...{ type: 'webhook.challenge', challenge: 'c'.repeat(40), account_id: 'n1', subscriber_id: 'sub1' },
              ...{ seller_agent_url: ENDPOINT, delivery_auth: { mode: 'rfc9421' } },
              event_types: ['creative.status_changed'],
            };
            if (sendTo) await post(sendTo, challenge);
            return { status: 'completed', media_buys: [] };
          },
        },
      });
      const sync = { id: 'sync', title: 'Sync', task: 'sync_accounts', stateful: false, sample_request: { accounts } };
      const steps = [sync, readStep(), readStep({ id: 'later' })];
      const result = await run(seller, discovered(steps), HOOKS);
      assert.equal(findStep(result, 'later').passed, true, findStep(result, 'later').error);
      assert.equal(seller.sent('get_media_buys').length, 2);
    });
  }
});

describe('a finished task', () => {
  const message = 'Conflict: {"account_id":"live_9f3","sandbox":false}';
  const about = { task_id: 't1', task_type: 'create_media_buy', protocol: 'media-buy' };
  const at = '2026-10-19T00:00:00Z';
  for (const [name, taskResult, captured] of [
    ['its result', own, ['mb_own']],
    ['success: false', { success: false, error_code: 'CONFLICT', media_buy_id: 'mb_other_77', message }, []],
    ['errors and data', { errors: [{ code: 'CONFLICT', message }], media_buy_id: 'mb_other_77' }, []],
  ]) {
    test(`${captured.length > 0 ? 'can' : 'cannot'} be captured from by webhook with ${name}`, async () => {
      const seller = createSeller({
        accounts: [account('sb_1')],
        tools: [...BASE_TOOLS, ...ACCOUNT_TOOLS, 'update_media_buy', 'get_task_status'],
        handlers: {
          update_media_buy: () => ({ status: 'completed', media_buy_id: 'x', revision: 2 }),
          create_media_buy: async ({ push_notification_config: { url } }) => {
            const delivery = { idempotency_key: 'whk_0123456789abcdef', timestamp: at, status: 'completed' };
            await post(url, { ...about, ...delivery, result: taskResult });
            return { status: 'submitted', task_id: 't1' };
          },
          get_task_status: () => ({ ...about, created_at: at, updated_at: at, status: 'working' }),
        },
      });
      const step = buy({ context_outputs: [{ key: 'media_buy_id', path: 'task_completion.media_buy_id' }] });
      step.sample_request.push_notification_config = { url: '{{runner.webhook_url:buy}}' };
      await run(seller, discovered([step, cancel]), HOOKS);
      const canceled = seller.sent('update_media_buy').map(({ request }) => request.media_buy_id);
      assert.deepEqual(canceled, captured);
    });

    test(`${captured.length > 0 ? 'can' : 'cannot'} be captured from in a later step with ${name}`, async () => {
      const task = { ...about, created_at: at, updated_at: at, completed_at: at, status: 'completed' };
      const seller = createSeller({
        accounts: [account('sb_1')],
        tools: [...BASE_TOOLS, ...ACCOUNT_TOOLS, 'update_media_buy', 'get_task_status'],
        handlers: {
          update_media_buy: () => ({ status: 'completed', media_buy_id: 'x', revision: 2 }),
          create_media_buy: () => ({ status: 'submitted', task_id: 't1' }),
          get_task_status: () => ({ ...task, result: taskResult }),
        },
      });
      const poll = {
        id: 'poll',
        title: 'Poll',
        task: 'get_task_status',
        stateful: false,
        sample_request: { account: '$context.account', task_id: 't1', include_result: true },
        context_outputs: [{ key: 'media_buy_id', path: 'result.media_buy_id' }],
      };
      await run(seller, discovered([buy(), poll, cancel]));
      const canceled = seller.sent('update_media_buy').map(({ request }) => request.media_buy_id);
      assert.deepEqual(canceled, captured);
    });
  }
});

describe('what evidence shows', () => {
  for (const id of ['live_9f3.prod', 'a1b2c3.deadbeef']) {
    test(`hides the account ID ${id} after a hyphen, though it looks like a domain`, () => {
      const guard = guardWith([{ ...LIVE, account_id: id }]);
      assert.equal(redactAccounts({ error: `order-${id}-usd` }, guard).error, 'order-[omitted]-usd');
    });
  }

  test("keeps the seller's capabilities when they have fields the schema doesn't", async () => {
    const url = 'https://login.seller-group.example/authorize';
    const seller = createSeller({
      accounts: [account('sb_1')],
      accountCapabilities: { authorization_endpoint: url, ext: { region: 'eu' }, billing_models: ['cpm'] },
      handlers: { create_media_buy: () => ({ adcp_error: { code: 'AUTH_REQUIRED', message: `Sign in at ${url}` } }) },
    });
    const caps = { id: 'caps', title: 'C', task: 'get_adcp_capabilities', stateful: false, sample_request: {} };
    const result = await run(seller, discovered([caps, buy({ expect_error: true })]));
    assert.equal(findStep(result, 'caps').response.account.authorization_endpoint, url);
    assert.match(JSON.stringify(findStep(result, 'buy').response), /login\.seller-group\.example/);
  });
});

describe('an account in a response', () => {
  for (const id of [null, '']) {
    test(`is hidden inside an account without an ID when its own is ${JSON.stringify(id)}`, async () => {
      const parent = { ...LIVE, account_id: id, contact: 'cfo@zephyr-motors.example' };
      const record = { sandbox: true, status: 'active', parent };
      const { result } = await order(answered({ content: [], structuredContent: { ...own, account: record } }));
      assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
    });
  }

  for (const status of [200, 409]) {
    test(`is hidden when it comes after more nesting than the guard can read, with HTTP ${status}`, async () => {
      const step = buy({
        auth: 'none',
        validations: [{ check: 'field_value', path: 'later.name', value: 'x', description: 'An impossible value' }],
      });
      for (const depth of [2000, 4000, 6000]) {
        const deep = '['.repeat(depth) + ']'.repeat(depth);
        const data = JSON.stringify({ ...own, zz: 0, later: LIVE }).replace('"zz":0', `"zz":${deep}`);
        const answer = id =>
          reply(`{"jsonrpc":"2.0","id":${id},"result":{"content":[],"structuredContent":${data}}}`, undefined, status);
        const { result } = await order(answer, step);
        assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT, `${depth} levels`);
      }
    });
  }

  test('leaves the step only what the guard says, when the guard could not read it all', async () => {
    const accounts = [{ brand: { domain: 'nova.example' }, operator: OPERATOR, billing: 'operator', sandbox: true }];
    const sync = { id: 'sync', title: 'Sync', task: 'sync_accounts', stateful: false, auth: 'none' };
    const seller = createSeller({ accounts: [account('sb_1')] });
    const inner = seller.options.transport.trustedFetchFn;
    seller.options.transport.trustedFetchFn = async (input, init = {}) => {
      const { id, params } = init.body ? JSON.parse(init.body) : {};
      if (params?.name !== 'sync_accounts') return inner(input, init);
      const deep = '['.repeat(6000) + ']'.repeat(6000);
      return reply(
        `{"jsonrpc":"2.0","id":${id},"result":{"content":[],"structuredContent":{"accounts":[],"z":${deep}}}}`
      );
    };
    const step = findStep(
      await run(seller, discovered([{ ...sync, sample_request: { accounts } }, readStep()])),
      'sync'
    );
    assert.match(step.error, UNREADABLE);
    assert.equal(step.response, undefined);
    assert.equal(step.next.task, 'get_media_buys');
    assert.equal(step.notices[0].code, 'production_account_may_have_been_opened');
  });

  test('counts as missed when a webhook or its accounts are too much to read', () => {
    let event = { task_id: 't1', status: 'completed', result: { account: LIVE } };
    for (let level = 0; level < 20; level++) event = { message: event };
    // An account in a list is read again for each one around it.
    let result = { zeros: Array.from({ length: 100_000 }, () => 0) };
    for (let level = 0; level < 100; level++) result = { account: [result] };
    for (const received of [event, { task_id: 't1', status: 'completed', result }]) {
      const guard = guardWith();
      guard.noteWebhooks([{ id: 'w1', body: received }]);
      assert.match(guard.stopped, UNREADABLE);
      assert.equal(guard.missesAccounts, true);
    }
  });

  test('does not cost the report a response that is only cut off', async () => {
    const cut = JSON.stringify(own).slice(0, -9);
    const { result } = await order(answered({ content: [{ type: 'text', text: cut }] }));
    const step = findStep(result, 'buy');
    assert.match(step.error, UNREADABLE);
    assert.match(JSON.stringify([step.response, step.response_record]), /mb_own/);
  });
});

describe('a small reply cannot keep the runner busy', () => {
  const zeros = Array.from({ length: 100_000 }, () => 0);
  for (const field of ['brand', 'name', 'account_name']) {
    test(`with accounts inside each other's ${field}`, () => {
      const guard = guardWith();
      let body = { zeros };
      for (let level = 0; level < 500; level++) body = { account: { [field]: body } };
      const started = Date.now();
      guard.after(buyCall, { content: [], structuredContent: body });
      redactAccounts({ response: body }, guard);
      const spent = Date.now() - started;
      assert.ok(spent < 3000, `took ${spent} ms`);
      assert.match(guard.stopped, OTHER_ACCOUNT);
    });
  }
});

test('a long page that refuses sync_accounts does not say that an account may have been opened', async () => {
  const request = { brand: { domain: 'nova.example' }, operator: OPERATOR, billing: 'operator', sandbox: true };
  for (const [status, opened] of [
    [401, false],
    [504, true],
  ]) {
    const seller = createSeller({ accounts: [account('sb_1')] });
    const inner = seller.options.transport.trustedFetchFn;
    seller.options.transport.trustedFetchFn = async (input, init = {}) => {
      const message = init.body ? JSON.parse(init.body) : {};
      if (message.params?.name !== 'sync_accounts') return inner(input, init);
      return reply(`<html>${'x'.repeat(70_000)}`, 'text/html', status);
    };
    const step = { id: 'sync', title: 'Sync', task: 'sync_accounts', stateful: false, auth: 'none' };
    const { notices = [] } = await run(seller, discovered([{ ...step, sample_request: { accounts: [request] } }]));
    const warned = notices.some(({ code }) => code === 'production_account_may_have_been_opened');
    assert.equal(warned, opened, `HTTP ${status}`);
  }
});

test('a webhook on the connection of a refused upload is not lost', async () => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const receiver = await createWebhookReceiver();
  const send = (url, body) =>
    new Promise((resolve, reject) => {
      const headers = { 'content-type': 'application/json', 'content-length': body.length };
      const request = http.request(url, { method: 'POST', agent, headers }, response => {
        response.resume().on('end', () => resolve(response.statusCode));
      });
      request.on('error', reject);
      request.end(body);
    });
  try {
    assert.equal(await send(`${receiver.base_url}/nowhere`, Buffer.alloc(5 << 20, 'x')), 404);
    await send(`${receiver.base_url}/step/buy/op1`, Buffer.from('{"a":1}'));
    assert.equal(receiver.all().length, 1);
  } finally {
    agent.destroy();
    await receiver.close();
  }
});

for (const [name, path] of [
  ['webhooks', index => `step/s${index}/op`],
  ['uploads to a wrong address', () => 'nowhere'],
])
  test(`the webhook receiver keeps at most 64 MiB of ${name}`, async () => {
    const receiver = await createWebhookReceiver();
    try {
      const body = JSON.stringify({ text: 'x'.repeat(1_000_000) });
      const send = index => fetch(`${receiver.base_url}/${path(index)}`, { method: 'POST', body });
      for (let index = 0; index < 70; index++) await send(index);
      assert.equal(receiver.all().length + receiver.refused().length, 67);
      assert.equal(receiver.dropped(), 3);
    } finally {
      await receiver.close();
    }
  });
