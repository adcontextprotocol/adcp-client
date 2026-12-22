const assert = require('node:assert/strict');
const test = require('node:test');
const { Headers: UndiciHeaders } = require('undici');

const { BODY_SNIPPET_TIMEOUT_MS, OBSERVER_FLUSH_TIMEOUT_MS } = require('../../dist/lib/index.js');
const {
  sanitizeTransportHeaders,
  sanitizeTransportUrl,
  withTransportDiagnostics,
  wrapFetchWithTransportDiagnostics,
} = require('../../dist/lib/protocols/index.js');

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for transport diagnostic event');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function assertOpenDeclaredBodyDoesNotDelayScope(api) {
  const events = [];
  let streamController;
  const body = '{"ok":true}';
  const response = new Response(
    new ReadableStream({
      start(controller) {
        streamController = controller;
        controller.enqueue(new TextEncoder().encode(body));
      },
    }),
    {
      headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
    }
  );
  const instrumentedFetch = api.wrapFetchWithTransportDiagnostics(async () => response);
  const deadlineMs = BODY_SNIPPET_TIMEOUT_MS / 2;
  let deadline;

  const operational = await Promise.race([
    api.withTransportDiagnostics(
      {
        agentId: 'open-declared-body-agent',
        protocol: 'mcp',
        onTransportActivity: event => events.push(event),
      },
      () => instrumentedFetch('https://seller.example/mcp')
    ),
    new Promise((_, reject) => {
      deadline = setTimeout(
        () => reject(new Error(`diagnostics scope waited more than ${deadlineMs}ms for response body capture`)),
        deadlineMs
      );
    }),
  ]).finally(() => clearTimeout(deadline));

  assert.deepEqual(
    events.map(event => event.type),
    ['request_started'],
    'response capture remains pending when the diagnostics scope exits'
  );

  streamController.close();
  await waitFor(() => events.some(event => event.type === 'response_received'));
  assert.equal(events.filter(event => event.type === 'response_received').length, 1);
  assert.equal(events[1].responseBody, body);
  assert.equal(events[1].responseBodyTruncated, false);
  assert.equal(await operational.text(), body);
}

test('transport diagnostics emits sanitized request and response events', async () => {
  const events = [];
  const responsePayload = JSON.stringify({ ok: true, access_token: 'response-token', id: 'resp-1' });
  const upstream = async () =>
    new Response(responsePayload, {
      status: 202,
      statusText: 'Accepted',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(responsePayload)),
        'set-cookie': 'sid=secret',
        'x-request-id': 'srv-req-1',
      },
    });
  const instrumentedFetch = wrapFetchWithTransportDiagnostics(upstream);

  const response = await withTransportDiagnostics(
    {
      agentId: 'agent-1',
      protocol: 'mcp',
      tool: 'get_products',
      operationId: 'op-1',
      taskId: 'task-1',
      contextId: 'ctx-1',
      idempotencyKey: 'idem-1',
      onTransportActivity: event => events.push(event),
    },
    () =>
      instrumentedFetch('https://user:pass@example.com/mcp?signature=signed#fragment', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer request-token',
          'Content-Type': 'application/json',
          Cookie: 'sid=secret',
          'x-adcp-auth': 'adcp-token',
          'x-api-key': 'api-key',
          'x-private-tenant': 'tenant-a',
          'x-scope3-debug-id': 'debug-1',
        },
        body: JSON.stringify({
          idempotency_key: 'idem-1',
          access_token: 'request-token',
          governance_context: 'signed-governance-token',
          consultation_context: 'consultation-handle',
          push_notification_config: {
            token: 'webhook-token',
            authentication: { credentials: 'webhook-secret' },
          },
        }),
      })
  );

  assert.equal(response.status, 202);
  assert.equal(await response.text(), responsePayload);

  await waitFor(() => events.length === 2);

  assert.equal(events.length, 2);
  const [started, received] = events;

  assert.equal(started.type, 'request_started');
  assert.equal(started.durationMs, undefined);
  assert.equal(typeof started.transportRequestId, 'string');
  assert.equal(started.agentId, 'agent-1');
  assert.equal(started.protocol, 'mcp');
  assert.equal(started.tool, 'get_products');
  assert.equal(started.taskType, 'get_products');
  assert.equal(started.operationId, 'op-1');
  assert.equal(started.taskId, 'task-1');
  assert.equal(started.contextId, 'ctx-1');
  assert.equal(typeof started.idempotencyKeyHash, 'string');
  assert.notEqual(started.idempotencyKeyHash, 'idem-1');
  assert.equal(started.method, 'POST');
  assert.equal(started.url, 'https://example.com/mcp');
  assert.deepEqual(started.requestHeaders, {
    authorization: '[redacted]',
    'content-type': 'application/json',
    cookie: '[redacted]',
    'x-adcp-auth': '[redacted]',
    'x-api-key': '[redacted]',
    'x-scope3-debug-id': 'debug-1',
  });
  assert.equal(JSON.parse(started.requestBody).idempotency_key, '[redacted]');
  assert.equal(JSON.parse(started.requestBody).access_token, '[redacted]');
  assert.equal(JSON.parse(started.requestBody).governance_context, '[redacted]');
  assert.equal(JSON.parse(started.requestBody).consultation_context, '[redacted]');
  assert.equal(JSON.parse(started.requestBody).push_notification_config.token, '[redacted]');
  assert.equal(JSON.parse(started.requestBody).push_notification_config.authentication.credentials, '[redacted]');
  assert.equal(started.requestBodyTruncated, false);

  assert.equal(received.type, 'response_received');
  assert.equal(received.transportRequestId, started.transportRequestId);
  assert.equal(received.httpStatus, 202);
  assert.equal(received.statusText, 'Accepted');
  assert.equal(received.url, 'https://example.com/mcp');
  assert.equal(received.durationMs >= 0, true);
  assert.equal(Number.isInteger(received.durationMs), true);
  assert.deepEqual(received.responseHeaders, {
    'content-type': 'application/json',
    'set-cookie': '[redacted]',
    'x-request-id': 'srv-req-1',
  });
  assert.deepEqual(JSON.parse(received.responseBody), {
    ok: true,
    access_token: '[redacted]',
    id: 'resp-1',
  });
  assert.equal(received.responseBodyTruncated, false);
});

