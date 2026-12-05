/**
 * A seller's transient HTTP failure during MCP version negotiation is a
 * transport failure, not a negotiation result (adcp-client#3858).
 *
 * `@modelcontextprotocol/client`'s negotiated connect reports a 5xx answer to
 * its `server/discover` probe as `SdkHttpError` "Version negotiation failed"
 * (`ERA_NEGOTIATION_FAILED`). The SDK rethrows that error unchanged (existing
 * matching on its code and status keeps working) and marks it `transient` and
 * `retryable`. Where an `ADCPError` is expected (a task result's
 * `errorInstance`, endpoint discovery) it reports `MCPNegotiationTransportError`.
 * Every mark is a plain property, so callers match without `instanceof`, which
 * is unreliable across duplicate copies of the MCP client.
 */

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const sdk = require('../../dist/lib/index.js');
const errorsEntry = require('../../dist/lib/entrypoints/errors.js');
const { closeMCPConnections } = require('../../dist/lib/protocols/mcp.js');
const { ADCPMultiAgentClient } = require('../../dist/lib/core/ADCPMultiAgentClient.js');

const {
  MCPNegotiationTransportError,
  MCP_NEGOTIATION_TRANSPORT_ERROR_CODE,
  isMCPNegotiationTransportError,
  isTransientMCPNegotiationFailure,
  callMCPTool,
} = sdk;

/** A seller that answers every MCP request with `status`. */
async function startFailingSeller(status, headers = {}) {
  let requests = 0;
  const server = http.createServer(async (req, res) => {
    for await (const _chunk of req);
    requests++;
    res.writeHead(status, { 'content-type': 'text/plain', ...headers });
    res.end(`upstream said ${status}`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    requests: () => requests,
    stop: () => new Promise(resolve => server.close(resolve)),
  };
}

after(() => closeMCPConnections());

describe('MCPNegotiationTransportError', () => {
  test('is exported from the root and from @adcp/sdk/errors', () => {
    assert.equal(typeof MCPNegotiationTransportError, 'function');
    assert.equal(MCP_NEGOTIATION_TRANSPORT_ERROR_CODE, 'MCP_NEGOTIATION_TRANSPORT_FAILED');
    assert.equal(errorsEntry.MCPNegotiationTransportError, MCPNegotiationTransportError);
    assert.equal(errorsEntry.isMCPNegotiationTransportError, isMCPNegotiationTransportError);
    assert.equal(errorsEntry.isTransientMCPNegotiationFailure, isTransientMCPNegotiationFailure);
  });

  test('from() builds the typed error from a marked or negotiation-coded MCP error only', () => {
    const marked = Object.assign(new Error('x'), {
      name: 'SdkHttpError',
      code: 'CLIENT_HTTP_NOT_IMPLEMENTED',
      status: 502,
      transient: true,
      retryable: true,
      retryAfter: '4',
    });
    const typed = MCPNegotiationTransportError.from(marked, 'https://seller.example/mcp');
    assert.equal(typed.status, 502);
    assert.equal(typed.mcpErrorCode, 'CLIENT_HTTP_NOT_IMPLEMENTED');
    assert.equal(typed.retryAfterMs, 4000);
    assert.equal(typed.cause, marked);

    const coded = Object.assign(new Error('x'), { name: 'SdkHttpError', code: 'ERA_NEGOTIATION_FAILED', status: 504 });
    assert.equal(MCPNegotiationTransportError.from(coded, 'https://seller.example/mcp').status, 504);
    assert.equal(MCPNegotiationTransportError.from(typed, 'https://other.example/'), typed);

    // A 5xx on a tool call after connect is not a negotiation failure.
    const callError = Object.assign(new Error('x'), { name: 'SdkHttpError', code: 'CLIENT_HTTP_FAILED', status: 503 });
    assert.equal(MCPNegotiationTransportError.from(callError, 'https://seller.example/mcp'), undefined);
    // Auth refusals and status-less negotiation failures are not transient.
    const denied = Object.assign(new Error('x'), { name: 'SdkHttpError', code: 'ERA_NEGOTIATION_FAILED', status: 401 });
    assert.equal(isTransientMCPNegotiationFailure(denied), false);
    const statusless = Object.assign(new Error('x'), { name: 'SdkError', code: 'ERA_NEGOTIATION_FAILED' });
    assert.equal(isTransientMCPNegotiationFailure(statusless), false);
  });

  test('carries a stable code, name, retry flags, status and a sanitized URL', () => {
    const cause = new Error('Version negotiation failed: the server answered the probe with HTTP 503');
    const error = new MCPNegotiationTransportError('https://user:secret@seller.example/mcp?token=x', 503, {
      statusText: 'Service Unavailable',
      mcpErrorCode: 'ERA_NEGOTIATION_FAILED',
      retryAfter: '7',
      cause,
    });

    assert.ok(error instanceof sdk.ADCPError);
    assert.equal(error.code, 'MCP_NEGOTIATION_TRANSPORT_FAILED');
    assert.equal(error.name, 'MCPNegotiationTransportError');
    assert.equal(error.retryable, true);
    assert.equal(error.transient, true);
    assert.equal(error.recovery, 'transient');
    assert.equal(error.status, 503);
    assert.equal(error.statusText, 'Service Unavailable');
    assert.equal(error.mcpErrorCode, 'ERA_NEGOTIATION_FAILED');
    assert.equal(error.retryAfterMs, 7000);
    assert.equal(error.cause, cause);
    assert.equal(error.agentUrl, 'https://seller.example/mcp');
    assert.doesNotMatch(error.message, /secret|token=x/);
    assert.match(error.message, /HTTP 503/);
  });

  test('an invalid Retry-After is not echoed', () => {
    const error = new MCPNegotiationTransportError('https://seller.example/mcp', 503, { retryAfter: 'soon<script>' });
    assert.equal(error.retryAfter, undefined);
    assert.equal(error.retryAfterMs, undefined);
    assert.doesNotMatch(error.message, /script/);
  });

  test('the guard matches by code and name, without instanceof', () => {
    // What a second copy of the SDK would throw: same shape, different class.
    const foreign = Object.assign(new Error('x'), {
      name: 'MCPNegotiationTransportError',
      code: 'MCP_NEGOTIATION_TRANSPORT_FAILED',
      status: 502,
    });
    assert.equal(isMCPNegotiationTransportError(foreign), true);
    assert.equal(isMCPNegotiationTransportError(new MCPNegotiationTransportError('https://s.example/', 504)), true);
    assert.equal(isMCPNegotiationTransportError(new Error('Version negotiation failed')), false);
    assert.equal(isMCPNegotiationTransportError({ code: 'MCP_NEGOTIATION_TRANSPORT_FAILED' }), false);
    assert.equal(isMCPNegotiationTransportError(undefined), false);
  });

  test('isTransientStatus covers 408, 425, 429 and the retryable 5xx', () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504]) {
      assert.equal(MCPNegotiationTransportError.isTransientStatus(status), true, String(status));
    }
    for (const status of [400, 401, 403, 404, 405, 501, 505, undefined, '503']) {
      assert.equal(MCPNegotiationTransportError.isTransientStatus(status), false, String(status));
    }
  });
});

