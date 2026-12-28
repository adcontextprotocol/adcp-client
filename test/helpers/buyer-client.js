/** This SDK's own buyer, connected over MCP or A2A to a seller built with `createAdcpServer`. */

const http = require('node:http');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

const { createAdcpServer } = require('../../dist/lib/server/legacy/v5');
const { createIdempotencyStore, memoryBackend } = require('../../dist/lib/server/index.js');
const { createA2AAdapter } = require('../../dist/lib/server/a2a-adapter.js');
const { AgentClient } = require('../../dist/lib/index.js');

const authInfo = { token: 'token', clientId: 'buyer', scopes: [] };

async function overMcp(t, server, options) {
  const client = new Client({ name: 'buyer', version: '1.0.0' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  const send = near.send.bind(near);
  near.send = (message, sendOptions) => send(message, { ...sendOptions, authInfo });
  await server.connect(far);
  await client.connect(near);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return AgentClient.fromMCPClient(client, options);
}

async function overA2A(t, server, options) {
  const app = require('express')();
  const listener = http.createServer(app);
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => listener.close());
  const url = `http://127.0.0.1:${listener.address().port}/a2a`;
  createA2AAdapter({
    server,
    authenticate: async () => authInfo,
    agentCard: {
      name: 'seller',
      description: 'seller',
      url,
      version: '1.0.0',
      provider: { organization: 'seller', url: 'https://seller.example' },
      securitySchemes: {},
    },
  }).mount(app);
  return new AgentClient(
    { id: 'seller', name: 'seller', agent_uri: url, protocol: 'a2a' },
    { transport: { allowPrivateIp: true }, ...options }
  );
}

/** `config` holds the seller's handlers and settings, `options` the buyer's. */
async function buyerOf(t, protocol, config, options) {
  const server = createAdcpServer({
    name: 'seller',
    version: '1.0.0',
    idempotency: createIdempotencyStore({ backend: memoryBackend(), ttlSeconds: 86400 }),
    resolveIdempotencyPrincipal: () => 'buyer',
    capabilities: { supported_versions: ['3.2', '3.3'] },
    validation: { requests: 'off', responses: 'strict' },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    ...config,
  });
  return (protocol === 'mcp' ? overMcp : overA2A)(t, server, options);
}

module.exports = { buyerOf };