test('transport diagnostics emits request_failed without swallowing the error', async () => {
  const events = [];
  const instrumentedFetch = wrapFetchWithTransportDiagnostics(async () => {
    throw new TypeError(
      'socket hang up for https://user:pass@seller.example/a2a?access_token=query-token with Bearer header-token'
    );
  });

  await assert.rejects(
    withTransportDiagnostics(
      {
        agentId: 'agent-2',
        protocol: 'a2a',
        tool: 'create_media_buy',
        onTransportActivity: event => events.push(event),
      },
      () => instrumentedFetch('https://seller.example/a2a', { method: 'POST' })
    ),
    /socket hang up/
  );

  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'request_started');
  assert.equal(events[1].type, 'request_failed');
  assert.equal(events[1].errorName, 'TypeError');
  assert.equal(events[1].errorMessage.includes('https://seller.example/a2a'), true);
  assert.equal(events[1].errorMessage.includes('user:pass'), false);
  assert.equal(events[1].errorMessage.includes('query-token'), false);
  assert.equal(events[1].errorMessage.includes('header-token'), false);
  assert.equal(events[1].durationMs >= 0, true);
  assert.equal(Number.isInteger(events[1].durationMs), true);
});

test('transport diagnostics waits for immediate async handlers after the request completes', async () => {
  const events = [];
  let requestStartedHandled = false;
  const instrumentedFetch = wrapFetchWithTransportDiagnostics(async () => new Response('{}'));

  await withTransportDiagnostics(
    {
      agentId: 'agent-async',
      protocol: 'mcp',
      tool: 'get_products',
      onTransportActivity: async event => {
        await new Promise(resolve => setTimeout(resolve, 5));
        events.push(event);
        if (event.type === 'request_started') requestStartedHandled = true;
      },
    },
    () => instrumentedFetch('https://seller.example/mcp', { method: 'POST' })
  );

  assert.equal(requestStartedHandled, true);
  await waitFor(() => events.some(event => event.type === 'response_received'));
  assert.deepEqual(
    events.map(event => event.type),
    ['request_started', 'response_received']
  );
});

test('transport diagnostics does not clone a never-closing body without Content-Length', async () => {
  const events = [];
  let streamController;
  const stream = new ReadableStream({
    start(controller) {
      streamController = controller;
      controller.enqueue(new TextEncoder().encode('{"ok":true}'));
    },
  });
  const upstreamResponse = new Response(stream, { headers: { 'content-type': 'application/json' } });
  const originalClone = upstreamResponse.clone.bind(upstreamResponse);
  let cloneCalls = 0;
  upstreamResponse.clone = () => {
    cloneCalls += 1;
    return originalClone();
  };
  const instrumentedFetch = wrapFetchWithTransportDiagnostics(async () => upstreamResponse);

  let responseDeliveredAt;
  const response = await withTransportDiagnostics(
    {
      agentId: 'stalled-body-agent',
      protocol: 'mcp',
      onTransportActivity: event => events.push(event),
    },
    async () => {
      const startedAt = Date.now();
      const operational = await instrumentedFetch('https://seller.example/mcp');
      responseDeliveredAt = Date.now() - startedAt;
      return operational;
    }
  );
  assert.equal(responseDeliveredAt < BODY_SNIPPET_TIMEOUT_MS, true);
  assert.equal(cloneCalls, 0);
  assert.equal(events.length, 2);
  assert.equal(events[1].responseBody, undefined);
  assert.equal(events[1].responseBodyTruncated, true);
  streamController.close();
  assert.equal(await response.text(), '{"ok":true}');
});

