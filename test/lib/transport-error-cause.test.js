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
const { keepTransportFailureAsCause } = require('../../dist/lib/protocols/mcp.js');
const { AgentClient, describeTransportErrorCause } = require('../../dist/lib/index.js');

const SELLER_URI = 'https://seller.example/mcp';
const CREDENTIAL = 'transport-cause-credential-do-not-leak';
const CREDENTIAL_URL = `https://buyer:${CREDENTIAL}@seller.example/mcp?token=${CREDENTIAL}`;
// Match the bounds inside describeTransportErrorCause.
const MAX_CAUSE_DEPTH = 8;
const MAX_AGGREGATE_ERRORS = 16;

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
  ['ETIMEDOUT', 'connect_timeout'],
  ['ERR_SOCKET_CONNECTION_TIMEOUT', 'connect_timeout'],
  ['ECONNREFUSED', 'connection_refused'],
  ['ECONNRESET', 'connection_reset'],
  ['UND_ERR_SOCKET', 'connection_reset'],
  ['UND_ERR_HEADERS_TIMEOUT', 'timeout'],
  ['UND_ERR_BODY_TIMEOUT', 'timeout'],
  ['EHOSTUNREACH', 'network'],
];

function systemError(code) {
  return Object.assign(new Error(`${code} while connecting`), { code });
}

/**
 * A dual-stack connect: one error per address tried. Node copies errors[0]'s
 * code onto the aggregate; pass `code: undefined` for a runtime that does not.
 */
function dualStackFailure(codes, { code = codes[0] } = {}) {
  const aggregate = new AggregateError(codes.map(systemError));
  if (code !== undefined) aggregate.code = code;
  return new TypeError('fetch failed', { cause: aggregate });
}

/** A real Node connect over both loopback families with autoSelectFamily. */
function connectDualStack(port) {
  const lookup = (_host, _options, callback) =>
    callback(null, [
      { address: '::1', family: 6 },
      { address: '127.0.0.1', family: 4 },
    ]);
  return new Promise(resolve => {
    const socket = net.connect({ host: 'dual-stack.test', port, lookup, autoSelectFamily: true });
    socket.on('connect', () => {
      socket.destroy();
      resolve(undefined);
    });
    socket.on('error', resolve);
  });
}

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
    // undici's ClientClosedError: the local client was closed, not a peer reset.
    const closedClient = fetchFailed('UND_ERR_CLOSED');
    for (const error of [
      new Error('fetch failed'),
      httpError,
      argError,
      closedClient,
      'fetch failed',
      null,
      undefined,
    ]) {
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

describe('describeTransportErrorCause over AggregateError (dual-stack connect)', () => {
  test('reads the per-address codes when the aggregate has none', () => {
    const error = dualStackFailure(['ECONNREFUSED', 'ECONNREFUSED'], { code: undefined });
    assert.deepEqual(describeTransportErrorCause(error), {
      classification: 'connection_refused',
      code: 'ECONNREFUSED',
      name: 'Error',
    });
  });

  test('prefers the more specific class when the addresses disagree', () => {
    // IPv6 tried first and unroutable; IPv4 refused or timed out.
    assert.equal(
      describeTransportErrorCause(dualStackFailure(['ENETUNREACH', 'ECONNREFUSED'])).classification,
      'connection_refused'
    );
    assert.equal(
      describeTransportErrorCause(dualStackFailure(['EHOSTUNREACH', 'ETIMEDOUT'])).classification,
      'connect_timeout'
    );
    assert.equal(describeTransportErrorCause(dualStackFailure(['ENETUNREACH', 'EHOSTUNREACH'])).code, 'ENETUNREACH');
  });

  test('walks a nested aggregate', () => {
    const inner = new AggregateError([systemError('ETIMEDOUT')]);
    const error = new TypeError('fetch failed', { cause: new AggregateError([new Error('no code'), inner]) });
    assert.equal(describeTransportErrorCause(error).classification, 'connect_timeout');
  });

  test("falls back to the aggregate's own code", () => {
    const aggregate = Object.assign(new AggregateError([new Error('no code')]), { code: 'ECONNREFUSED' });
    const error = new TypeError('fetch failed', { cause: aggregate });
    assert.equal(describeTransportErrorCause(error).code, 'ECONNREFUSED');
  });

  test('reads at most a bounded number of aggregated errors', () => {
    const errors = Array.from({ length: MAX_AGGREGATE_ERRORS }, () => new Error('no code'));
    const aggregate = new AggregateError([...errors, systemError('ECONNREFUSED')]);
    assert.equal(describeTransportErrorCause(new TypeError('fetch failed', { cause: aggregate })), undefined);
  });

  test('classifies a real dual-stack connect to a closed port', async t => {
    const port = await closedPort();
    const aggregate = await connectDualStack(port);
    if (!(aggregate instanceof AggregateError)) {
      // A host without IPv6 loopback may fail with a single error instead.
      t.skip(`dual-stack connect did not fail with an AggregateError (${aggregate?.code ?? 'connected'})`);
      return;
    }
    // Node 22 copies errors[0].code onto the aggregate; also check without it.
    delete aggregate.code;
    const described = describeTransportErrorCause(new TypeError('fetch failed', { cause: aggregate }));
    assert.equal(described?.classification, 'connection_refused');
  });
});

describe('MCP SSE fallback cause', () => {
  const sseError = (fields = {}) => Object.assign(new Error('SSE error: TypeError: fetch failed'), fields);

  test('attaches a StreamableHTTP transport failure as a non-enumerable cause', () => {
    const streamable = fetchFailed('ECONNREFUSED');
    const error = sseError();
    keepTransportFailureAsCause(error, streamable);
    assert.equal(error.cause, streamable);
    assert.equal(Object.getOwnPropertyDescriptor(error, 'cause').enumerable, false);
  });

  test('keeps an existing cause', () => {
    const own = new Error('own cause');
    const error = sseError({ cause: own });
    keepTransportFailureAsCause(error, fetchFailed('ECONNREFUSED'));
    assert.equal(error.cause, own);
  });

  test('leaves an SSE error that got an HTTP answer alone', () => {
    for (const fields of [{ code: 405 }, { status: 401 }]) {
      const error = sseError(fields);
      keepTransportFailureAsCause(error, fetchFailed('ECONNRESET'));
      assert.equal(error.cause, undefined);
    }
  });

  test('does not attach a StreamableHTTP failure that is not a transport failure', () => {
    const error = sseError();
    keepTransportFailureAsCause(error, Object.assign(new Error('Error POSTing to endpoint (HTTP 404)'), { code: 404 }));
    assert.equal(error.cause, undefined);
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

  test('AgentClient pre-flight failed result carries transportCause', async () => {
    // listCreativeFormats discovers the MCP endpoint inside the task's
    // try/catch, so the discovery failure comes back as a failed result.
    const client = new AgentClient({
      id: 'preflight',
      name: 'preflight',
      agent_uri: `http://127.0.0.1:${port}/mcp`,
      protocol: 'mcp',
    });
    const result = await client.listCreativeFormats({});
    assert.equal(result.success, false);
    assert.match(result.error, /Failed to discover MCP endpoint/);
    assert.equal(result.transportCause?.code, refused.code);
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
