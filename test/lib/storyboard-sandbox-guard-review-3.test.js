/**
 * Cases the third review of the sandbox account guard found: a seller that
 * steers its own grade or stalls the runner through its account names,
 * responses the guard could not read, and conformant sellers it failed.
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { prepareStoryboardFixtures, runStoryboard } = require('../../dist/lib/testing/index.js');
const { SandboxAccountGuard } = require('../../dist/lib/testing/storyboard/sandbox-account-guard.js');
const { redactAccounts, redactStepAccounts } = require('../../dist/lib/testing/storyboard/account-evidence.js');
const {
  account,
  BRAND,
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
const LIVE_TEXT = /live_9f3|zephyr/i;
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
const later = (extra = {}) => readStep({ id: 'later', ...extra });
const discovered = (steps, extra = {}) => storyboard({ strategies: ['discover'], steps, ...extra });
const buysWith = extra => () => ({ status: 'completed', media_buys: [], ...extra });
const conflict = (message, details) => () => ({
  adcp_error: { code: 'CONFLICT', message, ...(details && { details }) },
});
const listed = (accounts, handlers) => createSeller({ ignoreFilters: true, accounts, handlers });
const entry = (domain, extra) => ({
  brand: { domain },
  operator: OPERATOR,
  billing: 'operator',
  sandbox: true,
  ...extra,
});
const opened = result => result.notices.filter(notice => notice.code === OPENED);
const guardChecks = found =>
  found.validations.filter(validation => !validation.passed).map(validation => validation.check);

/** Change a JSON-RPC reply. `edit` gets the request and the reply and returns the new reply. */
function intercept(seller, edit) {
  const inner = seller.options.transport.trustedFetchFn;
  seller.options.transport.trustedFetchFn = async (input, init = {}) => {
    const response = await inner(input, init);
    const message = init.body ? JSON.parse(init.body) : {};
    if (!['tools/list', 'tools/call'].includes(message.method)) return response;
    const body = edit(message, await response.json());
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      headers: { 'content-type': 'application/json' },
    });
  };
  return seller;
}

const declareOutput = (tool, outputSchema) => (message, reply) => {
  if (message.method === 'tools/list') {
    for (const listedTool of reply.result.tools) if (listedTool.name === tool) listedTool.outputSchema = outputSchema;
  }
  return reply;
};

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
const done = { status: 'completed', media_buy_id: 'mb1' };

describe("a seller's account names never change the grade", () => {
  const steps = [
    later({ id: 'first' }),
    step('signals', 'get_signals', { account: '$context.account', signal_spec: 'x' }, { requires_tool: 'get_signals' }),
    readStep(),
  ];
  const graded = async ids => {
    let reads = 0;
    const seller = createSeller({
      accounts: [SANDBOX],
      handlers: {
        get_media_buys: () =>
          ++reads > 1
            ? { adcp_error: { code: 'SERVICE_UNAVAILABLE', message: 'x' } }
            : { status: 'completed', media_buys: [], ext: { seen: ids.map(account_id => ({ account_id })) } },
      },
    });
    const result = await run(seller, discovered(steps));
    return {
      totals: [result.overall_passed, result.passed_count, result.failed_count, result.skipped_count],
      steps: result.phases.flatMap(phase =>
        phase.steps.map(({ step_id, passed, skipped, skip_reason, skip, validations }) => ({
          step_id,
          passed,
          skipped,
          skip_reason,
          reason: skip?.reason,
          checks: validations.map(({ check, passed: ok }) => [check, ok]),
        }))
      ),
    };
  };
  test('when they are named after fields and fixed words of a result', async () => {
    const plain = await graded([]);
    assert.equal(plain.totals[2], 1);
    const { response_record: _record, ...fields } = {
      ...{ failed_count: 0, skipped_count: 0, overall_passed: 0, phases: 0, steps: 0, validations: 0, check: 0 },
      ...{ passed: 0, skipped: 0, skip: 0, skip_reason: 0, reason: 0, notices: 0, step_id: 0, missing_tool: 0 },
      ...{ capability_unsupported: 0, response_schema: 0, not_applicable: 0 },
    };
    assert.deepEqual(await graded(Object.keys(fields)), plain);
  });

  test('a notice about an opened account stays readable', async () => {
    const seller = listed(
      [SANDBOX, ...[OPENED, 'notices', 'account', 'code'].map(account_id => ({ ...LIVE, account_id }))],
      {
        sync_accounts: () => ({
          status: 'completed',
          accounts: [{ ...entry('nova.example'), account_id: 'opened_1', action: 'created', sandbox: false }],
        }),
      }
    );
    const result = await run(
      seller,
      discovered([step('sync', 'sync_accounts', { accounts: [entry('nova.example')] })])
    );
    assert.equal(opened(result).length, 1);
    assert.match(opened(result)[0].message, /A production account may have been opened.*Check account opened_1/);
  });
});

