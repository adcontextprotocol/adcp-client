const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');

const CAPABILITIES = {
  status: 'completed',
  adcp: { major_versions: [3], idempotency: { supported: false } },
  supported_protocols: ['media_buy'],
};
const TOOLS = ['get_adcp_capabilities', 'get_reporting_status'];

function wireResult({ page, refusal }) {
  if (page) return { data: page, failed: false, text: 'reporting status' };
  const { code, status } = refusal;
  const error = { code, message: 'get_reporting_status failed: restart the walk', recovery: 'correctable' };
  const data = status
    ? { status, view: 'periods', failure_kind: 'operational', errors: [error] }
    : { adcp_error: error, errors: [error], adcp_version: '3.3' };
  return { data, failed: true, text: `${code}: ${error.message}` };
}

function mcpServer(reply) {
  const server = new McpServer({ name: 'refusing-reporting-seller', version: '1.0.0' });
  server.registerTool('get_adcp_capabilities', { inputSchema: {} }, async () => ({
    content: [{ type: 'text', text: 'capabilities' }],
    structuredContent: CAPABILITIES,
  }));
  server.registerTool(
    'get_reporting_status',
    {
      inputSchema: {
        account: z.record(z.string(), z.unknown()).optional(),
        period: z.record(z.string(), z.unknown()).optional(),
        pagination: z.record(z.string(), z.unknown()).optional(),
      },
    },
    async args => {
      const { data, failed, text } = wireResult(reply(args));
      return { content: [{ type: 'text', text }], structuredContent: data, ...(failed ? { isError: true } : {}) };
    }
  );
  return server;
}

async function serveMcp(req, res, reply) {
  const server = mcpServer(reply);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

function a2aTask(rpc, reply) {
  const { skill, input, parameters } = rpc.params.message.parts.find(part => part.kind === 'data').data;
  const { data, failed, text } =
    skill === 'get_adcp_capabilities'
      ? { data: CAPABILITIES, failed: false, text: 'capabilities' }
      : wireResult(reply(input ?? parameters ?? {}));
  return {
    kind: 'task',
    id: randomUUID(),
    contextId: randomUUID(),
    status: { state: failed ? 'failed' : 'completed' },
    artifacts: [
      {
        artifactId: randomUUID(),
        parts: [
          { kind: 'data', data },
          { kind: 'text', text },
        ],
      },
    ],
    metadata: { adcp_task_binding: { operation: skill } },
  };
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function serveA2a(req, res, reply, origin) {
  if (req.method === 'GET') {
    if (req.url !== '/.well-known/agent-card.json') return json(res, 404, {});
    return json(res, 200, {
      name: 'refusing-reporting-seller',
      description: 'Refuses reporting status cursors',
      protocolVersion: '0.3.0',
      version: '1.0.0',
      url: `${origin}/a2a`,
      capabilities: {},
      defaultInputModes: ['application/json'],
      defaultOutputModes: ['application/json'],
      skills: TOOLS.map(name => ({ id: name, name, description: name, tags: ['adcp'] })),
    });
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  json(res, 200, { jsonrpc: '2.0', id: rpc.id, result: a2aTask(rpc, reply) });
}

async function startRefusingSeller(protocol, reply) {
  let origin;
  const server = http.createServer((req, res) => {
    const served = protocol === 'mcp' ? serveMcp(req, res, reply) : serveA2a(req, res, reply, origin);
    served.catch(() => {
      if (!res.headersSent) json(res, 500, {});
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    agentUri: protocol === 'mcp' ? `${origin}/mcp` : origin,
    close: () =>
      new Promise(resolve => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

module.exports = { startRefusingSeller };
