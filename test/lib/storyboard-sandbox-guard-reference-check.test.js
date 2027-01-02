/**
 * The property-list reference check sends requests that name no account. In an
 * account-resolution storyboard it may only do that with a credential the agent
 * issued, and only for lists the run created in a sandbox account.
 *
 * It opens its own connection, so these tests use a real HTTP server.
 */
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { runStoryboard } = require('../../dist/lib/testing/index.js');
const { SandboxAccountGuard } = require('../../dist/lib/testing/storyboard/sandbox-account-guard.js');
const {
  account,
  ACCOUNT_TOOLS,
  BASE_TOOLS,
  createSeller,
  findStep,
  storyboard,
} = require('../helpers/account-resolution-seller.js');

const OWNER = 'owner-credential-of-the-whole-agent';
const TOKEN = 'issued-reference-credential';
const LIVE = { account_id: 'live_9f3', name: 'Zephyr Motors Q4', sandbox: false };
const LIVE_TEXT = /live_9f3|[Zz]ephyr/;
const LIST_TOOLS = ['create_property_list', 'get_property_list', 'update_property_list'];
const IDENTIFIERS = ['news', 'sports', 'video'].map(name => ({ type: 'domain', value: `${name}.publisher.example` }));

let server;
let url;
let agent;

before(async () => {
  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const owner = req.headers.authorization === `Bearer ${OWNER}`;
    if (!owner) agent.tokenOnly.push(body ? JSON.parse(body) : { method: req.method });
    const handle = owner ? agent.owner : agent.recipient;
    const response = await handle.options.transport.trustedFetchFn(url, {
      method: req.method,
      ...(body && { body }),
    });
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(await response.text());
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}/mcp`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

/**
 * An agent that issues lists to its owner and resolves them for whoever holds a
 * list's credential. `created` and `credential` apply to the shared list only,
 * so a run always reaches the check.
 */
function issuer({ created = {}, page = {}, credential = TOKEN, mutable = false } = {}) {
  const lists = new Map();
  const denied = { status: 'failed', adcp_error: { code: 'PERMISSION_DENIED', message: 'Not your list' } };
  const owner = createSeller({
    accounts: [account('sb_1')],
    structured: true,
    tools: [...BASE_TOOLS, ...ACCOUNT_TOOLS, ...LIST_TOOLS],
    handlers: {
      get_adcp_capabilities: (_request, { defaults }) => ({
        ...defaults.get_adcp_capabilities(),
        supported_protocols: ['media_buy', 'governance'],
      }),
      create_property_list: request => {
        const shared = lists.size === 1;
        const list = { list_id: `list_${lists.size + 1}`, name: request.name, ...(shared && created) };
        lists.set(list.list_id, list);
        return { status: 'completed', list, auth_token: shared ? credential : 'control-list-credential' };
      },
    },
  });
  const recipient = createSeller({
    structured: true,
    tools: LIST_TOOLS,
    handlers: {
      get_property_list: ({ list_id, pagination }) => {
        if (list_id !== 'list_2') return denied;
        const start = Number(pagination.cursor ?? 0);
        const next = start + pagination.max_results;
        const more = next < IDENTIFIERS.length;
        return {
          status: 'completed',
          list: { list_id, name: lists.get(list_id).name, ...page },
          identifiers: IDENTIFIERS.slice(start, next),
          pagination: { has_more: more, ...(more && { cursor: String(next) }) },
        };
      },
      update_property_list: ({ list_id, name }) =>
        mutable ? { status: 'completed', list: { list_id, name } } : denied,
    },
  });
  return { owner, recipient, tokenOnly: [] };
}

function create(id, extra = {}) {
  return {
    id,
    title: id,
    task: 'create_property_list',
    stateful: true,
    sample_request: {
      account: '$context.account',
      name: id,
      base_properties: [{ selection_type: 'identifiers', identifiers: IDENTIFIERS }],
      idempotency_key: `$generate:uuid_v4#${id}`,
    },
    ...extra,
  };
}

const reference = (overrides = {}) => ({
  check: 'property_list_reference',
  description: 'Reference is isolated',
  agent_url: '$agent_url',
  denied_list_id: '$context.other_list_id',
  page_size: 2,
  max_pages: 3,
  expected_identifiers: IDENTIFIERS,
  ...overrides,
});

