/**
 * A transport failure keeps its cause (adcp-client#3905).
 *
 * Node's `fetch` reports every transport failure as `TypeError: fetch failed`
 * with the real reason under `error.cause`. Failed task results used to carry
 * only the message, so a caller could not tell DNS from TLS from a refused
 * connection. `describeTransportErrorCause` reads the code from the cause
 * chain; failed results expose it as `transportCause`.
 */

const { describe, test, before } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');

const { TaskExecutor } = require('../../dist/lib/core/TaskExecutor.js');
const { AgentCollection } = require('../../dist/lib/core/ADCPMultiAgentClient.js');
const { ProtocolClient } = require('../../dist/lib/protocols/index.js');
const { AgentClient, describeTransportErrorCause } = require('../../dist/lib/index.js');

const SELLER_URI = 'https://seller.example/mcp';
const CREDENTIAL = 'transport-cause-credential-do-not-leak';
const CREDENTIAL_URL = `https://buyer:${CREDENTIAL}@seller.example/mcp?token=${CREDENTIAL}`;
// Matches the bound inside describeTransportErrorCause.
const MAX_CAUSE_DEPTH = 8;

/** undici's shape: `TypeError('fetch failed')` whose `cause` holds the system error. */
function fetchFailed(code, { name = 'Error', message = `${code} while connecting` } = {}) {
  const cause = new Error(message);
  cause.code = code;
  if (name !== 'Error') cause.name = name;
  return new TypeError('fetch failed', { cause });
}

const CLASSIFIED_CODES = [
  ['ENOTFOUND', 'dns'],
  ['EAI_AGAIN', 'dns'],
  ['CERT_HAS_EXPIRED', 'tls'],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'tls'],
  ['DEPTH_ZERO_SELF_SIGNED_CERT', 'tls'],
  ['ERR_TLS_CERT_ALTNAME_INVALID', 'tls'],
  ['UND_ERR_CONNECT_TIMEOUT', 'connect_timeout'],
  ['ECONNREFUSED', 'connection_refused'],
  ['ECONNRESET', 'connection_reset'],
  ['UND_ERR_SOCKET', 'connection_reset'],
  ['ETIMEDOUT', 'timeout'],
  ['UND_ERR_HEADERS_TIMEOUT', 'timeout'],
  ['EHOSTUNREACH', 'network'],
];

const agent = () => ({ id: 'seller', name: 'Seller', agent_uri: SELLER_URI, protocol: 'mcp' });

/** A loopback port with nothing listening: connecting to it is refused. */
async function closedPort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function withThrowingCallTool(error, fn) {
  const original = ProtocolClient.callTool;
  ProtocolClient.callTool = async () => {
    throw error;
  };
  try {
    return await fn();
  } finally {
    ProtocolClient.callTool = original;
  }
}

describe('describeTransportErrorCause', () => {
  for (const [code, classification] of CLASSIFIED_CODES) {
    test(`classifies ${code} under fetch failed as ${classification}`, () => {
      assert.deepEqual(describeTransportErrorCause(fetchFailed(code)), { classification, code, name: 'Error' });
    });
  }

  test("keeps undici's error name", () => {
    const error = fetchFailed('UND_ERR_CONNECT_TIMEOUT', { name: 'ConnectTimeoutError' });
    assert.deepEqual(describeTransportErrorCause(error), {
      classification: 'connect_timeout',
      code: 'UND_ERR_CONNECT_TIMEOUT',
      name: 'ConnectTimeoutError',
    });
  });

  test('finds the code under SDK wrappers and prefers the innermost one', () => {
    const socket = fetchFailed('ECONNRESET').cause;
    const closed = Object.assign(new Error('other side closed', { cause: socket }), { code: 'UND_ERR_SOCKET' });
    const wrapped = new Error('MCP connect failed', { cause: new TypeError('fetch failed', { cause: closed }) });
    assert.equal(describeTransportErrorCause(wrapped).code, 'ECONNRESET');
  });

  test('carries identifiers only, never the cause message', () => {
    const error = fetchFailed('ENOTFOUND', { message: `getaddrinfo ENOTFOUND ${CREDENTIAL_URL}` });
    const described = describeTransportErrorCause(error);
    assert.deepEqual(Object.keys(described).sort(), ['classification', 'code', 'name']);
    assert.ok(!JSON.stringify(described).includes(CREDENTIAL));
  });

  test('drops a name that is not a plain identifier', () => {
    const error = fetchFailed('ECONNREFUSED', { name: `Error at ${CREDENTIAL_URL}` });
    assert.deepEqual(describeTransportErrorCause(error), {
      classification: 'connection_refused',
      code: 'ECONNREFUSED',
    });
  });

  test('returns undefined for failures that are not transport failures', () => {
    const httpError = Object.assign(new Error('Error POSTing to endpoint (HTTP 404)'), { code: 404 });
    const argError = Object.assign(new TypeError('bad argument'), { code: 'ERR_INVALID_ARG_TYPE' });
    for (const error of [new Error('fetch failed'), httpError, argError, 'fetch failed', null, undefined]) {
      assert.equal(describeTransportErrorCause(error), undefined);
    }
  });

  test('stops on a cause cycle and past the depth bound', () => {
    const cyclic = new Error('outer');
    cyclic.cause = cyclic;
    assert.equal(describeTransportErrorCause(cyclic), undefined);

    let deep = fetchFailed('ENOTFOUND').cause;
    for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) deep = new Error('wrapper', { cause: deep });
    assert.equal(describeTransportErrorCause(deep), undefined);
  });
});