test('transport diagnostics returns a declared streaming response before asynchronous preview capture completes', async () => {
  const events = [];
  let streamController;
  const body = '{"ok":true}';
  const stream = new ReadableStream({
    start(controller) {
      streamController = controller;
      controller.enqueue(new TextEncoder().encode(body));
    },
  });
  const instrumentedFetch = wrapFetchWithTransportDiagnostics(
    async () =>
      new Response(stream, {
        headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
      })
  );

  let response;
  let consumed;
  await withTransportDiagnostics(
    {
      agentId: 'declared-stream-agent',
      protocol: 'mcp',
      onTransportActivity: event => events.push(event),
    },
    async () => {
      const startedAt = Date.now();
      response = await instrumentedFetch('https://seller.example/mcp');
      assert.equal(Date.now() - startedAt < BODY_SNIPPET_TIMEOUT_MS, true);
      assert.equal(events.length, 1, 'capture remains asynchronous after the operational response is delivered');
      setTimeout(() => streamController.close(), 20);
      consumed = await response.text();
    }
  );

  assert.equal(consumed, body);
  assert.equal(events.length, 2, 'capture completes while the operational body is consumed');
  assert.equal(events[1].responseBody, body);
  assert.equal(events[1].responseBodyTruncated, false);
});

test('transport diagnostics scope does not wait for an open declared response body', async () => {
  await assertOpenDeclaredBodyDoesNotDelayScope({
    withTransportDiagnostics,
    wrapFetchWithTransportDiagnostics,
  });
});

test('transport diagnostics emits one truncated response event when declared preview capture expires', async () => {
  const events = [];
  let streamController;
  const body = '{"ok":true}';
  const stream = new ReadableStream({
    start(controller) {
      streamController = controller;
      controller.enqueue(new TextEncoder().encode(body));
    },
  });
  const instrumentedFetch = wrapFetchWithTransportDiagnostics(
    async () =>
      new Response(stream, {
        headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
      })
  );

  let responseDeliveredAt;
  const response = await withTransportDiagnostics(
    {
      agentId: 'expired-capture-agent',
      protocol: 'mcp',
      onTransportActivity: event => events.push(event),
    },
    async () => {
      const startedAt = Date.now();
      const operational = await instrumentedFetch('https://seller.example/mcp');
      responseDeliveredAt = Date.now() - startedAt;
      return operational;
    }
  );
  assert.equal(responseDeliveredAt < BODY_SNIPPET_TIMEOUT_MS, true);

  assert.equal(events.length, 1);
  await waitFor(() => events.some(event => event.type === 'response_received'));
  assert.equal(events.length, 2);
  assert.equal(events.filter(event => event.type === 'response_received').length, 1);
  assert.equal(events[1].responseBody, undefined);
  assert.equal(events[1].responseBodyTruncated, true);
  streamController.close();
  assert.equal(await response.text(), body);
});

test('transport diagnostics bounds a never-settling async observer', async () => {
  const instrumentedFetch = wrapFetchWithTransportDiagnostics(async () => new Response('{}'));
  const startedAt = Date.now();
  const result = await withTransportDiagnostics(
    {
      agentId: 'stalled-observer-agent',
      protocol: 'mcp',
      onTransportActivity: () => new Promise(() => {}),
    },
    async () => (await instrumentedFetch('https://seller.example/mcp')).text()
  );
  const elapsed = Date.now() - startedAt;

  assert.equal(result, '{}');
  assert.equal(elapsed >= OBSERVER_FLUSH_TIMEOUT_MS, true);
  assert.equal(elapsed < OBSERVER_FLUSH_TIMEOUT_MS + 1500, true);
});

test('ESM transport diagnostics entry keeps observer work off the unbounded critical path', async () => {
  const esm = await import('../../dist/lib/protocols/index.mjs');
  const publicEsm = await import('../../dist/lib/index.mjs');
  const instrumentedFetch = esm.wrapFetchWithTransportDiagnostics(async () => new Response('{}'));
  const startedAt = Date.now();
  const result = await esm.withTransportDiagnostics(
    {
      agentId: 'esm-stalled-observer-agent',
      protocol: 'mcp',
      onTransportActivity: () => new Promise(() => {}),
    },
    async () => (await instrumentedFetch('https://seller.example/mcp')).text()
  );

  assert.equal(result, '{}');
  assert.equal(Date.now() - startedAt < publicEsm.OBSERVER_FLUSH_TIMEOUT_MS + 1500, true);
});