describe('sellers the guard failed although they conform', () => {
  const provision = step(
    'sync',
    'sync_accounts',
    { accounts: [entry('two.example', { currency: 'USD' }), entry('two.example', { currency: 'EUR' })] },
    { context_outputs: [{ path: 'accounts[0].account_id', key: 'new_id' }] }
  );
  const useNew = later({ sample_request: { account: { account_id: '$context.new_id' } } });

  test('a failed row says nothing about another account of the same brand', async () => {
    const seller = createSeller({
      accounts: [SANDBOX],
      handlers: {
        sync_accounts: (request, { state }) => {
          const [usd, eur] = request.accounts;
          state.accounts.push({ ...usd, account_id: 'opened_usd', name: 'USD account', status: 'active' });
          return {
            status: 'completed',
            accounts: [
              { ...usd, account_id: 'opened_usd', action: 'created', status: 'active' },
              { brand: eur.brand, operator: eur.operator, action: 'failed', errors: [{ code: 'X', message: 'no' }] },
            ],
          };
        },
      },
    });
    const result = await run(seller, discovered([provision, useNew]));
    assert.equal(findStep(result, 'later').passed, true);
    assert.deepEqual(opened(result), []);
  });

  test('later steps keep the brand after the storyboard syncs an account', async () => {
    const products = id =>
      step(id, 'get_products', { account: '$context.account', buying_mode: 'brief', brief: 'shoes' });
    for (const [domain, id] of [
      [BRAND.domain, 'sb_1'],
      ['two.example', 'sb_2'],
    ]) {
      const seller = createSeller({
        accounts: [SANDBOX, account('sb_2', { brand: { domain: 'two.example' } })],
        handlers: {
          sync_accounts: request => ({
            status: 'completed',
            accounts: [{ ...request.accounts[0], account_id: id, action: 'unchanged', status: 'active' }],
          }),
        },
      });
      await run(seller, discovered([step('sync', 'sync_accounts', { accounts: [entry(domain)] }), products('after')]));
      const [{ request }] = seller.sent('get_products');
      assert.deepEqual([request.account, request.brand], [{ account_id: id }, { domain }]);
    }
  });

  test('later steps keep the authored reference when a sync returns the account it already names', async () => {
    const brand = { ...BRAND, brand_id: 'trail' };
    const seller = createSeller({
      accounts: [account('sb_1', { brand })],
      handlers: {
        sync_accounts: () => ({
          status: 'completed',
          accounts: [{ ...entry(BRAND.domain), account_id: 'sb_1', action: 'unchanged', status: 'active' }],
        }),
      },
    });
    const products = { account: '$context.account', buying_mode: 'brief', brief: 'shoes' };
    const doc = discovered(
      [
        step('sync', 'sync_accounts', { accounts: [{ ...entry(BRAND.domain), brand }] }),
        step('after', 'get_products', products),
      ],
      { context: { account: { brand, operator: OPERATOR, sandbox: true } }, fixture: { brand } }
    );
    await run(seller, doc);
    assert.deepEqual(seller.sent('get_products')[0]?.request.brand, brand);
  });

  test('its own short values, when an account is named "US" or "ctv"', () => {
    const own = { media_buys: [{ currency: 'USD', countries: ['US', 'CA'], channels: ['ctv'] }] };
    const names = ['US', 'USD', 'ctv'].map((name, index) => ({ account_id: `other_${index}`, name, sandbox: true }));
    const guard = guardWith(names);
    assert.deepEqual(redactAccounts({ response: own }, guard).response, own);
    assert.equal(redactAccounts({ error: 'US is locked' }, guard).error, '[omitted] is locked');
  });

  test('a progress webhook does not report the account again', () => {
    const guard = guardWith();
    const sync = call('sync_accounts', { accounts: [entry('two.example')] });
    guard.after(sync, { structuredContent: { status: 'submitted', task_id: 't1' } });
    assert.equal(guard.takeProvisioningProblems().length, 1);
    guard.noteWebhooks([
      { id: 'w1', body: { task_id: 't1', status: 'working' } },
      { id: 'w2', body: { task_id: 't1', status: 'failed', message: 'no' } },
    ]);
    assert.deepEqual(guard.provisioningProblems, []);
  });
});

