/**
 * What `adcp storyboard run` prints for an account-resolution storyboard: the
 * seller's account ID, and one notice per account that may have been opened
 * outside the sandbox.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const http = require('node:http');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { account, createSeller, OPERATOR, storyboard } = require('../helpers/account-resolution-seller.js');

const ROOT = path.resolve(__dirname, '../..');
const CLI = path.join(ROOT, 'bin/adcp.js');

/** Opens whatever it is asked to and never says whether the account is sandbox. */
const agentSource = `const { createAdcpServer } = require(${JSON.stringify(path.join(ROOT, 'dist/lib/server/legacy/v5/index.js'))});
module.exports = {
  createAgent: () =>
    createAdcpServer({
      name: 'CLI account test',
      version: '0.0.1',
      validation: { requests: 'off', responses: 'off' },
      capabilities: { account: { sandbox: true, supportedBilling: ['operator'] } },
      accounts: {
        listAccounts: async () => ({
          accounts: [${JSON.stringify(account('sb_1'))}],
          pagination: { has_more: false },
        }),
        syncAccounts: async request => ({
          accounts: request.accounts.map(({ sandbox, ...entry }) => ({
            ...entry,
            account_id: 'opened_' + entry.brand.domain,
            action: 'created',
            status: 'active',
          })),
        }),
      },
      mediaBuy: { getProducts: async () => ({ products: [] }) },
    }),
};
`;

test('--local-agent prints a notice for every account that may be production', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'adcp-cli-accounts-'));
  try {
    const compliance = path.join(root, 'compliance');
    mkdirSync(path.join(compliance, 'universal'), { recursive: true });
    const sync = domain => ({
      id: `sync_${domain.split('.')[0]}`,
      title: `Open ${domain}`,
      task: 'sync_accounts',
      stateful: false,
      sample_request: { accounts: [{ brand: { domain }, operator: OPERATOR, billing: 'operator', sandbox: true }] },
    });
    const doc = storyboard({ strategies: ['discover'], steps: [sync('one.example'), sync('two.example')] });
    writeFileSync(path.join(compliance, 'universal', `${doc.id}.yaml`), JSON.stringify(doc));
    writeFileSync(
      path.join(compliance, 'index.json'),
      JSON.stringify({
        adcp_version: '3.3.0',
        generated_at: new Date(0).toISOString(),
        universal: [doc.id],
        protocols: [],
        specialisms: [],
      })
    );
    const agent = path.join(root, 'agent.cjs');
    writeFileSync(agent, agentSource);

    const { stdout, stderr } = spawnSync(
      'node',
      [CLI, 'storyboard', 'run', '--local-agent', agent, doc.id, '--compliance-dir', compliance],
      { encoding: 'utf8', timeout: 45_000 }
    );
    const output = stdout + stderr;
    assert.match(output, /opened_one\.example/, output);
    assert.match(output, /opened_two\.example/, output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('prints the ID of the account each fixture resolved to', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'adcp-cli-accounts-'));
  const { trustedFetchFn } = createSeller({ accounts: [account('sb_1')] }).options.transport;
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const answer = await trustedFetchFn('', { method: request.method, body: Buffer.concat(chunks).toString() });
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    response.end(await answer.text());
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const file = path.join(root, 'storyboard.yaml');
    writeFileSync(file, JSON.stringify(storyboard({ strategies: ['discover'] })));
    const url = `http://127.0.0.1:${server.address().port}/mcp`;
    const args = [CLI, 'storyboard', 'run', url, '--protocol', 'mcp', '--file', file, '--allow-http'];
    const output = await new Promise(resolve => {
      execFile('node', args, { timeout: 45_000 }, (_error, stdout, stderr) => resolve(stdout + stderr));
    });
    assert.match(output, /account acct_acme_fixture → sb_1 \(discover\)/, output);
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(root, { recursive: true, force: true });
  }
});