test('ESM transport diagnostics skips an unbounded body preview', async () => {
  const esm = await import('../../dist/lib/protocols/index.mjs');
  const events = [];
  let streamController;
  const response = new Response(
    new ReadableStream({
      start(controller) {
        streamController = controller;
        controller.enqueue(new TextEncoder().encode('{}'));
      },
    }),
    { headers: { 'content-type': 'application/json' } }
  );
  const originalClone = response.clone.bind(response);
  let cloneCalls = 0;
  response.clone = () => {
    cloneCalls += 1;
    return originalClone();
  };
  const instrumentedFetch = esm.wrapFetchWithTransportDiagnostics(async () => response);

  const startedAt = Date.now();
  const operational = await esm.withTransportDiagnostics(
    {
      agentId: 'esm-unbounded-agent',
      protocol: 'mcp',
      onTransportActivity: event => events.push(event),
    },
    () => instrumentedFetch('https://seller.example/mcp')
  );

  assert.equal(cloneCalls, 0);
  assert.equal(Date.now() - startedAt < BODY_SNIPPET_TIMEOUT_MS, true);
  assert.equal(events.length, 2);
  assert.equal(events[1].responseBodyTruncated, true);
  streamController.close();
  assert.equal(await operational.text(), '{}');
});

test('ESM transport diagnostics scope does not wait for an open declared response body', async () => {
  const esm = await import('../../dist/lib/protocols/index.mjs');
  await assertOpenDeclaredBodyDoesNotDelayScope(esm);
});

test('transport diagnostics skips SSE response previews without disturbing the stream', async () => {
  const events = [];
  const body = 'event: message\ndata: {"ok":true}\n\n';
  const instrumentedFetch = wrapFetchWithTransportDiagnostics(
    async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  );
  const response = await withTransportDiagnostics(
    {
      agentId: 'sse-agent',
      protocol: 'mcp',
      onTransportActivity: event => events.push(event),
    },
    () => instrumentedFetch('https://seller.example/mcp')
  );

  assert.equal(events[1].responseBody, undefined);
  assert.equal(events[1].responseBodyTruncated, true);
  assert.equal(await response.text(), body);
});

test('transport diagnostics skips non-text and declared oversized bodies', async () => {
  for (const [name, headers] of [
    ['non-text', { 'content-type': 'application/octet-stream', 'content-length': '2' }],
    ['over-limit', { 'content-type': 'application/json', 'content-length': String(64 * 1024 + 1) }],
  ]) {
    const events = [];
    const response = new Response('{}', { headers });
    const originalClone = response.clone.bind(response);
    let cloneCalls = 0;
    response.clone = () => {
      cloneCalls += 1;
      return originalClone();
    };
    const instrumentedFetch = wrapFetchWithTransportDiagnostics(async () => response);

    const operational = await withTransportDiagnostics(
      {
        agentId: `skip-${name}-agent`,
        protocol: 'mcp',
        onTransportActivity: event => events.push(event),
      },
      () => instrumentedFetch('https://seller.example/mcp')
    );

    assert.equal(cloneCalls, 0, name);
    assert.equal(events.length, 2, name);
    assert.equal(events[1].responseBodyTruncated, true, name);
    assert.equal(await operational.text(), '{}', name);
  }
});

test('transport diagnostics skips text bodies without a finite Content-Length', async () => {
  for (const [name, headers] of [
    ['missing-length', { 'content-type': 'application/json' }],
    ['invalid-length', { 'content-type': 'application/json', 'content-length': 'unknown' }],
  ]) {
    const events = [];
    const response = new Response('{"ok":true}', { headers });
    const originalClone = response.clone.bind(response);
    let cloneCalls = 0;
    response.clone = () => {
      cloneCalls += 1;
      return originalClone();
    };
    const instrumentedFetch = wrapFetchWithTransportDiagnostics(async () => response);

    const operational = await withTransportDiagnostics(
      {
        agentId: `capture-${name}-agent`,
        protocol: 'mcp',
        onTransportActivity: event => events.push(event),
      },
      () => instrumentedFetch('https://seller.example/mcp')
    );

    assert.equal(cloneCalls, 0, name);
    assert.equal(events.length, 2, name);
    assert.equal(events[1].responseBody, undefined, name);
    assert.equal(events[1].responseBodyTruncated, true, name);
    assert.equal(await operational.text(), '{"ok":true}', name);
  }
});

