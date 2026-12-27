const { describe, it } = require('node:test');
const { DEFAULT_ADCP_VERSION, toReleasePrecisionVersion } = require('../dist/lib/version.js');
const assert = require('node:assert');
const express = require('express');
const { Role, SendMessageRequest, TaskState } = require('@a2a-js/sdk');
const {
  ClientFactory,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
  ServiceParameters,
  withA2AExtensions,
} = require('@a2a-js/sdk/client');
const { createAdcpServer: _createAdcpServer } = require('../dist/lib/server/create-adcp-server');
const { createA2AAdapter } = require('../dist/lib/server/a2a-adapter');
const { createAdcpServerFromPlatform } = require('../dist/lib/server/decisioning/runtime/from-platform');
const { createInMemoryTaskRegistry } = require('../dist/lib/server/decisioning/runtime/task-registry');
const { InMemoryStateStore } = require('../dist/lib/server/state-store');
const { adcpError } = require('../dist/lib/server/errors');
const { createIdempotencyStore, memoryBackend } = require('../dist/lib/server/idempotency');

// Opt out of strict response validation for sparse handler fixtures —
// same rationale as server-create-adcp-server.test.js.
function createAdcpServer(config) {
  return _createAdcpServer({
    resolveAccount: ref => (ref ? { account_id: ref.account_id ?? JSON.stringify(ref), status: 'active' } : undefined),
    ...config,
    stateStore: config?.stateStore ?? new InMemoryStateStore(),
    validation: { requests: 'off', responses: 'off', ...(config?.validation ?? {}) },
  });
}

function baseCard(overrides) {
  return {
    name: 'Test Agent',
    description: 'Test agent',
    url: 'https://example.com/a2a',
    version: '1.0.0',
    provider: { organization: 'Test Co', url: 'https://example.com' },
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
    ...overrides,
  };
}

function randomUuid() {
  return (
    '00000000-0000-0000-0000-' +
    Math.floor(Math.random() * 1e12)
      .toString()
      .padStart(12, '0')
  );
}

function dataPartMessage(skill, input) {
  return {
    kind: 'message',
    messageId: randomUuid(),
    role: 'user',
    parts: [{ kind: 'data', data: { skill, input } }],
  };
}

async function listen(app) {
  const server = app.listen(0);
  if (!server.listening) {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
  }
  return server;
}

async function close(server) {
  if (!server.listening) return;
  await new Promise((resolve, reject) => {
    server.close(err => (err ? reject(err) : resolve()));
  });
}

async function postJsonRpc(app, body, headers = {}, includeLegacyExtension = true) {
  const server = await listen(app);
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(includeLegacyExtension && {
          'x-a2a-extensions': 'https://adcontextprotocol.org/extensions/adcp/v3',
        }),
        ...headers,
      },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    return { status: res.status, body: json };
  } finally {
    await close(server);
  }
}