describe('the MCP client error classes are re-exported from @adcp/sdk', () => {
  test('MCPSdkError, MCPSdkHttpError, MCPSdkErrorCode and MCPStreamableHTTPError', () => {
    const client = require('@modelcontextprotocol/client');
    assert.equal(sdk.MCPSdkError, client.SdkError);
    assert.equal(sdk.MCPSdkHttpError, client.SdkHttpError);
    assert.equal(sdk.MCPSdkErrorCode, client.SdkErrorCode);
    assert.equal(sdk.MCPSdkErrorCode.EraNegotiationFailed, 'ERA_NEGOTIATION_FAILED');
    const v1 = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
    assert.equal(sdk.MCPStreamableHTTPError, v1.StreamableHTTPError);
  });
});

describe('a seller failing the negotiation probe', () => {
  const call = url =>
    callMCPTool(url, 'get_adcp_capabilities', {}, undefined, [], undefined, undefined, undefined, {
      allowPrivateIp: true,
    });

  for (const status of [502, 503, 504]) {
    test(`HTTP ${status}: the MCP error is kept and marked transient and retryable`, async t => {
      const seller = await startFailingSeller(status);
      t.after(() => seller.stop());

      await assert.rejects(call(seller.url), error => {
        // Unchanged for code that already matches the MCP client's error.
        assert.equal(error.name, 'SdkHttpError');
        assert.equal(error.code, 'ERA_NEGOTIATION_FAILED');
        assert.equal(error.status, status);
        assert.match(error.message, /Version negotiation failed/);
        assert.ok(error instanceof sdk.MCPSdkHttpError, 'the re-exported class is the one the SDK throws');
        // The new marks.
        assert.equal(error.transient, true);
        assert.equal(error.retryable, true);
        assert.equal(isTransientMCPNegotiationFailure(error), true);
        return true;
      });
    });
  }

  test('a 503 with Retry-After reports the delay', async t => {
    const seller = await startFailingSeller(503, { 'retry-after': '12' });
    t.after(() => seller.stop());

    await assert.rejects(call(seller.url), error => {
      assert.equal(isTransientMCPNegotiationFailure(error), true, `${error?.name}: ${error?.message}`);
      assert.equal(error.status, 503);
      assert.equal(error.retryAfterMs, 12_000);
      const typed = MCPNegotiationTransportError.from(error, seller.url);
      assert.equal(typed.retryAfter, '12');
      assert.equal(typed.retryAfterMs, 12_000);
      return true;
    });
  });

  test('HTTP 429 on negotiation is marked retryable too', async t => {
    const seller = await startFailingSeller(429, { 'retry-after': '3' });
    t.after(() => seller.stop());

    await assert.rejects(call(seller.url), error => {
      assert.equal(isTransientMCPNegotiationFailure(error), true, `${error?.name}: ${error?.code}: ${error?.message}`);
      assert.equal(error.status, 429);
      assert.equal(error.retryable, true);
      assert.equal(error.retryAfterMs, 3000);
      return true;
    });
  });

  test('a 401 on negotiation is not marked transient', async t => {
    const seller = await startFailingSeller(401);
    t.after(() => seller.stop());

    await assert.rejects(call(seller.url), error => {
      assert.equal(isTransientMCPNegotiationFailure(error), false, `${error?.name}: ${error?.message}`);
      assert.notEqual(error.transient, true);
      return true;
    });
  });

  test('endpoint discovery reports the seller outage, not a wrong agent_uri', async t => {
    const seller = await startFailingSeller(502);
    t.after(() => seller.stop());

    const agent = new ADCPMultiAgentClient([{ id: 'seller', name: 'Seller', agent_uri: seller.url, protocol: 'mcp' }], {
      transport: { allowPrivateIp: true },
    }).agent('seller');

    await assert.rejects(agent.getAdcpCapabilities({}), error => {
      assert.equal(isMCPNegotiationTransportError(error), true, `${error?.name}: ${error?.message}`);
      assert.equal(error.status, 502);
      assert.doesNotMatch(error.message, /agent_uri does not include the MCP endpoint path/);
      return true;
    });
  });

  test('a failed task result carries it as errorInstance', async t => {
    const seller = await startSwitchableSeller();
    t.after(() => seller.stop());

    const agent = new ADCPMultiAgentClient([{ id: 'seller', name: 'Seller', agent_uri: seller.url, protocol: 'mcp' }], {
      transport: { allowPrivateIp: true },
      validation: { requests: 'warn', responses: 'warn' },
    }).agent('seller');
    const healthy = await agent.getAdcpCapabilities({});
    assert.equal(healthy.success, true, String(healthy.error));

    // The seller goes down after endpoint discovery; the next connect's
    // negotiation probe gets the gateway error.
    await closeMCPConnections();
    seller.fail(503);
    const result = await agent.getAdcpCapabilities({});

    assert.equal(result.success, false);
    assert.equal(isMCPNegotiationTransportError(result.errorInstance), true, String(result.error));
    assert.equal(result.errorInstance.status, 503);
    assert.equal(result.errorInstance.retryable, true);
  });
});

/** A minimal legacy MCP seller that can be switched to answer every request with an HTTP error. */
async function startSwitchableSeller() {
  let failStatus;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (failStatus !== undefined) {
      res.writeHead(failStatus, { 'content-type': 'text/plain' });
      res.end('unavailable');
      return;
    }
    let rpc;
    try {
      rpc = body ? JSON.parse(body) : undefined;
    } catch {
      rpc = undefined;
    }
    if (!rpc || rpc.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const reply = result => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    };
    if (rpc.method === 'initialize') {
      return reply({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 's', version: '1' },
      });
    }
    if (rpc.method === 'tools/list') {
      return reply({ tools: [{ name: 'get_adcp_capabilities', inputSchema: { type: 'object' } }] });
    }
    if (rpc.method === 'tools/call') {
      const payload = {
        adcp: { major_versions: [3], supported_versions: ['3.3'], idempotency: { supported: false } },
        supported_protocols: ['media_buy'],
      };
      return reply({ content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload });
    }
    res.writeHead(400).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    fail: status => {
      failStatus = status;
    },
    stop: () => new Promise(resolve => server.close(resolve)),
  };
}