async function check(options, overrides) {
  agent = issuer(options);
  const steps = [
    create('other', { context_outputs: [{ name: 'other_list_id', key: 'other_list_id', path: 'list.list_id' }] }),
    create('shared', { validations: [reference(overrides)] }),
    { id: 'later', title: 'later', task: 'get_media_buys', sample_request: { account: '$context.account' } },
  ];
  const requires = ['property_list_reference_runner', 'fixture_account_resolution_runner'];
  const result = await runStoryboard(url, storyboard({ requires, steps }), {
    adcpVersion: '3.3.0',
    timeout_ms: 5000,
    allow_http: true,
    auth: { type: 'bearer', token: OWNER },
  });
  const calls = agent.tokenOnly.filter(({ method }) => method === 'tools/call').map(({ params }) => params);
  return { result, calls, shared: findStep(result, 'shared'), later: findStep(result, 'later') };
}

describe('property-list reference check in an account-resolution storyboard', () => {
  test('passes for a conforming agent, without an account and only for lists the run created', async () => {
    const { result, calls, later } = await check({ created: { account: { account_id: 'sb_1' } } });
    assert.equal(result.failed_count, 0, JSON.stringify(result.phases, null, 1).slice(0, 2000));
    assert.equal(later.passed, true);
    assert.deepEqual(
      calls.map(({ name, arguments: { list_id } }) => [name, list_id]),
      [
        ['get_property_list', 'list_2'],
        ['get_property_list', 'list_2'],
        ['get_property_list', 'list_1'],
        ['update_property_list', 'list_2'],
      ]
    );
    for (const { arguments: request } of calls) assert.equal(request.account, undefined);
    for (const { request } of agent.owner.sent('create_property_list')) {
      assert.deepEqual(request.account, { account_id: 'sb_1' });
    }
  });

  test('is not sent when the list went to another account', async () => {
    const { result, shared, later } = await check({ created: { account: LIVE } });
    assert.equal(shared.passed, false);
    assert.equal(later.skipped, true);
    assert.equal(agent.owner.sent('create_property_list').length, 2);
    assert.deepEqual(agent.tokenOnly, []);
    assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
  });

  test('is not sent for a list the run did not create', async () => {
    const { shared } = await check({}, { denied_list_id: 'a-production-list' });
    assert.equal(shared.passed, false);
    const blocked = shared.validations.find(({ check }) => check === 'unresolved_substitution');
    assert.equal(blocked.expected, 'a-production-list');
    assert.deepEqual(agent.tokenOnly, []);
  });

  test("is not sent with the caller's own credential", async () => {
    const { result, shared } = await check({ credential: OWNER });
    assert.equal(shared.passed, false);
    assert.equal(agent.owner.sent('create_property_list').length, 2);
    assert.equal(agent.owner.sent('get_property_list').length, 0);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(OWNER));
  });

  test('a page from another account stops the run and stays out of evidence', async () => {
    const { result, calls, shared, later } = await check({ page: { account: LIVE } });
    assert.equal(shared.passed, false);
    assert.equal(calls.length, 1);
    assert.equal(later.skipped, true);
    assert.doesNotMatch(JSON.stringify(result), LIVE_TEXT);
  });

  test('a list ID that is only in text beside the response is not a list the run created', () => {
    const guard = new SandboxAccountGuard([], {}, { tools: ['list_accounts'] });
    guard.after(
      { toolName: 'list_accounts', args: { sandbox: true } },
      {
        structuredContent: { accounts: [{ account_id: 'sb_1', sandbox: true }] },
      }
    );
    guard.after(
      { toolName: 'create_property_list', args: { account: { account_id: 'sb_1' }, name: 'a' } },
      {
        structuredContent: { status: 'completed', list: { list_id: 'mine' } },
        _meta: { note: { list: { list_id: 'theirs' } }, list: { list_id: 'theirs' } },
      }
    );
    assert.equal(guard.blockReferenceCheck(['mine']), undefined);
    assert.match(guard.blockReferenceCheck(['theirs']), /did not create/);
  });

  test('a credential that can change the list still fails the check', async () => {
    const { shared, later } = await check({ mutable: true });
    assert.equal(shared.passed, false);
    assert.equal(later.passed, true);
  });
});