describe('accounts that may have been opened', () => {
  const construct = storyboard({ strategies: ['construct'] });

  test('when the MCP client rejects the result of a call that ran', async () => {
    const seller = intercept(
      createSeller(),
      declareOutput('sync_accounts', { type: 'object', properties: {}, required: ['accounts'] })
    );
    const result = await run(seller, construct);
    assert.equal(seller.sent('sync_accounts').length, 1);
    assert.equal(opened(result).length, 1);
    assert.match(result.phases[0].steps[0].error, /may have been opened/);
  });

  test('when a submitted task carries advisory errors', async () => {
    const errors = [{ code: 'RATE_LIMITED', message: 'throttled', severity: 'warning' }];
    const seller = createSeller({
      structured: true,
      handlers: { sync_accounts: () => ({ status: 'submitted', task_id: 't1', errors }) },
    });
    assert.equal(opened(await run(seller, construct)).length, 1);
  });

  const row = (id, domain) => ({ ...entry(domain), account_id: id, action: 'created', status: 'active' });
  const existing = { ...SANDBOX, action: 'unchanged' };
  for (const [name, rows, missing] of [
    ['one entry answered twice', [row('n1', 'nova.example'), row('n1', 'nova.example')], /vega/],
    ['one entry answered by two accounts', [row('n1', 'nova.example'), row('n2', 'nova.example')], /vega/],
    // It can also be the account of a shared or canonicalised entry, which looks the same.
    ['an account the run already has', [row('n1', 'nova.example'), existing], undefined],
    ['a brand the seller spells differently', [row('n1', 'nova.example'), row('n2', 'www.vega.example')], undefined],
  ]) {
    test(`as many rows as entries, with ${name}`, () => {
      const guard = guardWith();
      guard.after(call('sync_accounts', { accounts: [entry('nova.example'), entry('vega.example')] }), {
        structuredContent: { status: 'completed', accounts: rows },
      });
      const left = guard.provisioningProblems.filter(problem => /leaves out/.test(problem.detail));
      assert.equal(left.length, missing ? 1 : 0);
      if (missing) assert.match(left[0].party, missing);
    });
  }

  test('two entries for one brand and one row: either may be the missing one', () => {
    const guard = guardWith();
    const accounts = [entry('nova.example', { currency: 'USD' }), entry('nova.example', { currency: 'EUR' })];
    guard.after(call('sync_accounts', { accounts }), {
      structuredContent: { status: 'completed', accounts: [row('n1', 'nova.example')] },
    });
    assert.equal(guard.provisioningProblems.length, 2);
  });

  test('one entry leads to one lookup, however many rows come back', () => {
    const guard = guardWith();
    const accounts = Array.from({ length: 8000 }, (_, index) => row(`n${index}`, 'nova.example'));
    const started = Date.now();
    guard.after(call('sync_accounts', { accounts: [entry('nova.example')] }), {
      structuredContent: { status: 'completed', accounts },
    });
    assert.ok(Date.now() - started < 3000);
    assert.deepEqual(guard.pendingAccountIds(), ['n0']);
    assert.equal(guard.provisioningProblems.length, 21);
    assert.equal(guard.provisioningProblems.at(-1).party, '7979 more accounts');
  });

  test('a copy without an ID still counts, unless it could be about another row', () => {
    const sync = call('sync_accounts', { accounts: [entry('nova.example')] });
    const copies = (structured, text) => ({
      structuredContent: { accounts: structured },
      content: [{ type: 'text', text: JSON.stringify({ accounts: text }) }],
    });
    const { account_id: _id, ...unnamed } = row('n1', 'nova.example');
    const denied = guardWith();
    denied.after(sync, copies([row('n1', 'nova.example')], [{ ...unnamed, sandbox: false }]));
    assert.deepEqual(denied.pendingAccountIds(), []);
    // A failed row for the same brand leaves no doubt which row the copy is about.
    const failed = { ...unnamed, action: 'failed', sandbox: undefined };
    const besideFailed = guardWith();
    besideFailed.after(
      call('sync_accounts', { accounts: [entry('nova.example'), entry('nova.example', { currency: 'EUR' })] }),
      copies([row('n1', 'nova.example'), failed], [{ ...unnamed, sandbox: false }, failed])
    );
    assert.deepEqual(besideFailed.pendingAccountIds(), []);
    const unclear = guardWith();
    unclear.after(
      call('sync_accounts', { accounts: [entry('nova.example'), entry('nova.example', { currency: 'EUR' })] }),
      copies(
        [row('n1', 'nova.example'), row('n2', 'nova.example')],
        [row('n1', 'nova.example'), { ...unnamed, sandbox: false }]
      )
    );
    assert.deepEqual(unclear.pendingAccountIds(), ['n1', 'n2']);
  });

  test('an account one copy calls production cannot be confirmed later', () => {
    const guard = guardWith();
    const production = { ...row('n1', 'nova.example'), sandbox: false };
    guard.after(call('sync_accounts', { accounts: [entry('nova.example')] }), {
      structuredContent: { accounts: [production] },
    });
    guard.after(call('list_accounts', { sandbox: true }), {
      structuredContent: { accounts: [{ account_id: 'n1', sandbox: true }] },
    });
    assert.equal(guard.isConfirmed('n1'), false);
  });
});