test('transport diagnostics does not deadlock on responses larger than the snippet limit', async () => {
  const events = [];
  const largeBody = JSON.stringify({ payload: 'x'.repeat(70 * 1024) });
  const instrumentedFetch = wrapFetchWithTransportDiagnostics(
    async () => new Response(largeBody, { headers: { 'content-type': 'application/json' } })
  );

  let timeout;
  let consumedBody;
  try {
    consumedBody = await Promise.race([
      withTransportDiagnostics(
        {
          agentId: 'large-catalog-agent',
          protocol: 'mcp',
          onTransportActivity: event => events.push(event),
        },
        async () => {
          const response = await instrumentedFetch('https://seller.example/mcp', { method: 'POST' });
          return response.text();
        }
      ),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('large diagnostic response timed out')), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }

  assert.equal(consumedBody, largeBody);
  await waitFor(() => events.length === 3);
  assert.deepEqual(
    events.map(event => event.type),
    ['request_started', 'response_received', 'response_completed']
  );
  assert.equal(events[1].responseBody, undefined);
  assert.equal(events[1].responseBodyTruncated, true);
  assert.equal(events[2].outcome, 'ended');
  assert.equal(events[2].bytes, Buffer.byteLength(largeBody));
});

test('transport diagnostics does not mark an absent response body as truncated', async () => {
  const events = [];
  const instrumentedFetch = wrapFetchWithTransportDiagnostics(async () => new Response(null, { status: 204 }));

  await withTransportDiagnostics(
    {
      agentId: 'no-body-agent',
      protocol: 'mcp',
      onTransportActivity: event => events.push(event),
    },
    () => instrumentedFetch('https://seller.example/mcp')
  );

  assert.equal(events.length, 2);
  assert.equal(events[1].responseBody, undefined);
  assert.equal(events[1].responseBodyTruncated, undefined);
});

test('transport diagnostics redacts camelCase secrets and strips URL-bearing body fields', async () => {
  const events = [];
  const responsePayload = JSON.stringify({
    refreshToken: 'response-refresh',
    nested: [{ privateKey: 'pem-secret' }],
    callbackUrl: 'https://callback.example/path?token=response-token#frag',
  });
  const instrumentedFetch = wrapFetchWithTransportDiagnostics(
    async () =>
      new Response(responsePayload, {
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(responsePayload)),
        },
      })
  );

  await withTransportDiagnostics(
    {
      agentId: 'agent-3',
      protocol: 'mcp',
      tool: 'sync_creatives',
      onTransportActivity: event => events.push(event),
    },
    () =>
      instrumentedFetch('https://seller.example/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          accessToken: 'request-token',
          nested: [{ privateKey: 'pem-secret' }],
          webhookUrl: 'https://hooks.example/path?token=request-token#frag',
        }),
      })
  );

  await waitFor(() => events.length === 2);

  assert.deepEqual(JSON.parse(events[0].requestBody), {
    accessToken: '[redacted]',
    nested: [{ privateKey: '[redacted]' }],
    webhookUrl: 'https://hooks.example/path',
  });
  assert.deepEqual(JSON.parse(events[1].responseBody), {
    refreshToken: '[redacted]',
    nested: [{ privateKey: '[redacted]' }],
    callbackUrl: 'https://callback.example/path',
  });
});

test('transport diagnostics redacts sensitive form-style body fields', async () => {
  const events = [];
  const instrumentedFetch = wrapFetchWithTransportDiagnostics(async () => new Response('{}'));

  await withTransportDiagnostics(
    {
      agentId: 'agent-3',
      protocol: 'mcp',
      tool: 'sync_creatives',
      onTransportActivity: event => events.push(event),
    },
    () =>
      instrumentedFetch('https://seller.example/mcp', {
        method: 'POST',
        body: 'access_token=secret-token&safe=value',
      })
  );

  assert.equal(events[0].requestBody, 'access_token=[redacted]&safe=value');
});

test('transport diagnostics helpers sanitize URLs and headers', () => {
  assert.equal(
    sanitizeTransportUrl('https://user:pass@example.com/path?token=signed#frag'),
    'https://example.com/path'
  );
  assert.deepEqual(
    sanitizeTransportHeaders({
      Authorization: 'Bearer secret',
      'mcp-session-id': 'session-secret',
      Traceparent: '00-abc',
      'x-custom-routing': 'tenant',
      'x-scope3-debug-id': 'debug',
    }),
    {
      authorization: '[redacted]',
      'mcp-session-id': '[redacted]',
      traceparent: '00-abc',
      'x-scope3-debug-id': 'debug',
    }
  );
});

test('transport diagnostics preserves safe headers from a foreign Undici Headers instance', () => {
  assert.notStrictEqual(UndiciHeaders, Headers, 'regression requires distinct Headers constructors');

  const headers = new UndiciHeaders({
    'content-type': 'application/json',
    'set-cookie': 'sid=secret',
    'x-correlation-id': 'foreign-correlation',
    'x-custom-routing': 'tenant-a',
  });

  assert.deepEqual(sanitizeTransportHeaders(headers), {
    'content-type': 'application/json',
    'set-cookie': '[redacted]',
    'x-correlation-id': 'foreign-correlation',
  });
});

// --- Streamed (uncaptured) response bodies: response_completed ---------------

