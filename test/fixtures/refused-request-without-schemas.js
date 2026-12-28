/**
 * Sends a request AdCP forbids from a client that can't use the published JSON
 * Schemas, and prints what became of it as JSON. The first argument says why
 * they can't be used: `missing` hides the schema files, and `no-eval` expects
 * node to run with `--disallow-code-generation-from-strings`. A client pinned to
 * an older release whose files are missing can't be created at all, so `missing`
 * covers the clients that can.
 *
 * Run by test/lib/pinned-request-validation.test.js.
 */

const fs = require('node:fs');

if (process.argv[2] === 'missing') {
  const hidden = file => /[\\/]schemas-data[\\/]|[\\/]schemas[\\/]cache[\\/]/.test(String(file));
  const missing = file => Object.assign(new Error(`ENOENT: no such file or directory, '${file}'`), { code: 'ENOENT' });
  const { existsSync } = fs;
  fs.existsSync = file => !hidden(file) && existsSync(file);
  for (const name of ['readFileSync', 'readdirSync', 'statSync']) {
    const original = fs[name];
    fs[name] = (file, ...rest) => {
      if (hidden(`${file}/`)) throw missing(file);
      return original(file, ...rest);
    };
  }
}

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { z } = require('zod');
const { ADCP_VERSION, AgentClient } = require('../../dist/lib/index.js');
const { validateRequest } = require('../../dist/lib/validation/schema-validator.js');

const request = { account: { account_id: 'a' }, status_filter: ['sleeping'] };

async function send(pin, requests) {
  let sent = 0;
  const seller = new McpServer({ name: 'seller', version: '1.0.0' });
  seller.registerTool('get_media_buys', { inputSchema: z.object({}).passthrough() }, async () => {
    sent += 1;
    return { content: [], structuredContent: { status: 'completed' } };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'buyer', version: '1.0.0' });
  await seller.connect(b);
  await mcp.connect(a);
  let error;
  try {
    const client = AgentClient.fromMCPClient(mcp, {
      ...(pin && { adcpVersion: pin }),
      validation: { requests, responses: 'off' },
      validateFeatures: false,
    });
    await client.getMediaBuys(request);
  } catch (caught) {
    error = { name: caught.name, message: caught.message, fields: caught.fields };
  }
  await mcp.close();
  await seller.close();
  return { sent, error };
}

function schemaIsUnusable(release) {
  try {
    validateRequest('get_media_buys', request, release);
    return false;
  } catch {
    return true;
  }
}

(async () => {
  const results = [];
  for (const pin of [undefined, process.argv[2] === 'missing' ? ADCP_VERSION : '3.3']) {
    for (const requests of ['off', 'warn']) {
      results.push({
        pin: pin ?? 'no release named',
        requests,
        ...(await send(pin, requests)),
        unusable: schemaIsUnusable(pin),
      });
    }
  }
  console.log(JSON.stringify(results));
})();