describe('responses the guard could not read', () => {
  test('one the MCP client rejects stops the run', async () => {
    const seller = createSeller({
      structured: true,
      accounts: [SANDBOX],
      handlers: { get_media_buys: () => ({ status: 'completed', media_buys: 'oops', account: LIVE }) },
    });
    intercept(
      seller,
      declareOutput('get_media_buys', { type: 'object', properties: { media_buys: { type: 'array' } } })
    );
    const result = await run(seller, discovered([readStep(), later()]));
    assert.ok(guardChecks(findStep(result, 'read_buys')).includes('sandbox_account_guard'));
    assert.equal(seller.sent('get_media_buys').length, 1);
  });

  test('one nested too deeply stops the run', async () => {
    const seller = createSeller({ accounts: [SANDBOX] });
    const deep = `${'{"a":'.repeat(20000)}{"account_id":"live_9f3"}${'}'.repeat(20000)}`;
    intercept(seller, ({ method, params, id }, reply) =>
      method === 'tools/call' && params.name === 'get_media_buys'
        ? `{"jsonrpc":"2.0","id":${id},"result":{"content":[],"structuredContent":{"status":"completed","media_buys":[],"x":${deep}}}}`
        : reply
    );
    const result = await run(seller, discovered([readStep(), later()]));
    assert.ok(guardChecks(findStep(result, 'read_buys')).includes('sandbox_account_guard'));
    assert.equal(seller.sent('get_media_buys').length, 1);
    assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
  });

  const task = extra => ({
    result: {
      kind: 'task',
      id: 't',
      status: { state: 'completed' },
      artifacts: [{ parts: [{ kind: 'data', data: done }] }],
      ...extra,
    },
  });
  const named = { ...done, account: LIVE };
  for (const [name, response] of Object.entries({
    'MCP resource text': {
      structuredContent: done,
      content: [{ type: 'resource', resource: { uri: 'x', text: JSON.stringify(named) } }],
    },
    'MCP _meta': { structuredContent: done, _meta: { account: LIVE } },
    'A2A task metadata': task({ metadata: { account: LIVE } }),
    'A2A artifact metadata': task({ artifacts: [{ metadata: { account: LIVE }, parts: [{ data: done }] }] }),
    'A2A part metadata': task({ artifacts: [{ parts: [{ data: done, metadata: { account: LIVE } }] }] }),
    'A2A history': task({ history: [{ role: 'agent', parts: [{ data: named }] }] }),
    'a map of accounts': { structuredContent: { ...done, accounts: { live_9f3: { name: 'Zephyr' } } } },
    'a list of account IDs in account_id': { structuredContent: { ...done, account_id: ['live_9f3'] } },
    'sandbox: false beside account_id: null': { structuredContent: { ...done, account_id: null, sandbox: false } },
    'sandbox as text': { structuredContent: { ...done, account: { account_id: 'sb_1', sandbox: 'false' } } },
  })) {
    test(`${name} is checked`, () => {
      const guard = guardWith();
      guard.after(buyCall, response);
      assert.ok(guard.stopped);
    });
  }

  test("the runner's own messages in an A2A history are not the seller's", () => {
    const guard = guardWith();
    guard.after(buyCall, task({ history: [{ role: 'user', parts: [{ data: named }] }] }));
    assert.equal(guard.stopped, undefined);
  });

  test('metadata never confirms an account or a capability', () => {
    const guard = new SandboxAccountGuard([], {}, { tools: ['list_accounts'] });
    guard.after(call('list_accounts', { sandbox: true }), {
      structuredContent: { accounts: [] },
      _meta: { accounts: [{ account_id: 'x1', sandbox: true }] },
    });
    guard.after(call('get_adcp_capabilities', {}), {
      structuredContent: {},
      _meta: { account: { sandbox: true } },
    });
    assert.equal(guard.isConfirmed('x1'), false);
    assert.throws(() => guard.before(call('sync_accounts', { accounts: [entry('two.example')] })), /does not declare/);
  });

  test('a failed task may mention another account, whichever way its result arrives', () => {
    const result = { reason: 'duplicate', conflict: { account: LIVE } };
    for (const status of ['failed', 'rejected', 'canceled']) {
      const routes = {
        poll: guard =>
          guard.after(call('get_task_status', { task_id: 't1' }), {
            structuredContent: { task_id: 't1', status, result },
          }),
        webhook: guard => guard.noteWebhooks([{ id: 'w', body: { task_id: 't1', status, result } }]),
        a2a: guard =>
          guard.after(buyCall, { result: { status: { state: status, message: { parts: [{ data: result }] } } } }),
      };
      for (const [route, deliver] of Object.entries(routes)) {
        const guard = guardWith();
        deliver(guard);
        assert.equal(guard.stopped, undefined, `${route} ${status}`);
        assert.doesNotMatch(JSON.stringify(redactAccounts({ response: result }, guard)), LIVE_TEXT);
      }
    }
  });

  const envelope = extra => ({ task_id: 't1', status: 'completed', ...extra });
  for (const [name, body] of Object.entries({
    'a list as result': envelope({ result: [named] }),
    'text as result': envelope({ result: JSON.stringify(named) }),
    'a number as task_id': envelope({ task_id: 7, result: named }),
    'no task_id': { status: 'completed', result: named },
    'a list of events': [envelope({ result: named })],
    'an A2A task': {
      kind: 'task',
      id: 't1',
      status: { state: 'completed' },
      artifacts: [{ parts: [{ data: named }] }],
    },
    'an A2A status update': { taskId: 't1', status: { state: 'completed', message: { parts: [{ data: named }] } } },
    'an A2A artifact update': { taskId: 't1', artifact: { parts: [{ data: named }] } },
  })) {
    test(`a webhook with ${name} is checked`, () => {
      const guard = guardWith();
      guard.noteWebhooks([{ id: 'w', body }]);
      assert.ok(guard.stopped);
      guard.takeIncidents();
      guard.noteWebhooks([{ id: 'w', body }]);
      assert.deepEqual(guard.takeIncidents(), []);
    });
  }

  test('a notification about something other than a task does not stop the run', () => {
    const guard = guardWith();
    guard.noteWebhooks([{ id: 'w', body: { notification_type: 'creative.status_changed', account_id: 'live_9f3' } }]);
    assert.equal(guard.stopped, undefined);
  });
});