describe('TaskExecutor failed result', () => {
  test('exposes transportCause and puts transport_cause on the failed status activity', async () => {
    const activities = [];
    const executor = new TaskExecutor({ onActivity: activity => activities.push(activity) });
    const result = await withThrowingCallTool(fetchFailed('CERT_HAS_EXPIRED'), () =>
      executor.executeTask(agent(), 'get_products', { brief: 'test' })
    );

    assert.equal(result.success, false);
    assert.equal(result.error, 'fetch failed');
    assert.deepEqual(result.transportCause, { classification: 'tls', code: 'CERT_HAS_EXPIRED', name: 'Error' });
    const failed = activities.find(activity => activity.type === 'status_change' && activity.status === 'failed');
    assert.deepEqual(failed.payload, { error: 'fetch failed', transport_cause: result.transportCause });
  });

  test('leaves transportCause absent for a failure that is not a transport failure', async () => {
    const activities = [];
    const executor = new TaskExecutor({ onActivity: activity => activities.push(activity) });
    const result = await withThrowingCallTool(new Error('unexpected response'), () =>
      executor.executeTask(agent(), 'get_products', { brief: 'test' })
    );

    assert.equal(result.success, false);
    assert.equal('transportCause' in result, false);
    const failed = activities.find(activity => activity.type === 'status_change' && activity.status === 'failed');
    assert.deepEqual(failed.payload, { error: 'unexpected response' });
  });
});

describe('refused connection end to end', () => {
  let port;
  before(async () => {
    port = await closedPort();
  });

  const refused = { classification: 'connection_refused', code: 'ECONNREFUSED' };

  for (const protocol of ['mcp', 'a2a']) {
    test(`TaskExecutor over ${protocol} reports connection_refused`, async () => {
      const result = await new TaskExecutor().executeTask(
        { id: protocol, name: protocol, agent_uri: `http://127.0.0.1:${port}/${protocol}`, protocol },
        'get_products',
        { brief: 'test' }
      );
      assert.equal(result.success, false);
      assert.equal(result.transportCause?.classification, refused.classification);
      assert.equal(result.transportCause?.code, refused.code);
    });
  }

  test('MCP endpoint discovery keeps the transport failure as its cause', async () => {
    const client = new AgentClient({
      id: 'discovery',
      name: 'discovery',
      agent_uri: `http://127.0.0.1:${port}/mcp`,
      protocol: 'mcp',
    });
    const error = await client.getProducts({ brief: 'test', buying_mode: 'brief' }).then(
      () => assert.fail('expected discovery to fail'),
      thrown => thrown
    );
    assert.match(error.message, /Failed to discover MCP endpoint/);
    assert.equal(describeTransportErrorCause(error)?.classification, refused.classification);
  });

  test('AgentCollection failed results carry transportCause', async () => {
    const collection = new AgentCollection([
      { id: 'collected', name: 'collected', agent_uri: `http://127.0.0.1:${port}/mcp`, protocol: 'mcp' },
    ]);
    const [result] = await collection.getProducts({ brief: 'test', buying_mode: 'brief' });
    assert.equal(result.success, false);
    assert.equal(result.transportCause?.code, refused.code);
  });
});
