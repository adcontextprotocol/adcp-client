const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { generateKeyPairSync, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdirSync, unlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { Pool } = require('pg');
const { ReportingClient } = require('@adcp/sdk');
const { PostgresStateStore, serve } = require('@adcp/sdk/server');

process.env.NODE_ENV = 'test';
const databaseUrl = process.env.REPORTING_TEST_DATABASE_URL;
const localDatabase =
  databaseUrl &&
  ['localhost', '127.0.0.1'].includes(new URL(databaseUrl).hostname) &&
  new URL(databaseUrl).pathname.startsWith('/adcp_listed_');

const payload = result =>
  result.structuredContent ?? JSON.parse(result.content.find(item => item.type === 'text').text);

async function connect(port) {
  const transport = new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/mcp`), {
    requestInit: { headers: { Authorization: 'Bearer listed-local-token' } },
  });
  const client = new Client({ name: 'listed-local-buyer', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return client;
}

test(
  'PostgreSQL seller serves durable package Snapshot and source-final Official revisions over MCP',
  {
    skip: !localDatabase && 'REPORTING_TEST_DATABASE_URL must name a dedicated localhost adcp_listed_ database',
    timeout: 120_000,
  },
  async () => {
    const { postgresStorage } = require('@adcp/reporting-storage');
    const root = join(__dirname, '../..');
    for (const [file, envName] of [
      ['packages/reporting-storage/bin/adcp-reporting-storage.js', 'ADCP_DATABASE_URL'],
      ['packages/reporting-storage/examples/listed-reporting-seller/migrate.mjs', 'REPORTING_DATABASE_URL'],
    ]) {
      const result = spawnSync(process.execPath, [file, 'migrate'], {
        cwd: root,
        env: { ...process.env, [envName]: databaseUrl },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
    }
    const [{ createListedReportingSeller }, { createListedNotifications }] = await Promise.all([
      import('../../packages/reporting-storage/examples/listed-reporting-seller/seller.mjs'),
      import('../../packages/reporting-storage/examples/listed-reporting-seller/notifications.mjs'),
    ]);
    const suffix = randomUUID().slice(0, 8);
    const buyerId = `listed-buyer-${suffix}`;
    const accountId = `listed-account-${suffix}`;
    const mediaBuyId = `listed-buy-${suffix}`;
    const packageId = `listed-package-${suffix}`;
    const start = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 - 4 * 86_400_000);
    const at = days => new Date(start.getTime() + days * 86_400_000).toISOString();
    const keyPath = join(root, '.context/tmp/listed-postgres-test-key.jwk');
    mkdirSync(join(root, '.context/tmp'), { recursive: true });
    writeFileSync(keyPath, JSON.stringify(generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' })), {
      mode: 0o600,
    });
    let current;
    const boot = async () => {
      const pool = new Pool({ connectionString: databaseUrl });
      const storage = postgresStorage({
        pool,
        acknowledgeIsolatedDatabase: true,
        namespace: 'listed-reporting-seller',
      });
      await storage.checkSchema();
      const notifications = createListedNotifications({
        pool,
        storage,
        buyerId,
        accountId,
        signerKeyId: 'listed-local',
        signerKeyPath: keyPath,
      });
      await notifications.probe();
      const seller = createListedReportingSeller({
        storage,
        notifications: notifications.runtime,
        serverPool: pool,
        stateStore: new PostgresStateStore(pool),
        buyerId,
        accountId,
        mediaBuyId,
        packageId,
        impressions: 10,
        spend: '1.25',
        activatedAt: at(0),
        startsAt: at(1),
        endsAt: at(30),
        contractOrigin: 'https://listed.example',
        agentUrl: 'https://listed.example/mcp',
        liveClock: false,
      });
      const server = serve(seller.createServer, {
        port: 0,
        publicUrl: 'https://listed.example/mcp',
        allowedHosts: ['listed.example', 'localhost'],
        authenticate: request =>
          request.headers.authorization === 'Bearer listed-local-token' ? { principal: buyerId } : null,
      });
      await once(server, 'listening');
      return { pool, seller, server, port: server.address().port };
    };
    const stop = async instance => {
      await new Promise(resolve => instance.server.close(resolve));
      await instance.pool.end();
    };
    let client;
    try {
      current = await boot();
      client = await connect(current.port);
      const call = async (name, args = {}) => {
        const result = await client.callTool({ name, arguments: args });
        return result.isError
          ? { success: false, status: 'failed', error: JSON.stringify(payload(result)) }
          : { success: true, status: 'completed', data: payload(result) };
      };
      const buyer = new ReportingClient({
        getPrincipal: () => call('get_principal'),
        syncPrincipal: args => call('sync_principal', args),
        listAccounts: () => call('list_accounts'),
        getAdcpCapabilities: () => call('get_adcp_capabilities'),
        getAgentId: () => 'listed-seller',
      });
      for (const finality of ['snapshot', 'official']) {
        await buyer.subscribe({
          subscription_id: `listed-${suffix}-${finality}`,
          scope: { all_authorized_accounts: true },
          selector: { feed_purpose: 'analytics', period_duration: 'P1D', required_finality: finality },
          reconciliation_mode: 'delivery_only',
        });
      }
      const runAt = async instant => {
        current.seller.clock.now = new Date(instant);
        await current.seller.service.runCycle({ now: current.seller.clock.now, deploymentWide: true });
      };
      await runAt(at(2));
      const statusRequest = {
        account: { account_id: accountId },
        view: 'periods',
        period: { start: at(1), end: at(3) },
      };
      let status = await call('get_reporting_status', statusRequest);
      assert.equal(status.success, true, status.error);
      assert.ok(
        status.data.revisions.some(item => item.finality === 'snapshot'),
        JSON.stringify(status.data)
      );
      assert.equal(
        status.data.revisions.some(item => item.finality === 'official'),
        false
      );
      await runAt(new Date(Date.parse(at(2)) + 3_600_000).toISOString());
      status = await call('get_reporting_status', statusRequest);
      assert.equal(status.success, true, status.error);
      const official = status.data.revisions.find(item => item.finality === 'official');
      assert.ok(official);
      assert.equal(official.finality_basis, 'source_final');
      assert.deepEqual(official.coverage.covered_package_ids, [packageId]);
      await client.close();
      client = undefined;
      const previous = current;
      current = undefined;
      await stop(previous);
      current = await boot();
      client = await connect(current.port);
      const delivery = await client.callTool({
        name: 'get_media_buy_delivery',
        arguments: { account: { account_id: accountId }, reporting_revision_id: official.reporting_revision_id },
      });
      assert.notEqual(delivery.isError, true, JSON.stringify(delivery));
      assert.equal(payload(delivery).reporting_revision.reporting_revision_id, official.reporting_revision_id);
      assert.equal(payload(delivery).reporting_revision.finality, 'official');
    } finally {
      await client?.close().catch(() => {});
      if (current) await stop(current);
      unlinkSync(keyPath);
    }
  }
);