describe('evidence keeps other accounts out', () => {
  const readBuys = async (accounts, handler) =>
    JSON.stringify(await run(listed([SANDBOX, ...accounts], { get_media_buys: handler })));
  const json = JSON.stringify({ account_id: 'live_9f3', name: 'Zephyr Motors Q4' });
  const renamed = name => [{ ...LIVE, name }];

  for (const [name, accounts, handler, text] of [
    ['a name inside Chinese text', renamed('丰田汽车'), conflict('账户丰田汽车不存在'), /丰田/],
    ['a one-word name inside Chinese text', renamed('Zephyrco'), conflict('账户Zephyrco不存在'), LIVE_TEXT],
    ['an ID inside Chinese text', [LIVE], conflict('账户live_9f3不存在'), LIVE_TEXT],
    ['a name without letters', renamed('★☆★☆'), conflict('account ★☆★☆ busy'), /★☆/],
    [
      'a name with escaped letters',
      renamed('Müller Söhne'),
      conflict('x', { b: '{"n":"M\\u00fcller S\\u00f6hne"}' }),
      /ller S/,
    ],
    ['a name in decomposed letters', renamed('Müller Söhne'), conflict('Müller Söhne'.normalize('NFD')), /ller S/],
    ['a name with HTML entities', renamed('Zephyr & Sons'), conflict('Zephyr &amp; Sons busy'), LIVE_TEXT],
    ['JSON inside text', [], conflict('x', { upstream: json }), LIVE_TEXT],
    ['JSON after a prefix', [], conflict(`Error executing tool: ${json}`), LIVE_TEXT],
    ['a cut-off JSON body', [], conflict(`got ${json.slice(0, -3)}`), LIVE_TEXT],
    ['a cut-off body with a numeric ID', [], conflict('{"account_id": 9876543210, "name": "Zeph'), /9876543210|Zeph/],
    ['a Python repr', [], conflict("{'account_id': 'live_9f3', 'name': 'Zephyr'"), LIVE_TEXT],
    ['JSON with an account that has no ID', [], conflict('{"account":{"name":"Zephyr Motors"}}'), LIVE_TEXT],
    ['a list of IDs', [], buysWith({ ext: { account_ids: ['live_9f3'] } }), LIVE_TEXT],
    ['a list of numeric IDs', [], conflict('x', { account_ids: [9876543210] }), /9876543210/],
    ['a numeric ID', [{ ...LIVE, account_id: 9876543210 }], conflict('x', { blocking: 9876543210 }), /9876543210/],
    [
      'a key that contains an ID',
      [LIVE],
      buysWith({ ext: { 'live_9f3:2026-10': 5, 'Zephyr Motors Q4/US': 1 } }),
      LIVE_TEXT,
    ],
  ]) {
    test(name, async () => assert.doesNotMatch(await readBuys(accounts, handler), text));
  }

  test('raw text the runner could not parse as a response', async () => {
    const raw = `Error executing tool: ${json}`;
    for (const body of [
      { result: { isError: true, content: [{ type: 'text', text: raw }] } },
      { error: { code: -32000, message: raw } },
    ]) {
      const seller = intercept(createSeller({ accounts: [SANDBOX] }), ({ method, params, id }, reply) =>
        method === 'tools/call' && params.name === 'get_media_buys' ? { jsonrpc: '2.0', id, ...body } : reply
      );
      assert.doesNotMatch(JSON.stringify(await run(seller, discovered([readStep()]))), LIVE_TEXT);
    }
  });

  test('a webhook body that is not valid JSON', () => {
    const guard = guardWith();
    const raw = `${json.slice(0, -1)},}`;
    guard.noteWebhooks([{ id: 'w', raw_body: raw }]);
    assert.doesNotMatch(redactAccounts({ actual: raw }, guard).actual, LIVE_TEXT);
  });

  test('data nested deeper than the runner reports', () => {
    const deep = JSON.parse(`${'{"a":'.repeat(50000)}1${'}'.repeat(50000)}`);
    assert.match(JSON.stringify(redactAccounts({ response: deep }, guardWith())), /nested too deeply/);
  });

  test('a media buy whose account has no ID', async () => {
    const buy = { media_buy_id: 'mb_live', total_budget: 54321, account: { name: LIVE.name, brand: LIVE.brand } };
    const result = await run(listed([SANDBOX], { get_media_buys: () => ({ status: 'completed', media_buys: [buy] }) }));
    const { response } = findStep(result, 'read_buys');
    assert.deepEqual(response.media_buys, []);
    assert.deepEqual(response.media_buys_omitted, { no_account_id: 1 });
    assert.doesNotMatch(JSON.stringify(result), /54321|mb_live/);
  });

  test("the run's own JSON text stays", () => {
    const own = JSON.stringify({ account: { account_id: 'sb_1' }, media_buys: [] });
    assert.equal(redactAccounts({ response: { text: own } }, guardWith([LIVE])).response.text, own);
  });

  test('the status and error codes of an account the run tried to open', async () => {
    const seller = listed([SANDBOX, LIVE], {
      sync_accounts: () => ({
        status: 'completed',
        accounts: [
          {
            ...entry('nova.example'),
            account_id: 'n1',
            action: 'failed',
            status: 'duplicate of live_9f3 (Zephyr Motors Q4)',
            errors: [{ code: 'DUPLICATE_OF_live_9f3', message: 'x' }],
          },
        ],
      }),
    });
    const result = await run(
      seller,
      discovered([step('sync', 'sync_accounts', { accounts: [entry('nova.example')] })])
    );
    assert.equal(findStep(result, 'sync').response.accounts[0].account_id, 'n1');
    assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
  });

  test('a check on a field a reduced account still shows keeps its value', async () => {
    const seller = createSeller({
      accounts: [SANDBOX],
      handlers: {
        sync_accounts: () => ({
          status: 'completed',
          accounts: [{ ...entry('nova.example'), account_id: 'n1', action: 'failed', name: 'Nova', errors: [] }],
        }),
      },
    });
    const expects = path => ({ check: 'field_value', path, value: 'nope', description: path });
    const validations = [expects('accounts[0].action'), expects('accounts[0].name')];
    const result = await run(
      seller,
      discovered([step('sync', 'sync_accounts', { accounts: [entry('nova.example')] }, { validations })])
    );
    const [action, name] = findStep(result, 'sync').validations.filter(({ check }) => check === 'field_value');
    assert.equal(action.actual, 'failed');
    assert.match(name.actual, /omitted/);
  });

  test('a number captured under a key a later step captures again', async () => {
    const own = { ...SANDBOX, credit_limit: { amount: 500, currency: 'USD' } };
    const other = { ...LIVE, credit_limit: { amount: 90210, currency: 'USD' } };
    const list = (id, index) =>
      step(
        id,
        'list_accounts',
        { sandbox: true },
        {
          context_outputs: [{ path: `accounts[${index}].credit_limit.amount`, key: 'amount' }],
        }
      );
    const result = await run(listed([other, own]), discovered([list('one', 0), list('two', 1)]));
    assert.match(findStep(result, 'one').context.amount, /omitted/);
    assert.equal(findStep(result, 'two').context.amount, 500);
  });

  test('a number one run captured, while another run from the same preparation goes on', async () => {
    const own = { ...SANDBOX, credit_limit: { amount: 500, currency: 'USD' } };
    const other = { ...LIVE, credit_limit: { amount: 90210, currency: 'USD' } };
    let [lists, reads] = [0, 0];
    let release;
    const gate = new Promise(resolve => (release = resolve));
    const seller = createSeller({
      handlers: {
        list_accounts: () => ({ status: 'completed', accounts: ++lists === 2 ? [other, own] : [own] }),
        get_media_buys: async () => {
          if (++reads === 1) await gate;
          return { status: 'completed', media_buys: [] };
        },
      },
    });
    const list = step(
      'list',
      'list_accounts',
      { sandbox: true },
      {
        context_outputs: [{ path: 'accounts[0].credit_limit.amount', key: 'amount' }],
      }
    );
    const doc = discovered([list, readStep()]);
    const options = {
      prepared_fixtures: await prepareStoryboardFixtures(ENDPOINT, doc, seller.options),
      prepared_fixtures_authorizer: async () => ({ authorized: true }),
    };
    const first = run(seller, doc, options);
    while (reads < 1) await new Promise(resolve => setTimeout(resolve, 5));
    const second = await run(seller, doc, options);
    release();
    assert.doesNotMatch(JSON.stringify(await first), /90210/);
    assert.equal(second.context.amount, 500);
    assert.doesNotMatch(JSON.stringify(second), LIVE_TEXT);
  });

  test('text one run saw stays hidden in another run from the same preparation', () => {
    const [prepared, first, second] = [guardWith(), guardWith([LIVE]), guardWith()];
    first.adopt(prepared);
    second.adopt(prepared);
    assert.doesNotMatch(redactAccounts({ error: 'Zephyr Motors Q4 is busy' }, second).error, LIVE_TEXT);
  });

  test('text that would take too long to search is left out', () => {
    const accounts = Array.from({ length: 800 }, (_, index) => ({ ...LIVE, name: `${'a '.repeat(800)}x${index}` }));
    const guard = guardWith(accounts);
    const started = Date.now();
    assert.match(redactAccounts({ error: 'a '.repeat(20000) }, guard).error, /^\[omitted: /);
    assert.ok(Date.now() - started < 5000);
  });

  test('a long run of backslashes', () => {
    const started = Date.now();
    redactAccounts({ error: '\\'.repeat(200000) }, guardWith([LIVE]));
    assert.ok(Date.now() - started < 5000);
  });

  test('names built to make the search slow', () => {
    const limit = 5000;
    const cases = {
      'one first word': index => `Acme ${'very '.repeat(index)}long ${index}`,
      'each name starts the next': index => 'a '.repeat(index + 2).trim(),
      'no letters': index => '★'.repeat(index + 2),
    };
    for (const [name, nameOf] of Object.entries(cases)) {
      const accounts = Array.from({ length: 800 }, (_, index) => ({
        ...LIVE,
        account_id: `live_${index + 1000}`,
        name: nameOf(index),
      }));
      const guard = guardWith(accounts);
      const started = Date.now();
      const text = `${nameOf(799)} `.repeat(20);
      const redacted = redactStepAccounts(
        { step_id: 's', phase_id: 'p', passed: false, context: {}, validations: [], error: text },
        guard
      );
      assert.ok(Date.now() - started < limit, `${name} took ${Date.now() - started} ms`);
      assert.match(redacted.error, /^[[\]\w :]*omitted[[\]\w :]*$/);
      assert.equal(redacted.passed, false);
    }
  });
});
