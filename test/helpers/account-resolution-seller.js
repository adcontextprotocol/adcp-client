/**
 * In-memory MCP seller for account-resolution storyboards.
 *
 * It keeps accounts and applies `list_accounts` filters the way a real seller
 * should, unless a test turns that off. Every tool call is recorded as it
 * arrived on the wire.
 */
const ENDPOINT = 'https://account-resolution-test.example/mcp';

const BRAND = { domain: 'acmeoutdoor.example' };
const OPERATOR = 'pinnacle-agency.example';
const HANDLE = 'acct_acme_fixture';

function account(id, extra = {}) {
  return {
    account_id: id,
    name: `Name of ${id}`,
    brand: BRAND,
    operator: OPERATOR,
    billing: 'operator',
    status: 'active',
    sandbox: true,
    ...extra,
  };
}

const ACCOUNT_TOOLS = ['list_accounts', 'sync_accounts'];
const BASE_TOOLS = ['get_adcp_capabilities', 'get_products', 'get_media_buys', 'create_media_buy'];

function capabilities(accountCapabilities = {}) {
  return {
    status: 'completed',
    adcp: { major_versions: [3], supported_versions: ['3.3'], idempotency: { supported: false } },
    supported_protocols: ['media_buy'],
    media_buy: { buying_modes: ['brief', 'wholesale'] },
    account: { supported_billing: ['operator', 'agent'], sandbox: true, ...accountCapabilities },
  };
}

function createSeller({
  accounts = [],
  tools = [...BASE_TOOLS, ...ACCOUNT_TOOLS],
  accountCapabilities,
  pageSize = 100,
  /** Return every account whatever the request asks for. */
  ignoreFilters = false,
  /** Answer with structuredContent instead of text. The runner follows submitted tasks only this way. */
  structured = false,
  /** Per-tool handlers. A handler may throw to drop the connection. */
  handlers = {},
} = {}) {
  const calls = [];
  const state = { accounts: accounts.map(entry => ({ ...entry })) };
  const caps = capabilities(accountCapabilities);
  const defaults = {
    get_adcp_capabilities: () => caps,
    list_accounts: request => {
      const filtered = ignoreFilters
        ? state.accounts
        : state.accounts.filter(
            entry =>
              (request.sandbox === undefined || (entry.sandbox ?? false) === request.sandbox) &&
              (request.status === undefined || entry.status === request.status) &&
              (request.account?.account_id === undefined || entry.account_id === request.account.account_id)
          );
      const start = Number(request.pagination?.cursor ?? 0);
      const page = filtered.slice(start, start + pageSize);
      const more = start + pageSize < filtered.length;
      return {
        status: 'completed',
        accounts: page,
        pagination: { has_more: more, ...(more && { cursor: String(start + pageSize) }) },
      };
    },
    sync_accounts: request => ({
      status: 'completed',
      accounts: request.accounts.map(entry => {
        const id = `opened_${entry.brand.domain}`;
        const existing = state.accounts.find(candidate => candidate.account_id === id);
        const { account_id, name, ...rest } = existing ?? account(id, { ...entry });
        if (!existing) state.accounts.push({ account_id: id, name: `Name of ${id}`, ...rest });
        return { account_id: id, ...rest, action: existing ? 'unchanged' : 'created' };
      }),
    }),
    get_products: () => ({ status: 'completed', products: [], cache_scope: 'account', wholesale_feed_version: 'v1' }),
    get_media_buys: () => ({ status: 'completed', media_buys: [] }),
    create_media_buy: () => ({
      status: 'completed',
      media_buy_id: 'seller-buy',
      revision: 1,
      confirmed_at: '2026-10-19T00:00:00Z',
      packages: [],
    }),
    comply_test_controller: request =>
      request.scenario === 'list_scenarios'
        ? { success: true, scenarios: ['seed_account'] }
        : { success: true, message: 'ok' },
  };

  const trustedFetchFn = async (_input, init = {}) => {
    await new Promise(resolve => setImmediate(resolve));
    if ((init.method ?? 'GET') === 'GET') return new Response(null, { status: 405 });
    if (init.method === 'DELETE') return new Response(null, { status: 200 });
    const message = JSON.parse(init.body);
    const reply = result =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), {
        headers: { 'content-type': 'application/json' },
      });
    if (message.method === 'initialize') {
      return reply({
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'account-resolution-test', version: '1' },
      });
    }
    if (message.method.startsWith('notifications/')) return new Response(null, { status: 202 });
    if (message.method === 'tools/list') {
      return reply({
        tools: tools.map(name => ({
          name,
          description: name,
          inputSchema: { type: 'object', additionalProperties: true },
        })),
      });
    }
    if (message.method !== 'tools/call') return reply({});
    const { name, arguments: request } = message.params;
    calls.push({ task: name, request });
    const handler = handlers[name] ?? defaults[name];
    if (!handler) throw new Error(`Unexpected tool ${name}`);
    const data = await handler(request, { state, defaults });
    const failed = data.adcp_error !== undefined;
    return reply({
      ...(failed && { isError: true }),
      ...(structured
        ? { structuredContent: data, content: [] }
        : { content: [{ type: 'text', text: JSON.stringify(data) }] }),
    });
  };

  return {
    calls,
    state,
    /** Calls for one task, or every call except capability discovery. */
    sent: task => calls.filter(call => (task ? call.task === task : call.task !== 'get_adcp_capabilities')),
    options: { adcpVersion: '3.3.0', timeout_ms: 5000, transport: { trustedFetchFn } },
  };
}

const CONTEXT_ACCOUNT = { brand: BRAND, operator: OPERATOR, sandbox: true };

/** A storyboard with one account fixture and the given steps. */
function storyboard({
  strategies = ['discover', 'construct'],
  requires = ['fixture_account_resolution_runner'],
  fixture = {},
  steps,
  phases,
  match = [{ path: '/sandbox', operator: 'equals', value: true }],
  allowReuse,
  ...rest
} = {}) {
  return {
    id: 'account_resolution_probe',
    version: '1.0.0',
    title: 'Account resolution probe',
    category: 'core',
    summary: 'probe',
    narrative: 'probe',
    agent: { interaction_model: 'media_buy_seller', capabilities: [] },
    caller: { role: 'buyer_agent' },
    requires,
    context: { account: CONTEXT_ACCOUNT },
    fixtures: {
      accounts: [
        {
          account_id: HANDLE,
          fixture: {
            brand: BRAND,
            operator: OPERATOR,
            billing: 'operator',
            status: 'active',
            sandbox: true,
            ...fixture,
          },
        },
      ],
    },
    account_resolution: [
      {
        handle: HANDLE,
        strategies,
        ...(strategies.includes('discover') && { match }),
        ...(allowReuse !== undefined && { allow_reuse: allowReuse }),
      },
    ],
    phases: phases ?? [{ id: 'main', title: 'Main', narrative: 'Main', steps: steps ?? [readStep()] }],
    ...rest,
  };
}

function readStep(extra = {}) {
  return {
    id: 'read_buys',
    title: 'Read media buys',
    task: 'get_media_buys',
    stateful: false,
    sample_request: { account: '$context.account' },
    ...extra,
  };
}

function findStep(result, id) {
  return result.phases.flatMap(phase => phase.steps).find(step => step.step_id === id);
}

module.exports = {
  account,
  BASE_TOOLS,
  ACCOUNT_TOOLS,
  BRAND,
  CONTEXT_ACCOUNT,
  createSeller,
  ENDPOINT,
  findStep,
  HANDLE,
  OPERATOR,
  readStep,
  storyboard,
};
