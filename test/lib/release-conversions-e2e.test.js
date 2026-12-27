/**
 * What an application that names no AdCP release reads and writes while the
 * SDK's types are a newer major's than the release on the wire: a client
 * calling sellers of every 3.x release, and a server called by buyers of every
 * 3.x release, over MCP and A2A.
 */

process.env.NODE_ENV = 'test';

const { after, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  ADCP_VERSION,
  LegacyContentStandardsAdapter,
  MemoryStorage,
  SingleAgentClient,
} = require('../../dist/lib/index.js');
const { AdcpError } = require('../../dist/lib/server/decisioning/index.js');
const { createAdcpServer } = require('../../dist/lib/server/create-adcp-server.js');
const protocols = require('../../dist/lib/protocols');
const { validateRequest, validateResponse } = require('../../dist/lib/validation/schema-validator.js');

const RELEASES = ['3.0', '3.1', '3.2', '3.3'];
const TOOLS = [
  'get_adcp_capabilities',
  'list_creatives',
  'calibrate_content',
  'get_media_buys',
  'create_media_buy',
  'update_media_buy',
  'get_signals',
  'update_property_list',
  'update_collection_list',
];

const json = (res, body) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/** A seller of one or more releases, over MCP or A2A, that records what it is sent. */
async function startSeller(t, { supported, protocol = 'mcp', answers = {} }) {
  const calls = [];
  const answer = (tool, args) => {
    if (tool === 'get_adcp_capabilities') {
      const listed = supported.filter(release => release !== '3.0');
      return {
        status: 'completed',
        ...(listed.length > 0 && { adcp_version: listed.at(-1) }),
        adcp: {
          major_versions: [3],
          ...(listed.length > 0 && { supported_versions: supported }),
          idempotency: { supported: true, replay_ttl_seconds: 86400 },
        },
        supported_protocols: ['media_buy'],
        account: { supported_billing: ['operator'] },
        media_buy: { buying_modes: ['brief'] },
      };
    }
    calls.push({ tool, args });
    return answers[tool](args);
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url.includes('/.well-known/agent')) {
      return json(res, {
        name: 'seller',
        description: 'seller',
        url: `http://127.0.0.1:${server.address().port}/a2a`,
        version: '1.0.0',
        protocolVersion: '0.3.0',
        defaultInputModes: ['application/json'],
        defaultOutputModes: ['application/json'],
        capabilities: { streaming: false, pushNotifications: false },
        skills: TOOLS.map(id => ({ id, name: id, description: id, tags: ['adcp'] })),
      });
    }
    if (req.method !== 'POST') return void res.writeHead(405).end();
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    const reply = result => json(res, { jsonrpc: '2.0', id: rpc.id, result });
    if (protocol === 'a2a') {
      const { skill, parameters, input } = rpc.params.message.parts.find(part => part.data).data;
      const data = answer(skill, parameters ?? input ?? {});
      const paused = data.pause !== undefined;
      const parts = [{ kind: 'data', data: paused ? { question: data.pause, field: 'approval' } : data }];
      return reply({
        kind: 'task',
        id: 'task-1',
        contextId: 'ctx',
        status: {
          state: paused ? 'input-required' : 'completed',
          timestamp: new Date().toISOString(),
          ...(paused && { message: { kind: 'message', messageId: 'm1', role: 'agent', parts } }),
        },
        artifacts: paused ? [] : [{ artifactId: 'result', parts }],
      });
    }
    if (rpc.method === 'notifications/initialized') return void res.writeHead(202).end();
    if (rpc.method === 'initialize') {
      return reply({ protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'seller', version: '1' } });
    }
    if (rpc.method === 'tools/list') {
      return reply({ tools: TOOLS.map(name => ({ name, inputSchema: { type: 'object' } })) });
    }
    if (rpc.method !== 'tools/call') {
      return json(res, { jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } });
    }
    const structuredContent = answer(rpc.params.name, rpc.params.arguments ?? {});
    return reply({
      structuredContent,
      content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
      ...(structuredContent.adcp_error && { isError: true }),
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise(resolve => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}/${protocol}`, protocol, calls };
}

const clientFor = ({ url, protocol }, config = {}) =>
  new SingleAgentClient(
    { id: `seller-${url}`, name: 'seller', agent_uri: url, protocol },
    {
      transport: { allowPrivateIp: true },
      validation: { requests: 'strict', responses: 'strict' },
      validateFeatures: false,
      allowUnauthenticatedWebhooks: true,
      ...config,
    }
  );

after(() => protocols.closeConnections('mcp'));

const FORMAT = { agent_url: 'https://creative.example', id: 'display_300x250' };

/** What a seller of `release` answers, written as its release has it. */
function creatives(release) {
  return {
    status: 'completed',
    ...(release !== '3.0' && { adcp_version: release }),
    query_summary: { total_matching: 1, returned: 1, sort_applied: { field: 'created_date', direction: 'desc' } },
    pagination: { has_more: false },
    creatives: [
      {
        creative_id: 'c1',
        name: 'Banner',
        status: 'approved',
        format_id: FORMAT,
        created_date: '2027-01-01T01:00:00+01:00',
        updated_date: '2027-01-02T00:00:00Z',
        assets: { image: { asset_type: 'image', url: 'https://cdn.example/a.png', width: 300, height: 250 } },
      },
    ],
  };
}
const verdict = release => ({
  status: 'completed',
  ...(release !== '3.0' && { adcp_version: release }),
  verdict: 'pass',
});

const CREATIVE_QUERY = { account: { account_id: 'a' }, sort: { field: 'created_at', direction: 'desc' } };
const CALIBRATE = {
  standards_id: 'std',
  artifact: { artifact_id: 'a1', property_rid: '01916f3a-9c4e-7000-8000-000000000010', assets: [] },
};

const PLAN = {
  plan_id: 'new',
  brand: { domain: 'a.example' },
  objectives: 'Reach',
  budget: { total: 1000, currency: 'USD', reallocation_threshold: 100 },
  flight: { start: '2027-01-01T00:00:00Z', end: '2027-02-01T00:00:00Z' },
};

function assertCreativesInTypes(result) {
  assert.equal(result.success, true, result.error);
  const [creative] = result.data.creatives;
  assert.equal(creative.created_at, '2027-01-01T00:00:00Z');
  assert.equal(creative.updated_at, '2027-01-02T00:00:00Z');
  assert.equal(Object.hasOwn(creative, 'created_date'), false);
  assert.equal(creative.assets.image[0].url, 'https://cdn.example/a.png');
  assert.equal(result.data.query_summary.sort_applied.field, 'created_at');
  const types = (result.debug_logs ?? []).map(log => log.type);
  assert.ok(types.includes('version_fields_renamed') && types.includes('timestamps_in_utc'), JSON.stringify(types));
}

describe('a client that sets no adcpVersion', () => {
  for (const protocol of ['mcp', 'a2a']) {
    for (const release of RELEASES) {
      test(`calls an AdCP ${release} seller over ${protocol}`, async t => {
        assert.equal(validateResponse('list_creatives', creatives(release), release).valid, true);
        const seller = await startSeller(t, {
          supported: [release],
          protocol,
          answers: { list_creatives: () => creatives(release), calibrate_content: () => verdict(release) },
        });
        const client = clientFor(seller);
        assertCreativesInTypes(await client.executeTask('list_creatives', CREATIVE_QUERY));
        const calibrated = await client.executeTask('calibrate_content', CALIBRATE);
        assert.equal(calibrated.success, true, calibrated.error);
        assert.equal(calibrated.data.verdict, 'passed');

        const [{ args }] = seller.calls;
        assert.equal(args.sort.field, 'created_date');
        assert.equal(validateRequest('list_creatives', args, release).valid, true);
      });
    }
  }

  for (const release of RELEASES) {
    test(`pinned to AdCP 4.0, it reaches an AdCP ${release} seller the same way`, async t => {
      const seller = await startSeller(t, {
        supported: [release],
        answers: { list_creatives: () => creatives(release) },
      });
      const client = clientFor(seller, { adcpVersion: ADCP_VERSION });
      const warn = t.mock.method(console, 'warn', () => {});
      assertCreativesInTypes(await client.executeTask('list_creatives', CREATIVE_QUERY));
      assert.equal(seller.calls[0].args.sort.field, 'created_date');
      const complaints = warn.mock.calls
        .map(call => String(call.arguments[0]))
        .filter(text => /get_adcp_cap/.test(text));
      assert.deepEqual(complaints, [], 'its capabilities are not judged by the AdCP 4.0 schema');
    });
  }

  for (const release of RELEASES) {
    for (const [how, config, options] of [
      ['on the client', { wireAdcpVersion: release }, undefined],
      ['on the call', {}, { wireAdcpVersion: release }],
    ]) {
      test(`wireAdcpVersion '${release}' ${how} converts to and from it`, async t => {
        const seller = await startSeller(t, {
          supported: RELEASES,
          answers: { list_creatives: () => creatives(release), calibrate_content: () => verdict(release) },
        });
        const client = clientFor(seller, config);
        const result = await client.executeTask('list_creatives', CREATIVE_QUERY, undefined, options);
        assertCreativesInTypes(result);
        const [{ args }] = seller.calls;
        assert.equal(args.sort.field, 'created_date');
        if (release !== '3.0') assert.equal(args.adcp_version, release);
        const calibrated = await client.executeTask('calibrate_content', CALIBRATE, undefined, options);
        assert.equal(calibrated.success, true, calibrated.error);
        assert.equal(calibrated.data.verdict, 'passed');
      });
    }
  }

  test('judges an answer by the release it is pinned to', async t => {
    // `passed` is a 3.3 value.
    const seller = await startSeller(t, {
      supported: RELEASES,
      answers: { calibrate_content: () => ({ status: 'completed', adcp_version: '3.2', verdict: 'passed' }) },
    });
    const result = await clientFor(seller, { wireAdcpVersion: '3.2' }).executeTask('calibrate_content', CALIBRATE);
    assert.equal(result.success, false);
    assert.match(result.error, /verdict/);
  });

  test('a pinned call sends fields its release does not define, and says so', async t => {
    const seller = await startSeller(t, {
      supported: RELEASES,
      answers: { update_media_buy: () => ({ status: 'submitted', task_id: 't1' }) },
    });
    const written = {
      account: { account_id: 'a' },
      media_buy_id: 'mb1',
      revision: 1,
      idempotency_key: 'k-0123456789abcdef',
      daily_budget_cap: 50,
      bidding: { max_bid: 5 },
      name: 'Autumn',
    };
    for (const [config, options] of [
      [{ wireAdcpVersion: '3.1' }, undefined],
      [{}, { wireAdcpVersion: '3.1' }],
    ]) {
      const result = await clientFor(seller, config).executeTask('update_media_buy', written, undefined, options);
      const { args } = seller.calls.at(-1);
      assert.equal(args.daily_budget_cap, 50);
      assert.deepEqual(args.bidding, { max_bid: 5 });
      const report = (result.debug_logs ?? []).filter(log => log.type === 'version_undeclared_fields_sent');
      const named = report.flatMap(log => log.undeclaredFields);
      for (const field of ['daily_budget_cap', 'bidding', 'name'])
        assert.ok(named.includes(field), `${field}: ${named}`);
      const [message] = report.map(log => log.message).filter(text => /budget or bid/.test(text));
      assert.match(message ?? '', /budget or bid.*daily_budget_cap/);
      assert.match(message, /budget or bid.*bidding/);
      assert.doesNotMatch(message.slice(message.search(/budget or bid/)), /name/);
    }
    const inRange = await clientFor(seller, { wireAdcpVersion: '3.3' }).executeTask('update_media_buy', written);
    assert.ok(!(inRange.debug_logs ?? []).some(log => log.type === 'version_undeclared_fields_sent'));
  });

  test('converts for a seller that lists only a 3.3 prerelease', async t => {
    const seller = await startSeller(t, {
      supported: ['3.3-beta.1'],
      answers: { list_creatives: () => ({ ...creatives('3.3'), adcp_version: '3.3-beta.1' }) },
    });
    assertCreativesInTypes(await clientFor(seller).executeTask('list_creatives', CREATIVE_QUERY));
    assert.equal(seller.calls[0].args.sort.field, 'created_date');
  });

  test('sends a governed payload as written and converts the answer', async t => {
    const seller = await startSeller(t, { supported: ['3.3'], answers: { list_creatives: () => creatives('3.3') } });
    const written = { account: { account_id: 'a' }, sort: { field: 'created_date', direction: 'desc' } };
    const result = await clientFor(seller).executeTask('list_creatives', written, undefined, {
      preserveGovernedPayload: true,
    });
    assertCreativesInTypes(result);
    const { adcp_version, adcp_major_version, ...sent } = seller.calls[0].args;
    assert.deepEqual(sent, written);
  });

  test('sends a timestamp with an offset to a 3.x seller as it was written', async t => {
    const seller = await startSeller(t, { supported: ['3.3'], answers: { list_creatives: () => creatives('3.3') } });
    const written = { account: { account_id: 'a' }, filters: { created_after: '2027-01-01T00:00:00+02:00' } };
    const result = await clientFor(seller).executeTask('list_creatives', written);
    assert.equal(result.success, true, result.error);
    assert.equal(seller.calls[0].args.filters.created_after, '2027-01-01T00:00:00+02:00');
    for (const adcpVersion of ['3.3', undefined]) {
      const bad = clientFor(seller, adcpVersion && { adcpVersion }).executeTask('list_creatives', {
        ...written,
        filters: { created_after: 'yesterday' },
      });
      await assert.rejects(bad, /created_after|date-time/);
    }
  });

  test('does not send webhook_url: null to a 3.x seller, and says what to do', async t => {
    for (const tool of ['update_property_list', 'update_collection_list']) {
      for (const [release, config] of [
        ['3.0', {}],
        ['3.3', {}],
        ['3.3', { wireAdcpVersion: '3.3' }],
      ]) {
        const seller = await startSeller(t, {
          supported: [release],
          answers: { [tool]: () => ({ status: 'completed', list: {} }) },
        });
        const update = webhook_url =>
          clientFor(seller, { validation: { requests: 'warn', responses: 'off' }, ...config }).executeTask(tool, {
            list_id: 'l',
            idempotency_key: 'update-list-0001',
            webhook_url,
          });
        await assert.rejects(update(null), error => {
          assert.equal(error.name, 'ProtocolFeatureUnsupportedError');
          assert.match(
            error.message,
            new RegExp(`^${tool} webhook_url: null requires AdCP 4\\.0; .*No request was sent`)
          );
          assert.match(error.message, /send webhook_url: ''/);
          return true;
        });
        assert.deepEqual(seller.calls, [], 'nothing reaches the seller');
        await update('');
        assert.equal(seller.calls[0].args.webhook_url, '', 'the advice works');
      }
    }
  });

  test('reads a failed result in the names of the types', async t => {
    const adcp_error = {
      code: 'AUTHORIZATION_REQUIRED',
      message: 'Connect the page',
      recovery: 'correctable',
      details: { missing_connections: [{ connection_type: 'publisher_identity', provider: 'meta' }] },
    };
    for (const protocol of ['mcp', 'a2a']) {
      const seller = await startSeller(t, {
        supported: ['3.3'],
        protocol,
        answers: {
          list_creatives: () => ({ status: 'failed', adcp_version: '3.3', adcp_error, errors: [adcp_error] }),
        },
      });
      const result = await clientFor(seller).executeTask('list_creatives', { account: { account_id: 'a' } });
      assert.equal(result.success, false);
      assert.equal(result.adcpError.details.missing_connections[0].connection_type, 'advertiser_identity', protocol);
      assert.ok(!JSON.stringify([result.data, result.errorInstance?.details]).includes('publisher_identity'));
      assert.ok(result.debug_logs.some(log => log.type === 'version_fields_renamed'));

      const pinned = await clientFor(seller, { adcpVersion: '3.3' }).executeTask('list_creatives', {
        account: { account_id: 'a' },
      });
      assert.equal(pinned.adcpError.details.missing_connections[0].connection_type, 'publisher_identity');
    }
  });

  test('reads an error sent only in errors[] in the names of the types', async t => {
    const connection = {
      code: 'AUTHORIZATION_REQUIRED',
      message: 'Connect the page',
      recovery: 'correctable',
      field: 'account',
      suggestion: 'Reconnect it',
      details: { missing_connections: [{ connection_type: 'publisher_identity', provider: 'meta' }] },
    };
    const limited = scope => ({
      code: 'RATE_LIMITED',
      message: 'Slow down',
      recovery: 'transient',
      details: { scope },
    });
    for (const [release, error, details] of [
      ['3.3', connection, { missing_connections: [{ connection_type: 'advertiser_identity', provider: 'meta' }] }],
      ['3.2', limited('global'), { scope: 'all' }],
      ['3.0', limited('global'), { scope: 'all' }],
    ]) {
      const seller = await startSeller(t, {
        supported: [release],
        answers: {
          list_creatives: () => ({
            status: 'failed',
            ...(release !== '3.0' && { adcp_version: release }),
            errors: [error],
          }),
        },
      });
      const query = { account: { account_id: 'a' } };
      const { success, adcpError } = await clientFor(seller, {
        validation: { requests: 'strict', responses: 'off' },
      }).executeTask('list_creatives', query);
      assert.equal(success, false);
      assert.deepEqual(adcpError.details, details, `${release} ${error.code}`);
      assert.equal(adcpError.field, error.field);
      assert.equal(adcpError.suggestion, error.suggestion);
    }
  });
});

const deliver = async (config, taskType, result) => {
  let seen;
  const client = clientFor(
    { url: 'https://seller.example/mcp', protocol: 'mcp' },
    { ...config, handlers: { onTaskStatusChange: (data, metadata) => void (seen = { data, metadata }) } }
  );
  await client.handleWebhook(
    {
      idempotency_key: 'webhook-event-0001-abcdef',
      operation_id: 'another-process',
      task_id: 'seller-task',
      task_type: taskType,
      status: 'completed',
      timestamp: '2027-01-01T00:00:00Z',
      result,
    },
    taskType,
    'another-process'
  );
  return seen;
};

describe('a webhook that names no release, for an operation this process did not start', () => {
  test('is read in the shapes of the types', async () => {
    const sent = { media_buy_id: 'mb1', implementation_date: '2027-01-01T00:00:00Z' };
    const { data, metadata } = await deliver({}, 'update_media_buy', sent);
    assert.equal(data.effective_at, sent.implementation_date);
    assert.equal(Object.hasOwn(data, 'implementation_date'), false);
    assert.equal(metadata.versionTranslations[0].type, 'version_fields_renamed');

    const pinned = await deliver({ adcpVersion: '3.3' }, 'update_media_buy', sent);
    assert.equal(pinned.data.implementation_date, sent.implementation_date);
    assert.equal(pinned.metadata.versionTranslations, undefined);
  });
});

test('a task paused before results were read in the 4.0 shapes is read in them when it resumes', async t => {
  const answers = [
    { pause: 'Approve the change?' },
    {
      status: 'completed',
      adcp_version: '3.3',
      media_buy_id: 'mb1',
      media_buy_status: 'active',
      revision: 2,
      affected_packages: [],
      implementation_date: '2027-01-01T00:00:00Z',
    },
  ];
  const seller = await startSeller(t, {
    supported: ['3.3'],
    protocol: 'a2a',
    answers: { update_media_buy: () => answers.shift() },
  });
  const deferredStorage = new MemoryStorage({ autoCleanup: false });
  t.after(() => deferredStorage.destroy());
  // Every client was on the 3.3 shapes, so nothing about a release was saved with the task.
  const before = clientFor(seller, { adcpVersion: '3.3', deferredStorage });
  const paused = await before.executeTask('update_media_buy', {
    account: { account_id: 'a' },
    media_buy_id: 'mb1',
    revision: 1,
    paused: true,
    idempotency_key: 'k-0123456789abcdef',
  });
  assert.equal(paused.status, 'input-required', paused.error);
  assert.equal(
    JSON.stringify(await deferredStorage.get(paused.deferred.token)).includes('negotiatedAdcpVersion'),
    false
  );

  const resumed = await clientFor(seller, { deferredStorage }).resumeDeferredTask(paused.deferred.token, {
    approved: true,
  });
  assert.equal(resumed.success, true, resumed.error);
  assert.equal(resumed.data.effective_at, '2027-01-01T00:00:00Z');
  assert.equal(Object.hasOwn(resumed.data, 'implementation_date'), false);
});

describe('a webhook that names no release, on a client pinned to AdCP 4.0', () => {
  test('from a 3.3 seller is read in the 4.0 shapes, and one already in them is left alone', async () => {
    const at = '2027-01-01T00:00:00Z';
    const pin = { adcpVersion: ADCP_VERSION };
    const older = await deliver(pin, 'update_media_buy', { media_buy_id: 'mb1', implementation_date: at });
    assert.equal(older.data.effective_at, at);
    assert.equal(Object.hasOwn(older.data, 'implementation_date'), false);
    assert.equal(older.metadata.versionTranslations?.[0].type, 'version_fields_renamed');

    const sent = { media_buy_id: 'mb1', effective_at: at };
    const newer = await deliver(pin, 'update_media_buy', sent);
    assert.deepEqual(newer.data, sent);
    assert.equal(newer.metadata.versionTranslations, undefined);
  });
});

describe('a server that serves AdCP 4.0 too', () => {
  test('answers each caller in its release, from a handler that writes the 3.x values', async () => {
    const adapter = new (class extends LegacyContentStandardsAdapter {
      isSupported() {
        return true;
      }
    })();
    const server = createAdcpServer({
      name: 'opted-in',
      version: '1.0.0',
      idempotency: 'disabled',
      adcpVersion: ADCP_VERSION,
      validation: { requests: 'strict', responses: 'strict' },
      resolveAccount: async ref => ({ id: ref.account_id ?? 'a' }),
      governance: { validateContentDelivery: params => adapter.validateContentDelivery(params) },
    });
    for (const [release, verdict] of [
      ['3.1', 'pass'],
      ['3.2', 'pass'],
      ['3.3', 'pass'],
      ['4.0-beta.1', 'passed'],
    ]) {
      const { artifact, standards_id } = CALIBRATE;
      const { structuredContent } = await server.dispatchTestRequest({
        method: 'tools/call',
        params: {
          name: 'validate_content_delivery',
          arguments: { adcp_version: release, standards_id, records: [{ record_id: 'r1', artifact }] },
        },
      });
      assert.equal(structuredContent.results?.[0].verdict, verdict, `${release}: ${JSON.stringify(structuredContent)}`);
    }
  });
});

describe('a server that names no release', () => {
  const seen = [];
  const events = [];
  const server = createAdcpServer({
    name: 'unpinned',
    version: '1.0.0',
    idempotency: 'disabled',
    validation: { requests: 'strict', responses: 'strict' },
    capabilities: { supported_versions: RELEASES },
    resolveAccount: async ref => ({ id: ref.account_id ?? 'a' }),
    onVersionTranslation: event => events.push(event),
    mediaBuy: {
      getProducts: async () => ({ products: [], cache_scope: 'public' }),
      getMediaBuys: async params => {
        seen.push(params);
        if (params.media_buy_ids?.[0] === 'throws') {
          throw new AdcpError('AUTHORIZATION_REQUIRED', {
            message: 'Connect the page',
            recovery: 'correctable',
            details: { missing_connections: [{ connection_type: 'advertiser_identity', provider: 'meta' }] },
          });
        }
        return { media_buys: [] };
      },
    },
    creative: {
      listCreatives: async params => {
        seen.push(params);
        const { created_date, updated_date, ...creative } = creatives('3.3').creatives[0];
        return {
          query_summary: { total_matching: 1, returned: 1 },
          pagination: { has_more: false },
          creatives: [
            {
              ...creative,
              created_at: '2027-01-01T00:00:00Z',
              updated_at: updated_date,
              assets: { image: [creative.assets.image] },
            },
          ],
        };
      },
    },
    governance: {
      calibrateContent: async () => ({ verdict: 'passed' }),
      syncPlans: async () => ({
        plans: [
          { plan_id: 'kept', status: 'active', version: 3 },
          { plan_id: 'new', status: 'error', errors: [{ code: 'INVALID_REQUEST', message: 'No budget' }] },
        ],
      }),
    },
  });
  const call = async (release, name, args) => {
    seen.length = 0;
    events.length = 0;
    // A 3.0 buyer states only its major.
    const params = {
      name,
      arguments: { ...args, adcp_major_version: 3, ...(release !== '3.0' && { adcp_version: release }) },
    };
    return (await server.dispatchTestRequest({ method: 'tools/call', params })).structuredContent;
  };

  test('reports a governed request it leaves in the 3.3 form', async () => {
    const written = { account: { account_id: 'a' }, status_filter: 'active' };
    await call('3.3', 'get_media_buys', { ...written, governance_context: 'eyJhbGciOiJFZERTQSJ9.e30.c2ln' });
    assert.equal(seen[0].status_filter, 'active');
    const [event] = events.filter(({ direction }) => direction === 'request');
    assert.equal(event?.drifts[0].type, 'governed_request_as_sent');
    assert.match(event.drifts[0].message, /status_filter/);

    await call('3.3', 'get_media_buys', { ...written, status_filter: ['active'], governance_context: 'a.b.c' });
    assert.deepEqual(
      events.filter(({ direction }) => direction === 'request'),
      [],
      'nothing to report when conversion would change nothing'
    );
  });

  for (const release of RELEASES) {
    test(`refuses an AdCP ${release} buyer's malformed request as INVALID_REQUEST, by its release's schema`, async () => {
      const failed = await call(release, 'get_media_buys', { account: { account_id: 'a' }, status_filter: 7 });
      assert.equal(failed.adcp_error?.code, 'INVALID_REQUEST', JSON.stringify(failed));
      assert.ok(failed.adcp_error.issues.every(issue => issue.pointer.startsWith('/status_filter')));
      assert.deepEqual(seen, [], 'the handler does not run');
    });

    test(`serves an AdCP ${release} buyer from handlers written to the types`, async () => {
      const buys = await call(release, 'get_media_buys', { account: { account_id: 'a' }, status_filter: 'active' });
      assert.deepEqual(buys.media_buys, [], JSON.stringify(buys));
      assert.deepEqual(seen[0].status_filter, ['active']);

      const list = await call(release, 'list_creatives', {
        account: { account_id: 'a' },
        sort: { field: 'created_date', direction: 'asc' },
        filters: { created_after: '2027-01-01T00:00:00+02:00' },
      });
      assert.equal(seen[0]?.sort.field, 'created_at', JSON.stringify(list));
      assert.equal(seen[0].filters.created_after, '2026-12-31T22:00:00Z');
      assert.equal(list.creatives?.[0].created_date, '2027-01-01T00:00:00Z', JSON.stringify(list));
      assert.equal(Object.hasOwn(list.creatives[0], 'created_at'), false);
      assert.ok(
        events.some(event => event.direction === 'request') && events.some(event => event.direction === 'response')
      );

      const calibrated = await call(release, 'calibrate_content', CALIBRATE);
      assert.equal(calibrated.verdict, release === '3.3' ? 'passed' : 'pass', JSON.stringify(calibrated));
      assert.equal(validateResponse('calibrate_content', calibrated, release).valid, true);
    });

    test(`tells an AdCP ${release} buyer of a plan that never existed`, async () => {
      const reason = { code: 'INVALID_REQUEST', message: 'No budget' };
      const answer = await call(release, 'sync_plans', { idempotency_key: 'sync-plans-0001-abcdef', plans: [PLAN] });
      assert.deepEqual(
        answer.plans,
        [
          { plan_id: 'kept', status: 'active', version: 3 },
          { plan_id: 'new', status: 'error', version: 0, ...(release === '3.3' && { errors: [reason] }) },
        ],
        JSON.stringify(answer)
      );
      assert.deepEqual(answer.errors, release === '3.3' ? undefined : [{ ...reason, field: 'plans[1]' }]);
      assert.equal(validateResponse('sync_plans', answer, release).valid, true);
      const added = events.flatMap(event => event.drifts).find(drift => drift.type === 'version_required_fields_added');
      assert.deepEqual(added?.addedFields, ['plans[1].version'], 'the seller is told');
    });

    test(`answers an AdCP ${release} buyer's failed call in its names`, async () => {
      const failed = await call(release, 'get_media_buys', { account: { account_id: 'a' }, media_buy_ids: ['throws'] });
      assert.equal(
        failed.adcp_error.details.missing_connections[0].connection_type,
        'publisher_identity',
        JSON.stringify(failed)
      );
      assert.ok(!JSON.stringify(failed).includes('advertiser_identity'));
      assert.ok(events.some(event => JSON.stringify(event.drifts).includes('publisher_identity')));
    });
  }
});