async function getAgentCard(app, headers = {}) {
  const server = await listen(app);
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/.well-known/agent-card.json`, { headers });
    return { status: res.status, body: await res.json() };
  } finally {
    await close(server);
  }
}

function messageSend(message) {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'message/send',
    params: { message },
  };
}

function taskGet(taskId) {
  return { jsonrpc: '2.0', id: 1, method: 'tasks/get', params: { id: taskId } };
}

function taskCancel(taskId) {
  return { jsonrpc: '2.0', id: 1, method: 'tasks/cancel', params: { id: taskId } };
}

function mountAdapter(a2a) {
  const app = express();
  app.use(express.json());
  app.use('/.well-known/agent-card.json', a2a.agentCardHandler);
  app.use('/', a2a.jsonRpcHandler);
  return app;
}

function createComplianceDecisioningServer({ principalMode = 'sandbox' } = {}) {
  return createAdcpServerFromPlatform(
    {
      capabilities: {
        specialisms: ['sales-non-guaranteed'],
        creative_agents: [{ agent_url: 'https://example.com/creative-agent/mcp' }],
        channels: ['display'],
        pricingModels: ['cpm'],
        config: {},
        compliance_testing: {},
      },
      statusMappers: {},
      accounts: {
        resolve: async () => ({
          id: `${principalMode}_acc_1`,
          operator: 'example.com',
          mode: principalMode,
          ctx_metadata: {},
          authInfo: { kind: 'api_key' },
        }),
      },
      sales: {
        getProducts: async () => ({ products: [] }),
        createMediaBuy: async () => ({
          media_buy_id: 'mb_1',
          status: 'pending_creatives',
          confirmed_at: '2026-04-28T00:00:00Z',
          packages: [],
        }),
        updateMediaBuy: async () => ({ media_buy_id: 'mb_1', status: 'active' }),
        syncCreatives: async () => [],
        getMediaBuyDelivery: async () => ({
          currency: 'USD',
          reporting_period: { start: '2026-04-01', end: '2026-04-30' },
          media_buy_deliveries: [],
        }),
      },
    },
    {
      name: 'a2a-comply-host',
      version: '0.0.1',
      validation: { requests: 'off', responses: 'off' },
      stateStore: new InMemoryStateStore(),
      taskRegistry: createInMemoryTaskRegistry(),
      resolveIdempotencyPrincipal: () => 'a2a-test-principal',
      complyTest: {
        force: {
          creative_status: async params => ({
            success: true,
            transition: 'forced',
            resource_type: 'creative',
            resource_id: params.creative_id,
            previous_state: 'pending_review',
            current_state: params.status,
          }),
        },
      },
    }
  );
}

describe('createA2AAdapter', () => {
  describe('A2A 1.0 official client', () => {
    it('negotiates the required AdCP extension and completes a native round trip', async () => {
      const app = express();
      const server = await listen(app);
      try {
        const port = server.address().port;
        const baseUrl = `http://127.0.0.1:${port}`;
        const adcp = createAdcpServer({ mediaBuy: { getProducts: async () => ({ products: [] }) } });
        const a2a = createA2AAdapter({ server: adcp, agentCard: baseCard({ url: `${baseUrl}/a2a` }) });
        app.use(express.json());
        app.use('/.well-known/agent-card.json', a2a.agentCardHandler);
        app.use('/a2a', a2a.jsonRpcHandler);

        let activatedExtension;
        const fetchImpl = async (input, init) => {
          const response = await fetch(input, init);
          if ((init?.method ?? 'GET') === 'POST') {
            activatedExtension = response.headers.get('a2a-extensions');
          }
          return response;
        };
        const legacyCompat = { enabled: true };
        const factory = new ClientFactory({
          transports: [new JsonRpcTransportFactory({ fetchImpl, legacyCompat })],
          cardResolver: new DefaultAgentCardResolver({ fetchImpl, legacyCompat }),
        });
        const client = await factory.createFromUrl(`${baseUrl}/.well-known/agent-card.json`, '');
        assert.strictEqual(client.protocolVersion, '1.0');

        const result = await client.sendMessage(
          {
            tenant: '',
            message: {
              messageId: randomUuid(),
              contextId: '',
              taskId: '',
              role: Role.ROLE_USER,
              parts: [
                {
                  content: {
                    $case: 'data',
                    value: { skill: 'get_products', input: { buying_mode: 'brief', brief: 'display' } },
                  },
                  metadata: undefined,
                  filename: '',
                  mediaType: 'application/json',
                },
              ],
              metadata: undefined,
              extensions: ['https://adcontextprotocol.org/extensions/adcp/v3'],
              referenceTaskIds: [],
            },
            configuration: undefined,
            metadata: undefined,
          },
          {
            serviceParameters: ServiceParameters.create(
              withA2AExtensions('https://adcontextprotocol.org/extensions/adcp/v3')
            ),
          }
        );

        assert.strictEqual(result.status.state, TaskState.TASK_STATE_COMPLETED);
        assert.strictEqual(activatedExtension, 'https://adcontextprotocol.org/extensions/adcp/v3');
      } finally {
        await close(server);
      }
    });

    it('rejects a native request that does not activate the required AdCP extension', async () => {
      const adcp = createAdcpServer({ mediaBuy: { getProducts: async () => ({ products: [] }) } });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      const params = SendMessageRequest.toJSON({
        tenant: '',
        message: {
          messageId: randomUuid(),
          contextId: '',
          taskId: '',
          role: Role.ROLE_USER,
          parts: [
            {
              content: { $case: 'data', value: { skill: 'get_products', input: { buying_mode: 'brief' } } },
              metadata: undefined,
              filename: '',
              mediaType: 'application/json',
            },
          ],
          metadata: undefined,
          extensions: [],
          referenceTaskIds: [],
        },
        configuration: undefined,
        metadata: undefined,
      });
      const res = await postJsonRpc(
        app,
        { jsonrpc: '2.0', id: 1, method: 'SendMessage', params },
        {
          'A2A-Version': '1.0',
          'A2A-Extensions': `https://attacker.example/?extension=${encodeURIComponent(
            'https://adcontextprotocol.org/extensions/adcp/v3'
          )}`,
        },
        false
      );
      assert.strictEqual(res.body.result.task.status.state, 'TASK_STATE_FAILED');
      assert.strictEqual(res.body.result.task.artifacts[0].parts[0].data.reason, 'REQUIRED_EXTENSION_MISSING');
    });

    it('can disable the legacy handler and advertise only the native 1.0 interface', async () => {
      const adcp = createAdcpServer({ mediaBuy: { getProducts: async () => ({ products: [] }) } });
      const a2a = createA2AAdapter({
        server: adcp,
        agentCard: baseCard(),
        legacyCompat: { enabled: false },
      });
      const card = await a2a.getAgentCard();
      assert.deepStrictEqual(
        card.supportedInterfaces.map(candidate => candidate.protocolVersion),
        ['1.0']
      );

      const app = mountAdapter(a2a);
      const cardResponse = await getAgentCard(app, { 'A2A-Version': '0.3' });
      assert.ok(Array.isArray(cardResponse.body.supportedInterfaces));
      assert.strictEqual(cardResponse.body.url, undefined);

      const legacyResponse = await postJsonRpc(app, messageSend(dataPartMessage('get_products', {})), {
        'A2A-Version': '1.0',
      });
      assert.strictEqual(legacyResponse.body.error.code, -32601);
    });
  });

  describe('agent card', () => {
    it('exposes seller identity fields and auto-seeds skills from registered tools', async () => {
      const adcp = createAdcpServer({
        mediaBuy: { getProducts: async () => ({ products: [] }) },
        signals: { getSignals: async () => ({ signals: [] }) },
      });
      const a2a = createA2AAdapter({ server: adcp, agentCard: baseCard() });
      const app = mountAdapter(a2a);
      const res = await getAgentCard(app);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.name, 'Test Agent');
      assert.strictEqual(res.body.url, 'https://example.com/a2a');
      assert.ok(Array.isArray(res.body.skills));
      const skillIds = res.body.skills.map(s => s.id);
      assert.ok(skillIds.includes('get_products'), 'get_products skill derived');
      assert.ok(skillIds.includes('get_signals'), 'get_signals skill derived');
      assert.ok(skillIds.includes('get_adcp_capabilities'), 'capabilities tool derived');
      assert.ok(res.body.capabilities, 'capabilities block present');
      assert.strictEqual(res.body.capabilities.streaming, false);
      assert.strictEqual(res.body.capabilities.pushNotifications, false);
      assert.deepStrictEqual(res.body.provider, { organization: 'Test Co', url: 'https://example.com' });

      const nativeCard = await a2a.getAgentCard();
      assert.strictEqual(nativeCard.supportedInterfaces[0].protocolVersion, '1.0');
      assert.strictEqual(nativeCard.supportedInterfaces[0].protocolBinding, 'JSONRPC');
      assert.ok(
        nativeCard.capabilities.extensions.some(
          extension =>
            extension.uri === 'https://adcontextprotocol.org/extensions/adcp/v3' && extension.required === true
        ),
        'AdCP 3.2 profile is advertised as a required A2A 1.0 extension'
      );

      const nativeWire = await getAgentCard(app, { 'A2A-Version': '1.0' });
      assert.strictEqual(nativeWire.status, 200);
      assert.deepStrictEqual(nativeWire.body.securitySchemes.bearer, {
        httpAuthSecurityScheme: { scheme: 'bearer' },
      });
      assert.ok(Array.isArray(nativeWire.body.supportedInterfaces));
      assert.strictEqual(nativeWire.body.supportedInterfaces[0].protocolBinding, 'JSONRPC');
      assert.strictEqual(
        nativeWire.body.capabilities.extensions.find(
          extension => extension.uri === 'https://adcontextprotocol.org/extensions/adcp/v3'
        ).required,
        true
      );
    });

    it('omits comply_test_controller from public A2A agent-card skills', async () => {
      const adcp = createComplianceDecisioningServer();
      const a2a = createA2AAdapter({ server: adcp, agentCard: baseCard() });
      const card = await a2a.getAgentCard();
      const skillIds = card.skills.map(s => s.id);
      assert.ok(skillIds.includes('get_products'), 'ordinary AdCP tools remain advertised');
      assert.ok(skillIds.includes('tasks/get'), 'A2A card advertises the spec slash task polling skill');
      assert.ok(!skillIds.includes('tasks_get'), 'MCP-safe task polling alias is not advertised as an A2A skill');
      assert.ok(!skillIds.includes('comply_test_controller'), 'compliance controller is not public-card discoverable');
      assert.ok(skillIds.includes('get_adcp_capabilities'), 'capabilities tool remains discoverable');
    });

    it('uses per-tool version availability when deriving A2A skills', async () => {
      const adcp = createAdcpServer({
        name: '3.0 A2A seller',
        version: '1.0.0',
        adcpVersion: '3.0.25',
        capabilities: { supported_versions: ['3.0.25', '3.1.18'] },
        toolVersions: { get_signals: { min: '3.1' } },
        mediaBuy: { getProducts: async () => ({ products: [] }) },
        signals: { getSignals: async () => ({ signals: [] }) },
      });
      const card = await createA2AAdapter({ server: adcp, agentCard: baseCard() }).getAgentCard();
      const skillIds = card.skills.map(skill => skill.id);
      assert.ok(skillIds.includes('get_products'));
      assert.ok(!skillIds.includes('get_signals'));
    });

    it('derives unversioned A2A discovery from the default rather than the supported ceiling', async () => {
      const adcp = createAdcpServer({
        name: 'dual-version A2A seller',
        version: '1.0.0',
        adcpVersion: '3.2.1',
        defaultAdcpVersion: '3.1.18',
        capabilities: { supported_versions: ['3.1.18', '3.2.1'] },
        mediaBuy: {
          getProducts: async () => ({ products: [] }),
          listProducts: async () => ({ outcome: 'listed', products: [], feed_version: 'feed-1' }),
        },
      });

      const card = await createA2AAdapter({ server: adcp, agentCard: baseCard() }).getAgentCard();
      const skillIds = card.skills.map(skill => skill.id);
      assert.ok(skillIds.includes('get_products'));
      assert.ok(!skillIds.includes('list_products'));
    });

    it('cannot reintroduce an unavailable tasks/get through A2A skill overrides', async () => {
      const adcp = createAdcpServer({
        name: '3.2 A2A task seller',
        version: '1.0.0',
        adcpVersion: '3.2.1',
        capabilities: { supported_versions: ['3.1.18', '3.2.1'] },
        toolVersions: { tasks_get: { max: '3.1' } },
        customTools: {
          tasks_get: {
            handler: async () => ({ content: [{ type: 'text', text: '{}' }], structuredContent: {} }),
          },
        },
      });
      const card = await createA2AAdapter({
        server: adcp,
        agentCard: baseCard({
          skills: [{ id: 'tasks/get', name: 'tasks/get', description: 'poll tasks', tags: ['adcp'] }],
        }),
      }).getAgentCard();
      assert.ok(!card.skills.some(skill => skill.id === 'tasks/get'));
    });

    it('filters comply_test_controller from seller-supplied A2A skill overrides', async () => {
      const adcp = createComplianceDecisioningServer();
      const a2a = createA2AAdapter({
        server: adcp,
        agentCard: baseCard({
          skills: [
            { id: 'get_products', name: 'get_products', description: 'public sales tool', tags: ['adcp'] },
            {
              id: 'comply_test_controller',
              name: 'comply_test_controller',
              description: 'private compliance tool',
              tags: ['adcp'],
            },
          ],
        }),
      });
      const card = await a2a.getAgentCard();
      const skillIds = card.skills.map(s => s.id);
      assert.deepStrictEqual(skillIds, ['get_products', 'get_adcp_capabilities']);
    });

    it('allows seller to override skills entirely', async () => {
      const adcp = createAdcpServer({
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      const a2a = createA2AAdapter({
        server: adcp,
        agentCard: baseCard({
          skills: [{ id: 'custom', name: 'Custom', description: 'hand-written', tags: ['enriched'] }],
        }),
      });
      const card = await a2a.getAgentCard();
      assert.strictEqual(card.skills.length, 2);
      assert.strictEqual(card.skills[0].id, 'custom');
      assert.strictEqual(card.skills[1].id, 'get_adcp_capabilities');
    });

    it('fails loud at boot when agent card is missing required fields', () => {
      const adcp = createAdcpServer({
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      assert.throws(
        () =>
          createA2AAdapter({
            server: adcp,
            agentCard: { name: 'Missing URL', description: 'nope', version: '1.0.0' },
          }),
        /missing required fields/i
      );
    });

    it('exposes framework-owned protocol task skills on a protocol-only server', async () => {
      const adcp = createAdcpServer({ taskRegistry: createInMemoryTaskRegistry() });
      const a2a = createA2AAdapter({ server: adcp, agentCard: baseCard() });
      const card = await a2a.getAgentCard();
      const skillIds = card.skills.map(s => s.id);
      assert.ok(skillIds.includes('get_task_status'));
      assert.ok(skillIds.includes('list_tasks'));
      assert.ok(skillIds.includes('get_adcp_capabilities'), 'capabilities tool remains discoverable');
    });
  });

  describe('mount() helper', () => {
    async function jsonRpcAt(app, path, body) {
      const server = await listen(app);
      try {
        const port = server.address().port;
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-a2a-extensions': 'https://adcontextprotocol.org/extensions/adcp/v3',
          },
          body: JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() };
      } finally {
        await close(server);
      }
    }

    async function cardAt(app, path) {
      const server = await listen(app);
      try {
        const port = server.address().port;
        const res = await fetch(`http://127.0.0.1:${port}${path}`);
        return { status: res.status, body: res.status === 200 ? await res.json() : null };
      } finally {
        await close(server);
      }
    }

    it('derives basePath from agent-card URL pathname and mounts all four routes', async () => {
      const adcp = createAdcpServer({
        mediaBuy: { getProducts: async () => ({ products: [{ product_id: 'p1' }] }) },
      });
      const a2a = createA2AAdapter({
        server: adcp,
        agentCard: baseCard({ url: 'https://example.com/a2a' }),
      });
      const app = express();
      app.use(express.json());
      a2a.mount(app);

      // Agent card at both locations
      const atBase = await cardAt(app, '/a2a/.well-known/agent-card.json');
      assert.strictEqual(atBase.status, 200);
      assert.strictEqual(atBase.body.name, 'Test Agent');
      const atRoot = await cardAt(app, '/.well-known/agent-card.json');
      assert.strictEqual(atRoot.status, 200);
      assert.strictEqual(atRoot.body.name, 'Test Agent');

      // JSON-RPC at the derived basePath
      const rpc = await jsonRpcAt(app, '/a2a', messageSend(dataPartMessage('get_products', { brief: 'ctv' })));
      assert.strictEqual(rpc.status, 200);
      assert.strictEqual(rpc.body.result?.status?.state, 'completed');
    });

    it('wellKnownAtRoot: false omits origin-root mount', async () => {
      const adcp = createAdcpServer({
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      const a2a = createA2AAdapter({
        server: adcp,
        agentCard: baseCard({ url: 'https://example.com/a2a' }),
      });
      const app = express();
      app.use(express.json());
      a2a.mount(app, { wellKnownAtRoot: false });

      const atBase = await cardAt(app, '/a2a/.well-known/agent-card.json');
      assert.strictEqual(atBase.status, 200, 'base-path card still mounted');
      const atRoot = await cardAt(app, '/.well-known/agent-card.json');
      assert.strictEqual(atRoot.status, 404, 'origin-root mount suppressed');
    });

    it('accepts explicit basePath override', async () => {
      const adcp = createAdcpServer({
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      const a2a = createA2AAdapter({
        server: adcp,
        agentCard: baseCard({ url: 'https://example.com/a2a' }),
      });
      const app = express();
      app.use(express.json());
      a2a.mount(app, { basePath: '/agents/foo' });

      const card = await cardAt(app, '/agents/foo/.well-known/agent-card.json');
      assert.strictEqual(card.status, 200);
      const missed = await cardAt(app, '/a2a/.well-known/agent-card.json');
      assert.strictEqual(missed.status, 404, 'default basePath not used when overridden');
    });

    it('falls back to /a2a when agent-card URL has no pathname', async () => {
      const adcp = createAdcpServer({
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      const a2a = createA2AAdapter({
        server: adcp,
        agentCard: baseCard({ url: 'https://example.com' }), // no path
      });
      const app = express();
      app.use(express.json());
      a2a.mount(app);

      const card = await cardAt(app, '/a2a/.well-known/agent-card.json');
      assert.strictEqual(card.status, 200, 'fallback basePath is /a2a');
    });
  });

  describe('message/send routing', () => {
    it('negotiates the pinned release and downshifts newer pins through the executor', async () => {
      const adcp = createAdcpServer({
        name: 'Preview',
        version: '1.0.0',
        adcpVersion: DEFAULT_ADCP_VERSION,
        defaultAdcpVersion: '3.2.1',
        capabilities: { supported_versions: ['3.2.1', DEFAULT_ADCP_VERSION] },
        mediaBuy: { getProducts: async () => ({ products: [], cache_scope: 'public' }) },
      });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      // A newer pin downshifts to the highest advertised release at or below it:
      // the SDK's 3.3 pin. (A preview SDK pin would never be selected by a stable
      // pin, so this expectation assumes the GA pin.)
      for (const [pin, expected] of [
        ['3.4', toReleasePrecisionVersion(DEFAULT_ADCP_VERSION)],
        [DEFAULT_ADCP_VERSION, toReleasePrecisionVersion(DEFAULT_ADCP_VERSION)],
        ['3.2', '3.2'],
      ]) {
        const res = await postJsonRpc(app, messageSend(dataPartMessage('get_products', { adcp_version: pin })));
        assert.strictEqual(res.body.result.status.state, 'completed', JSON.stringify(res.body));
        const data = res.body.result.artifacts[0].parts.find(part => part.kind === 'data').data;
        assert.strictEqual(data.adcp_version, expected);
      }
      const refused = await postJsonRpc(
        app,
        messageSend(
          // A prerelease pin selects only an exactly advertised prerelease.
          dataPartMessage('get_products', { adcp_version: '3.3-' + 'rc.2' })
        )
      );
      assert.match(JSON.stringify(refused.body), /VERSION_UNSUPPORTED/);
      // 3.3-rc.3 is the one wire alias of 3.3 until SDK 18 (adcontextprotocol/adcp#9223):
      // served as 3.3 over A2A too, echoing the alias.
      const alias = await postJsonRpc(app, messageSend(dataPartMessage('get_products', { adcp_version: '3.3-rc.3' })));
      assert.strictEqual(alias.body.result.status.state, 'completed', JSON.stringify(alias.body));
      const aliasData = alias.body.result.artifacts[0].parts.find(part => part.kind === 'data').data;
      assert.strictEqual(aliasData.adcp_version, '3.3-rc.3');
    });

    it('Success arm → Task.state=completed + DataPart artifact', async () => {
      const adcp = createAdcpServer({
        mediaBuy: { getProducts: async () => ({ products: [{ product_id: 'p1' }] }) },
      });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      const res = await postJsonRpc(app, messageSend(dataPartMessage('get_products', { brief: 'premium' })));
      assert.strictEqual(res.status, 200);
      assert.ok(res.body.result, 'JSON-RPC success result');
      assert.strictEqual(res.body.result.kind, 'task');
      assert.strictEqual(res.body.result.status.state, 'completed', JSON.stringify(res.body));
      const artifacts = res.body.result.artifacts ?? [];
      assert.strictEqual(artifacts.length, 1);
      const dataPart = artifacts[0].parts.find(p => p.kind === 'data');
      assert.ok(dataPart, 'artifact carries DataPart');
      assert.deepStrictEqual(dataPart.data.products, [{ product_id: 'p1' }]);
    });

    it('Submitted AdCP arm → A2A state=completed; adcp_task_id on artifact.metadata', async () => {
      const adcp = createAdcpServer({
        mediaBuy: {
          createMediaBuy: async () => ({
            status: 'submitted',
            task_id: 'tk_async_1',
            message: 'Queued for IO signature',
          }),
        },
      });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      const res = await postJsonRpc(
        app,
        messageSend(
          dataPartMessage('create_media_buy', {
            account: { account_id: 'a1' },
            brand: { brand_id: 'b1' },
            start_time: '2026-01-01T00:00:00Z',
            end_time: '2026-02-01T00:00:00Z',
          })
        )
      );
      // A2A Task.state tracks the transport call — completed means the HTTP
      // call finished; the AdCP-level async state lives inside the artifact.
      assert.strictEqual(res.body.result.status.state, 'completed');
      const artifact = res.body.result.artifacts[0];
      assert.strictEqual(
        artifact.metadata?.adcp_task_id,
        'tk_async_1',
        'AdCP task_id lives on artifact.metadata (A2A extension convention), not in DataPart data'
      );
      const dataPart = artifact.parts[0];
      assert.strictEqual(dataPart.data.status, 'submitted', 'AdCP response preserved in DataPart');
      assert.strictEqual(dataPart.data.task_id, 'tk_async_1', 'AdCP task_id also on the wire payload per spec');
      // A2A task id is the SDK-generated one, not the AdCP task_id.
      assert.notStrictEqual(res.body.result.id, 'tk_async_1');
      // Transport metadata must NOT leak into DataPart data — that shape
      // is the AdCP tool's typed response and needs to validate cleanly.
      assert.strictEqual(dataPart.data.adcp_task_id, undefined, 'transport metadata stays out of AdCP payload');
    });

    for (const pauseStatus of ['input-required', 'auth-required']) {
      it(`${pauseStatus} AdCP arm is terminal and explicitly nonresumable in the v0 server adapter`, async () => {
        let calls = 0;
        const adcp = createAdcpServer({
          mediaBuy: {
            createMediaBuy: async () => {
              calls += 1;
              return {
                status: pauseStatus,
                message: `Seller returned ${pauseStatus}`,
                field: 'approval',
              };
            },
          },
        });
        const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
        const res = await postJsonRpc(
          app,
          messageSend(
            dataPartMessage('create_media_buy', {
              account: { account_id: 'a1' },
              brand: { brand_id: 'b1' },
              start_time: '2026-01-01T00:00:00Z',
              end_time: '2026-02-01T00:00:00Z',
            })
          )
        );
        assert.strictEqual(res.body.result.status.state, 'completed', JSON.stringify(res.body));
        assert.match(res.body.result.id, /^[A-Za-z0-9-]+$/);
        assert.strictEqual(res.body.result.artifacts[0].parts[0].data.status, pauseStatus);
        assert.strictEqual(res.body.result.artifacts[0].parts[0].data.field, 'approval');

        const taskId = res.body.result.id;
        const persisted = await postJsonRpc(app, taskGet(taskId));
        assert.strictEqual(persisted.body.result.status.state, 'completed');

        const continuation = dataPartMessage('create_media_buy', { input: 'approved' });
        continuation.taskId = taskId;
        continuation.contextId = res.body.result.contextId;
        const resumed = await postJsonRpc(app, messageSend(continuation));
        assert.ok(resumed.body.error, 'the official A2A handler rejects continuation of a terminal task');
        assert.match(resumed.body.error.message, /terminal state|cannot be modified/i);
        assert.strictEqual(calls, 1, 'continuation must not re-enter the mutation handler');
      });
    }

    it('Error arm → Task.state=failed with errors[] preserved on artifact', async () => {
      const adcp = createAdcpServer({
        mediaBuy: {
          createMediaBuy: async () => ({
            errors: [{ code: 'PRODUCT_NOT_FOUND', message: 'gone' }],
          }),
        },
      });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      const res = await postJsonRpc(
        app,
        messageSend(
          dataPartMessage('create_media_buy', {
            account: { account_id: 'a1' },
            brand: { brand_id: 'b1' },
            start_time: '2026-01-01T00:00:00Z',
            end_time: '2026-02-01T00:00:00Z',
          })
        )
      );
      assert.strictEqual(res.body.result.status.state, 'failed');
      const dataPart = res.body.result.artifacts[0].parts[0];
      assert.ok(Array.isArray(dataPart.data.errors));
      assert.strictEqual(dataPart.data.errors[0].code, 'PRODUCT_NOT_FOUND');
    });

    it('adcpError envelope → Task.state=failed with adcp_error on artifact', async () => {
      const adcp = createAdcpServer({
        mediaBuy: {
          getProducts: async () => adcpError('RATE_LIMITED', { message: 'slow down', retry_after: 30 }),
        },
      });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      const res = await postJsonRpc(app, messageSend(dataPartMessage('get_products', { brief: 'x' })));
      assert.strictEqual(res.body.result.status.state, 'failed');
      const dataPart = res.body.result.artifacts[0].parts[0];
      assert.ok(dataPart.data.adcp_error, 'adcp_error present on artifact');
      assert.strictEqual(dataPart.data.adcp_error.code, 'RATE_LIMITED');
    });

    it('handler returning { isError: true } without adcp_error routes as error_arm', async () => {
      // Classifier coverage: a hand-rolled error envelope (isError: true +
      // structuredContent that doesn't carry adcp_error or a spec errors[])
      // must still surface as Task.state='failed' and preserve whatever
      // structuredContent the handler shipped — no silent Success-path wrap.
      const adcp = createAdcpServer({
        mediaBuy: {
          getProducts: async () => ({
            content: [{ type: 'text', text: 'custom failure' }],
            isError: true,
            structuredContent: { reason: 'custom', detail: 'hand-rolled' },
          }),
        },
      });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      const res = await postJsonRpc(app, messageSend(dataPartMessage('get_products', { brief: 'x' })));
      assert.strictEqual(res.body.result.status.state, 'failed');
      const dataPart = res.body.result.artifacts[0].parts[0];
      assert.strictEqual(dataPart.data.reason, 'custom', 'hand-rolled structuredContent preserved');
      assert.strictEqual(dataPart.data.detail, 'hand-rolled');
    });

    it('accepts { skill, parameters } as an alias for { skill, input }', async () => {
      // Backward-compat: the in-tree A2A client at src/lib/protocols/a2a.ts
      // shipped first and uses `parameters`. The adapter tolerates both so
      // same-SDK send/receive works end-to-end.
      let sawBrief;
      const adcp = createAdcpServer({
        mediaBuy: {
          getProducts: async params => {
            sawBrief = params.brief;
            return { products: [] };
          },
        },
      });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      const res = await postJsonRpc(
        app,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'message/send',
          params: {
            message: {
              kind: 'message',
              messageId: randomUuid(),
              role: 'user',
              parts: [{ kind: 'data', data: { skill: 'get_products', parameters: { brief: 'premium' } } }],
            },
          },
        },
        {},
        false
      );
      assert.strictEqual(res.body.result.status.state, 'completed');
      assert.strictEqual(sawBrief, 'premium', 'parameters alias threaded into handler args');
    });

    it('DataPart with null data surfaces as failed with INVALID_INVOCATION (not uncaught TypeError)', async () => {
      const adcp = createAdcpServer({
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      const res = await postJsonRpc(
        app,
        messageSend({
          kind: 'message',
          messageId: randomUuid(),
          role: 'user',
          parts: [{ kind: 'data', data: null }],
        })
      );
      assert.strictEqual(res.body.result.status.state, 'failed');
      const dataPart = res.body.result.artifacts[0].parts[0];
      assert.strictEqual(dataPart.data.reason, 'INVALID_INVOCATION', 'null data guard fires before destructure');
    });

    it('invalid DataPart (missing skill) surfaces as failed with INVALID_INVOCATION', async () => {
      const adcp = createAdcpServer({
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      const res = await postJsonRpc(
        app,
        messageSend({
          kind: 'message',
          messageId: randomUuid(),
          role: 'user',
          parts: [{ kind: 'data', data: { not_a_skill: true } }],
        })
      );
      assert.strictEqual(res.body.result.status.state, 'failed');
      const dataPart = res.body.result.artifacts[0].parts[0];
      assert.strictEqual(dataPart.data.reason, 'INVALID_INVOCATION');
    });

    it('guessed comply_test_controller skill from a live principal fails as method-not-found', async () => {
      const adcp = createComplianceDecisioningServer({ principalMode: 'live' });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      const res = await postJsonRpc(
        app,
        messageSend(
          dataPartMessage('comply_test_controller', {
            scenario: 'force_creative_status',
            params: { creative_id: 'cr_1', status: 'approved' },
          })
        )
      );

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.result.status.state, 'failed');
      const dataPart = res.body.result.artifacts[0].parts[0];
      assert.strictEqual(dataPart.data.reason, 'HANDLER_THREW');
      assert.strictEqual(dataPart.data.message, 'The A2A tool invocation failed.');
    });
  });

  describe('tasks/get polling', () => {
    it('returns the completed Task for a prior message/send result', async () => {
      const adcp = createAdcpServer({
        mediaBuy: { getProducts: async () => ({ products: [{ product_id: 'p1' }] }) },
      });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      const send = await postJsonRpc(app, messageSend(dataPartMessage('get_products', { brief: 'x' })));
      const taskId = send.body.result.id;
      const get = await postJsonRpc(app, taskGet(taskId));
      assert.strictEqual(get.body.result.id, taskId);
      assert.strictEqual(get.body.result.status.state, 'completed');
    });
  });

  describe('tasks/cancel', () => {
    it('returns TaskNotCancelable when task already completed', async () => {
      const adcp = createAdcpServer({
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      const send = await postJsonRpc(app, messageSend(dataPartMessage('get_products', { brief: 'x' })));
      const taskId = send.body.result.id;
      assert.strictEqual(send.body.result.status.state, 'completed', 'task completed synchronously');
      const cancel = await postJsonRpc(app, taskCancel(taskId));
      assert.ok(cancel.body.error, 'cancel on completed task returns a JSON-RPC error');
      const err = cancel.body.error;
      // A2A's TaskNotCancelable spec code is -32002; accept the spec code
      // OR a message mentioning cancellation, since the exact surface
      // depends on the SDK version.
      assert.ok(
        err.code === -32002 || /cancel/i.test(err.message ?? ''),
        `expected TaskNotCancelable-shaped error, got ${JSON.stringify(err)}`
      );
    });

    it('returns an error when canceling an unknown task id', async () => {
      const adcp = createAdcpServer({
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      const cancel = await postJsonRpc(app, taskCancel('00000000-0000-0000-0000-000000000000'));
      assert.ok(cancel.body.error, 'unknown task cancel returns a JSON-RPC error');
    });
  });

  describe('authenticate', () => {
    it('rejects when authenticate returns null', async () => {
      const adcp = createAdcpServer({
        mediaBuy: { getProducts: async () => ({ products: [] }) },
      });
      const a2a = createA2AAdapter({
        server: adcp,
        agentCard: baseCard(),
        async authenticate() {
          return null;
        },
      });
      const app = mountAdapter(a2a);
      const res = await postJsonRpc(app, messageSend(dataPartMessage('get_products', { brief: 'x' })));
      // Rejection surfaces as a JSON-RPC error (SDK wraps the thrown Error as -32000).
      assert.ok(res.body.error, 'rejection yields JSON-RPC error envelope');
    });

    it('propagates authInfo into ctx.authInfo', async () => {
      let sawAuth;
      const adcp = createAdcpServer({
        mediaBuy: {
          getProducts: async (_params, ctx) => {
            sawAuth = ctx.authInfo;
            return { products: [] };
          },
        },
      });
      const a2a = createA2AAdapter({
        server: adcp,
        agentCard: baseCard(),
        async authenticate() {
          return { token: 'abc', clientId: 'buyer_1', scopes: ['read'] };
        },
      });
      const app = mountAdapter(a2a);
      await postJsonRpc(app, messageSend(dataPartMessage('get_products', { brief: 'x' })));
      assert.ok(sawAuth, 'authInfo threaded into handler');
      assert.strictEqual(sawAuth.clientId, 'buyer_1');
      assert.deepStrictEqual(sawAuth.scopes, ['read']);
    });

    it('propagates the same A2A principal through account resolution and native platform context (#2765)', async () => {
      let resolverAuth;
      let nativeAuth;
      const platform = {
        capabilities: { specialisms: [], config: {} },
        accounts: {
          resolve: async (_ref, ctx) => {
            resolverAuth = ctx.authInfo;
            return { id: 'acct-a2a', name: 'A2A account', status: 'active', ctx_metadata: {} };
          },
        },
        statusMappers: {},
        sales: {
          getProducts: async (_req, ctx) => {
            nativeAuth = ctx.authInfo;
            return { products: [], cache_scope: 'account' };
          },
        },
      };
      const adcp = createAdcpServerFromPlatform(platform, {
        name: 'a2a-native-auth',
        version: '1.0.0',
        validation: { requests: 'off', responses: 'off' },
        stateStore: new InMemoryStateStore(),
      });
      const principal = {
        token: 'a2a-secret',
        clientId: 'buyer-a2a',
        scopes: ['read'],
        credential: { kind: 'api_key', key_id: 'buyer-a2a-key' },
      };
      const app = mountAdapter(
        createA2AAdapter({ server: adcp, agentCard: baseCard(), authenticate: async () => principal })
      );
      const response = await postJsonRpc(
        app,
        messageSend(dataPartMessage('get_products', { account: { account_id: 'acct-a2a' } }))
      );

      assert.strictEqual(resolverAuth, principal);
      assert.notStrictEqual(nativeAuth, principal);
      assert.deepStrictEqual(nativeAuth, principal);
      assert.ok(Object.isFrozen(nativeAuth));
      assert.ok(Object.isFrozen(nativeAuth.credential));
      assert.ok(!JSON.stringify(response.body).includes(principal.token));
    });
  });

  describe('idempotency replay across A2A transport', () => {
    it('replays a cached response on duplicate idempotency_key', async () => {
      let calls = 0;
      const adcp = createAdcpServer({
        idempotency: createIdempotencyStore({ backend: memoryBackend() }),
        // Idempotency needs a principal-scoping resolver; tenant_a is an
        // arbitrary test value (real deployments scope by authInfo).
        resolveSessionKey: () => 'tenant_a',
        mediaBuy: {
          createMediaBuy: async () => {
            calls += 1;
            return { media_buy_id: `mb_${calls}`, packages: [] };
          },
        },
      });
      const app = mountAdapter(createA2AAdapter({ server: adcp, agentCard: baseCard() }));
      const key = '11111111-1111-1111-1111-111111111111';
      const payload = {
        account: { account_id: 'a1' },
        brand: { brand_id: 'b1' },
        start_time: '2026-01-01T00:00:00Z',
        end_time: '2026-02-01T00:00:00Z',
        idempotency_key: key,
      };
      const first = await postJsonRpc(app, messageSend(dataPartMessage('create_media_buy', payload)));
      const second = await postJsonRpc(app, messageSend(dataPartMessage('create_media_buy', payload)));
      assert.strictEqual(calls, 1, 'handler ran exactly once');
      const firstId = first.body.result.artifacts[0].parts[0].data.media_buy_id;
      const secondId = second.body.result.artifacts[0].parts[0].data.media_buy_id;
      assert.strictEqual(firstId, secondId, 'replay returns identical media_buy_id');
    });
  });
});