const sseHeaders = { 'content-type': 'text/event-stream', 'x-request-id': 'sse-req-1' };

function controlledStream(onPull) {
  let controller;
  const stream = new ReadableStream(
    {
      start(c) {
        controller = c;
      },
      pull: onPull,
    },
    { highWaterMark: 0 }
  );
  return { stream, controller: () => controller };
}

function completions(events) {
  return events.filter(event => event.type === 'response_completed');
}

async function runStreamed(api, upstream, init) {
  const events = [];
  const instrumentedFetch = api.wrapFetchWithTransportDiagnostics(upstream);
  const response = await api.withTransportDiagnostics(
    {
      agentId: 'stream-agent',
      protocol: 'mcp',
      tool: 'get_products',
      onTransportActivity: event => events.push(event),
    },
    () => instrumentedFetch('https://seller.example/mcp?token=secret', init)
  );
  return { events, response };
}

const streamApis = {
  cjs: () => require('../../dist/lib/protocols/index.js'),
  esm: () => import('../../dist/lib/protocols/index.mjs'),
};

for (const [format, loadApi] of Object.entries(streamApis)) {
  test(`${format}: SSE aborted after headers emits one aborted response_completed and never delays the scope`, async () => {
    const api = await loadApi();
    const abort = new AbortController();
    const { stream, controller } = controlledStream();
    const upstream = async () => new Response(stream, { headers: sseHeaders });
    const events = [];
    const instrumentedFetch = api.wrapFetchWithTransportDiagnostics(upstream);

    const startedAt = Date.now();
    const response = await api.withTransportDiagnostics(
      { agentId: 'sse-abort-agent', protocol: 'mcp', onTransportActivity: event => events.push(event) },
      () => instrumentedFetch('https://seller.example/mcp', { method: 'POST', signal: abort.signal, body: '{}' })
    );
    assert.equal(Date.now() - startedAt < 500, true, 'scope and Response are not delayed by the open stream');
    assert.deepEqual(
      events.map(event => event.type),
      ['request_started', 'response_received']
    );
    assert.equal(events[1].streaming, true);
    assert.equal(events[1].responseBodyTruncated, true);

    const reading = response.body
      .getReader()
      .read()
      .catch(() => {});
    // The upstream stream does not observe fetch signals in this fake, so
    // surface the abort the way undici does: erroring the body.
    abort.abort();
    controller().error(abort.signal.reason);
    await waitFor(() => completions(events).length === 1);
    await reading.catch(() => {});
    assert.equal(completions(events).length, 1);
    const [done] = completions(events);
    assert.equal(done.outcome, 'aborted');
    assert.equal(done.bytes, 0);
    assert.equal(done.transportRequestId, events[0].transportRequestId);
    assert.equal(done.httpStatus, 200);
    assert.equal(done.durationMs >= events[1].durationMs, true);
    assert.equal(done.requestBody, undefined);
    assert.equal(done.url, 'https://seller.example/mcp');
    assert.equal(done.responseBody, undefined);
  });

  test(`${format}: SSE with a result then EOF is byte-identical and reports ended with bytes and duration`, async () => {
    const api = await loadApi();
    const payload = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n';
    const bytes = new TextEncoder().encode(payload);
    const { stream, controller } = controlledStream();
    const upstream = async () => {
      const response = new Response(stream, { status: 200, statusText: 'OK', headers: sseHeaders });
      Object.defineProperty(response, 'url', { value: 'https://seller.example/final' });
      Object.defineProperty(response, 'redirected', { value: true });
      Object.defineProperty(response, 'type', { value: 'cors' });
      return response;
    };
    const { events, response } = await runStreamed(api, upstream);

    assert.equal(response.status, 200);
    assert.equal(response.statusText, 'OK');
    assert.equal(response.url, 'https://seller.example/final');
    assert.equal(response.redirected, true);
    assert.equal(response.type, 'cors');
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    assert.equal(response.headers.get('x-request-id'), 'sse-req-1');
    assert.deepEqual(
      events.map(event => event.type),
      ['request_started', 'response_received']
    );

    const reader = response.body.getReader();
    controller().enqueue(bytes.slice(0, 10));
    const first = await reader.read();
    await new Promise(resolve => setTimeout(resolve, 60));
    controller().enqueue(bytes.slice(10));
    const second = await reader.read();
    assert.equal(completions(events).length, 0, 'not completed before EOF');
    controller().close();
    assert.equal((await reader.read()).done, true);
    await waitFor(() => completions(events).length === 1);

    assert.deepEqual(Buffer.concat([first.value, second.value]), Buffer.from(bytes));
    const [done] = completions(events);
    assert.equal(done.outcome, 'ended');
    assert.equal(done.bytes, bytes.byteLength);
    assert.equal(done.durationMs >= 60, true);
    assert.equal(Number.isInteger(events[1].durationMs), true);
    assert.equal(Number.isInteger(done.durationMs), true);
    assert.equal(done.durationMs >= events[1].durationMs, true);
    assert.equal(done.errorName, undefined);
    assert.equal(done.url, 'https://seller.example/mcp', 'query string is stripped');
  });

  test(`${format}: stream duration stays nonnegative when the wall clock moves backward`, async t => {
    const api = await loadApi();
    const wallNow = Date.now.bind(Date);
    let clockOffsetMs = 0;
    t.mock.method(Date, 'now', () => wallNow() + clockOffsetMs);
    const { stream, controller } = controlledStream();
    const { events, response } = await runStreamed(api, async () => new Response(stream, { headers: sseHeaders }));
    const reader = response.body.getReader();
    controller().enqueue(new Uint8Array([1]));
    assert.equal((await reader.read()).value.byteLength, 1);
    clockOffsetMs = -60_000;
    controller().close();
    assert.equal((await reader.read()).done, true);
    await waitFor(() => completions(events).length === 1);
    assert.equal(completions(events)[0].durationMs >= events[1].durationMs, true);
  });

  test(`${format}: streamed body error reports errored and rethrows the same error`, async () => {
    const api = await loadApi();
    const boom = new Error('upstream exploded Bearer abc.def https://x.example/p?token=s');
    const { stream, controller } = controlledStream();
    const { events, response } = await runStreamed(api, async () => new Response(stream, { headers: sseHeaders }));
    const reader = response.body.getReader();
    controller().enqueue(new Uint8Array([1, 2, 3]));
    assert.equal((await reader.read()).value.byteLength, 3);
    const failing = reader.read();
    controller().error(boom);
    await assert.rejects(failing, error => error === boom);
    await waitFor(() => completions(events).length === 1);
    const [done] = completions(events);
    assert.equal(done.outcome, 'errored');
    assert.equal(done.bytes, 3);
    assert.equal(done.errorName, 'Error');
    assert.equal(done.errorMessage.includes('abc.def'), false);
    assert.equal(done.errorMessage.includes('token=s'), false);
  });

  test(`${format}: consumer cancel reports cancelled and cancels upstream`, async () => {
    const api = await loadApi();
    let upstreamCancelReason;
    const stream = new ReadableStream(
      {
        pull() {},
        cancel(reason) {
          upstreamCancelReason = reason;
        },
      },
      { highWaterMark: 0 }
    );
    const { events, response } = await runStreamed(api, async () => new Response(stream, { headers: sseHeaders }));
    await response.body.cancel('enough');
    await waitFor(() => completions(events).length === 1);
    assert.equal(upstreamCancelReason, 'enough');
    assert.equal(completions(events)[0].outcome, 'cancelled');
    // A later signal or reader outcome does not produce a second event.
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(completions(events).length, 1);
  });

  test(`${format}: abort classification covers custom reasons, Request signals, and already-aborted signals`, async () => {
    const api = await loadApi();

    // Custom abort reason surfaced by the upstream read as a non-AbortError.
    const abort = new AbortController();
    const custom = Object.assign(new Error('deadline'), { name: 'CustomDeadline' });
    const first = controlledStream();
    const withReason = await runStreamed(api, async () => new Response(first.stream, { headers: sseHeaders }), {
      signal: abort.signal,
    });
    const pendingRead = withReason.response.body.getReader().read();
    abort.abort(custom);
    first.controller().error(custom);
    await pendingRead.catch(() => {});
    await waitFor(() => completions(withReason.events).length === 1);
    assert.equal(completions(withReason.events)[0].outcome, 'aborted');

    // The signal lives on a Request input and init.signal is absent.
    const requestAbort = new AbortController();
    const second = controlledStream();
    const instrumentedFetch = api.wrapFetchWithTransportDiagnostics(
      async () => new Response(second.stream, { headers: sseHeaders })
    );
    const events = [];
    await api.withTransportDiagnostics(
      { agentId: 'request-signal-agent', protocol: 'mcp', onTransportActivity: event => events.push(event) },
      () => instrumentedFetch(new Request('https://seller.example/mcp', { signal: requestAbort.signal }))
    );
    requestAbort.abort();
    await waitFor(() => completions(events).length === 1);
    assert.equal(completions(events)[0].outcome, 'aborted');

    // Already aborted when headers arrive: a single aborted event, no read needed.
    const done = new AbortController();
    done.abort();
    const third = controlledStream();
    const already = await runStreamed(api, async () => new Response(third.stream, { headers: sseHeaders }), {
      signal: done.signal,
    });
    await waitFor(() => completions(already.events).length === 1);
    assert.equal(completions(already.events)[0].outcome, 'aborted');
    await already.response.body.cancel().catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(completions(already.events).length, 1);
  });

  test(`${format}: a signal aborted before headers resolve still orders response_received first`, async () => {
    const api = await loadApi();
    const abort = new AbortController();
    const { stream } = controlledStream();
    // A custom upstream that resolves even though the signal already fired.
    const upstream = async () => {
      abort.abort();
      return new Response(stream, { headers: sseHeaders });
    };
    const events = [];
    const instrumentedFetch = api.wrapFetchWithTransportDiagnostics(upstream);
    await api.withTransportDiagnostics(
      { agentId: 'ordering-agent', protocol: 'mcp', onTransportActivity: event => events.push(event) },
      () => instrumentedFetch('https://seller.example/mcp', { signal: abort.signal })
    );
    await waitFor(() => completions(events).length === 1);
    assert.deepEqual(
      events.map(event => event.type),
      ['request_started', 'response_received', 'response_completed']
    );
    assert.equal(events[2].outcome, 'aborted');
  });

  test(`${format}: a foreign undici Response keeps status, headers, and bytes`, async () => {
    const api = await loadApi();
    const { Response: UndiciResponse } = require('undici');
    const payload = 'event: message\ndata: {"result":{}}\n\n';
    const upstream = async () =>
      new UndiciResponse(payload, {
        status: 201,
        statusText: 'Created',
        headers: { ...sseHeaders, 'x-extra': 'kept' },
      });
    const { events, response } = await runStreamed(api, upstream);
    assert.equal(response.status, 201);
    assert.equal(response.statusText, 'Created');
    assert.equal(response.headers.get('x-extra'), 'kept');
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    assert.equal(await response.text(), payload);
    await waitFor(() => completions(events).length === 1);
    assert.equal(events[1].streaming, true);
    assert.equal(completions(events)[0].bytes, Buffer.byteLength(payload));
  });

  test(`${format}: EOF followed by a late abort emits only ended`, async () => {
    const api = await loadApi();
    const abort = new AbortController();
    const { events, response } = await runStreamed(
      api,
      async () => new Response('data: {}\n\n', { headers: sseHeaders }),
      { signal: abort.signal }
    );
    assert.equal(await response.text(), 'data: {}\n\n');
    await waitFor(() => completions(events).length === 1);
    abort.abort();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(
      completions(events).map(event => event.outcome),
      ['ended']
    );
  });

  test(`${format}: terminal events never join the scope's pending observers, even when consumed inside the scope`, async () => {
    const api = await loadApi();
    const calls = [];
    const instrumentedFetch = api.wrapFetchWithTransportDiagnostics(
      async () => new Response('data: {}\n\n', { headers: sseHeaders })
    );
    const startedAt = Date.now();
    const text = await api.withTransportDiagnostics(
      {
        agentId: 'in-scope-agent',
        protocol: 'mcp',
        onTransportActivity: event => {
          calls.push(event.type);
          // Only the terminal observer stalls; start/received flush normally.
          if (event.type === 'response_completed') return new Promise(() => {});
        },
      },
      async () => (await instrumentedFetch('https://seller.example/mcp')).text()
    );
    assert.equal(text, 'data: {}\n\n');
    assert.equal(Date.now() - startedAt < 1000, true, 'scope did not wait for the stalled terminal observer');
    assert.equal(calls.includes('response_completed'), true);
  });

  test(`${format}: stream observation keeps pull-driven backpressure and does not buffer`, async () => {
    const api = await loadApi();
    let pulls = 0;
    const stream = new ReadableStream(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(1024));
        },
      },
      { highWaterMark: 0 }
    );
    const { events, response } = await runStreamed(api, async () => new Response(stream, { headers: sseHeaders }));
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(pulls, 0, 'no read-ahead before the consumer reads');
    const reader = response.body.getReader();
    await reader.read();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(pulls <= 1, true, 'at most the requested chunk is pulled');
    await reader.cancel();
    await waitFor(() => completions(events).length === 1);
    assert.equal(completions(events)[0].bytes, 1024);
  });

  test(`${format}: captured, bodyless, and metadata-only responses emit no response_completed`, async () => {
    const api = await loadApi();
    const captured = await runStreamed(
      api,
      async () =>
        new Response('{"ok":true}', { headers: { 'content-type': 'application/json', 'content-length': '11' } })
    );
    assert.equal(await captured.response.text(), '{"ok":true}');
    await waitFor(() => captured.events.some(event => event.type === 'response_received'));
    const bodyless = await runStreamed(api, async () => new Response(null, { status: 204 }));
    assert.equal(bodyless.response.status, 204);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(completions(captured.events).length + completions(bodyless.events).length, 0);
    assert.equal(captured.events.find(event => event.type === 'response_received').streaming, undefined);
    assert.equal(bodyless.events.find(event => event.type === 'response_received').streaming, undefined);
  });
}
