const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { generateKeyPairSync, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdirSync, unlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createServer } = require('node:net');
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

async function availablePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function eventually(check, timeoutMilliseconds = 15_000) {
  const deadline = Date.now() + timeoutMilliseconds;
  let failure;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      failure = error;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw failure ?? new Error('Timed out waiting for the listed seller');
}

test(
  'PostgreSQL seller places a durable buy and serves package Snapshot and source-final Official revisions over MCP',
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
    const [{ createListedReportingSeller }, { createListedNotifications }, { createListedBuyStore }] =
      await Promise.all([
        import('../../packages/reporting-storage/examples/listed-reporting-seller/seller.mjs'),
        import('../../packages/reporting-storage/examples/listed-reporting-seller/notifications.mjs'),
        import('../../packages/reporting-storage/examples/listed-reporting-seller/buys.mjs'),
      ]);
    const suffix = randomUUID().slice(0, 8);
    const buyerId = `listed-buyer-${suffix}`;
    const accountId = `listed-account-${suffix}`;
    let mediaBuyId;
    let packageId;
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
      const buyStore = createListedBuyStore({
        pool,
        accountId,
        productId: 'rr-test-product',
        pricingOptionId: 'rr-test-cpm',
        now: () => new Date(at(0)),
      });
      const seller = createListedReportingSeller({
        storage,
        notifications: notifications.runtime,
        serverPool: pool,
        stateStore: new PostgresStateStore(pool),
        buyerId,
        accountId,
        buyStore,
        buys: await buyStore.list(),
        publisherDomain: 'rr-test.example',
        impressions: 10,
        spend: '1.25',
        activatedAt: at(0),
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
      const capabilities = await call('get_adcp_capabilities');
      assert.equal(capabilities.success, true, capabilities.error);
      assert.ok(capabilities.data.supported_protocols.includes('media_buy'), JSON.stringify(capabilities.data));
      const products = await call('get_products', { buying_mode: 'wholesale', account: { account_id: accountId } });
      assert.equal(products.success, true, products.error);
      assert.equal(products.data.products[0].product_id, 'rr-test-product');
      const createRequest = {
        idempotency_key: randomUUID(),
        account: { account_id: accountId },
        brand: { domain: 'rr-test.example' },
        start_time: at(1),
        end_time: at(30),
        packages: [{ product_id: 'rr-test-product', pricing_option_id: 'rr-test-cpm', budget: 100 }],
      };
      const created = await call('create_media_buy', createRequest);
      assert.equal(created.success, true, created.error);
      assert.equal(created.data.media_buy_status, 'pending_start');
      mediaBuyId = created.data.media_buy_id;
      packageId = created.data.packages[0].package_id;
      assert.match(mediaBuyId, /^rr-test-buy-/);
      assert.match(packageId, /^rr-test-package-/);
      const repeat = await call('create_media_buy', createRequest);
      assert.equal(repeat.data.media_buy_id, mediaBuyId);
      assert.equal(repeat.data.packages[0].package_id, packageId);
      let replayClock = new Date(at(0));
      const replayAccountId = `rr-test-replay-${suffix}`;
      const replayStore = createListedBuyStore({
        pool: current.pool,
        accountId: replayAccountId,
        productId: 'rr-test-product',
        pricingOptionId: 'rr-test-cpm',
        now: () => replayClock,
      });
      const replayRequest = {
        ...createRequest,
        account: { account_id: replayAccountId },
        idempotency_key: randomUUID(),
        start_time: 'asap',
      };
      const replayCreated = await replayStore.create(replayRequest);
      replayClock = new Date(at(31));
      const replayed = await replayStore.create({
        packages: replayRequest.packages,
        end_time: replayRequest.end_time,
        start_time: replayRequest.start_time,
        brand: replayRequest.brand,
        account: replayRequest.account,
        idempotency_key: replayRequest.idempotency_key,
        context: { trace: 'another-attempt' },
      });
      assert.equal(replayed.response.media_buy_id, replayCreated.response.media_buy_id);
      await assert.rejects(
        replayStore.create({ ...replayRequest, packages: [{ ...replayRequest.packages[0], budget: 101 }] }),
        error => error.code === 'IDEMPOTENCY_CONFLICT'
      );
      replayClock = new Date(at(0));
      await assert.rejects(
        replayStore.create({ ...replayRequest, idempotency_key: randomUUID() }),
        error => error.code === 'INVALID_REQUEST'
      );
      const endedStore = createListedBuyStore({
        pool: current.pool,
        accountId: `rr-test-ended-${suffix}`,
        productId: 'rr-test-product',
        pricingOptionId: 'rr-test-cpm',
        now: () => new Date(at(31)),
      });
      await assert.rejects(
        endedStore.create({
          ...createRequest,
          account: { account_id: `rr-test-ended-${suffix}` },
          idempotency_key: randomUUID(),
        }),
        error => error.code === 'INVALID_REQUEST'
      );
      const concurrentAccountId = `rr-test-concurrent-${suffix}`;
      const concurrentStore = createListedBuyStore({
        pool: current.pool,
        accountId: concurrentAccountId,
        productId: 'rr-test-product',
        pricingOptionId: 'rr-test-cpm',
        now: () => new Date(at(0)),
      });
      const concurrentRequest = {
        ...replayRequest,
        account: { account_id: concurrentAccountId },
        idempotency_key: randomUUID(),
      };
      const concurrent = await Promise.all([
        concurrentStore.create(concurrentRequest),
        concurrentStore.create(concurrentRequest),
      ]);
      assert.equal(concurrent[0].response.media_buy_id, concurrent[1].response.media_buy_id);
      const competingAccountId = `rr-test-competing-${suffix}`;
      const competingStore = createListedBuyStore({
        pool: current.pool,
        accountId: competingAccountId,
        productId: 'rr-test-product',
        pricingOptionId: 'rr-test-cpm',
        now: () => new Date(at(0)),
      });
      const competingRequest = { ...concurrentRequest, account: { account_id: competingAccountId } };
      const competing = await Promise.allSettled([
        competingStore.create(competingRequest),
        competingStore.create({ ...competingRequest, idempotency_key: randomUUID() }),
      ]);
      assert.deepEqual(competing.map(result => result.status).sort(), ['fulfilled', 'rejected']);
      assert.equal(competing.find(result => result.status === 'rejected').reason.code, 'INVALID_REQUEST');
      const collisionAccountId = `rr-test-collision-${suffix}`;
      const collisionStore = createListedBuyStore({
        pool: current.pool,
        accountId: collisionAccountId,
        productId: 'rr-test-product',
        pricingOptionId: 'rr-test-cpm',
        now: () => new Date(at(0)),
      });
      const collisionRequest = { ...concurrentRequest, account: { account_id: collisionAccountId } };
      const collision = await Promise.allSettled([
        collisionStore.create(collisionRequest),
        collisionStore.create({ ...collisionRequest, packages: [{ ...collisionRequest.packages[0], budget: 101 }] }),
      ]);
      assert.deepEqual(collision.map(result => result.status).sort(), ['fulfilled', 'rejected']);
      assert.equal(collision.find(result => result.status === 'rejected').reason.code, 'IDEMPOTENCY_CONFLICT');
      for (const account of [concurrentAccountId, competingAccountId, collisionAccountId]) {
        const count = await current.pool.query(
          'SELECT count(*)::integer AS count FROM listed_rr_test_media_buys WHERE account_id = $1',
          [account]
        );
        assert.equal(count.rows[0].count, 1);
      }
      const listed = await call('get_media_buys', { account: { account_id: accountId } });
      assert.equal(listed.success, true, listed.error);
      assert.equal(listed.data.media_buys[0].media_buy_id, mediaBuyId);
      assert.equal(listed.data.media_buys[0].status, 'pending_start');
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
      const active = await call('get_media_buys', { account: { account_id: accountId } });
      assert.equal(active.data.media_buys[0].status, 'active');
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
      const restored = await client.callTool({
        name: 'get_media_buys',
        arguments: { account: { account_id: accountId } },
      });
      assert.notEqual(restored.isError, true, JSON.stringify(restored));
      assert.equal(payload(restored).media_buys[0].media_buy_id, mediaBuyId);
      const delivery = await client.callTool({
        name: 'get_media_buy_delivery',
        arguments: { account: { account_id: accountId }, reporting_revision_id: official.reporting_revision_id },
      });
      assert.notEqual(delivery.isError, true, JSON.stringify(delivery));
      assert.equal(payload(delivery).reporting_revision.reporting_revision_id, official.reporting_revision_id);
      assert.equal(payload(delivery).reporting_revision.finality, 'official');
      const unavailablePool = new Pool({
        connectionString: 'postgres://rr_test:rr_test_secret@127.0.0.1:1/adcp_listed_unavailable',
        connectionTimeoutMillis: 500,
      });
      try {
        const unavailableStore = createListedBuyStore({
          pool: unavailablePool,
          accountId: 'rr-test-unavailable',
          productId: 'rr-test-product',
          pricingOptionId: 'rr-test-cpm',
        });
        await assert.rejects(
          unavailableStore.list(),
          error =>
            error.message === 'RR test buy storage unavailable' &&
            error.cause instanceof Error &&
            !error.message.includes('rr_test_secret')
        );
      } finally {
        await unavailablePool.end();
      }
    } finally {
      await client?.close().catch(() => {});
      if (current) await stop(current);
      unlinkSync(keyPath);
    }
  }
);

test(
  'a successor loads an incumbent buy and stops when its PostgreSQL seller lock session dies',
  {
    skip: !localDatabase && 'REPORTING_TEST_DATABASE_URL must name a dedicated localhost adcp_listed_ database',
    timeout: 90_000,
  },
  async () => {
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
    const { createListedBuyStore } =
      await import('../../packages/reporting-storage/examples/listed-reporting-seller/buys.mjs');
    const suffix = randomUUID().slice(0, 8);
    const accountId = `rr-test-handover-${suffix}`;
    const buyerId = `rr-test-handover-buyer-${suffix}`;
    const applicationName = `rr-test-handover-successor-${suffix}`;
    const pool = new Pool({ connectionString: databaseUrl });
    const incumbent = await pool.connect();
    const blocker = await pool.connect();
    const keyPath = join(root, `.context/tmp/listed-handover-${suffix}.jwk`);
    mkdirSync(join(root, '.context/tmp'), { recursive: true });
    writeFileSync(keyPath, JSON.stringify(generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' })), {
      mode: 0o600,
    });
    const port = await availablePort();
    let contractPort = await availablePort();
    while (contractPort === port) contractPort = await availablePort();
    const successorDatabase = new URL(databaseUrl);
    successorDatabase.searchParams.set('application_name', applicationName);
    let successor;
    let client;
    let incumbentLocked = false;
    let blockerOpen = false;
    let stderr = '';
    try {
      const lock = await incumbent.query('SELECT pg_try_advisory_lock(hashtext($1), hashtext($2)) AS acquired', [
        'listed-reporting-seller',
        accountId,
      ]);
      assert.equal(lock.rows[0].acquired, true);
      incumbentLocked = true;
      await blocker.query('BEGIN');
      blockerOpen = true;
      await blocker.query('LOCK TABLE listed_rr_notification_activity IN ACCESS EXCLUSIVE MODE');
      successor = spawn(
        process.execPath,
        [join(root, 'packages/reporting-storage/examples/listed-reporting-seller/run.mjs')],
        {
          cwd: root,
          env: {
            ...process.env,
            REPORTING_DATABASE_URL: successorDatabase.toString(),
            REPORTING_ACKNOWLEDGE_ISOLATED_DATABASE: 'yes',
            REPORTING_BUYER_TOKEN: 'listed-local-token',
            REPORTING_BUYER_ID: buyerId,
            REPORTING_ACCOUNT_ID: accountId,
            REPORTING_PUBLIC_URL: 'https://listed.example/mcp',
            REPORTING_CONTRACT_ORIGIN: 'https://listed.example',
            REPORTING_SIGNER_KEY_ID: 'listed-local',
            REPORTING_SIGNER_PRIVATE_JWK_PATH: keyPath,
            REPORTING_PUBLISHER_DOMAIN: 'rr-test.example',
            REPORTING_ACTIVATED_AT: new Date(Date.now() - 86_400_000).toISOString(),
            REPORTING_DAILY_IMPRESSIONS: '10',
            REPORTING_DAILY_SPEND: '1.25',
            REPORTING_ALLOWED_HOSTS: 'localhost,listed.example',
            REPORTING_CYCLE_MS: '60000',
            PORT: String(port),
            REPORTING_CONTRACT_PORT: String(contractPort),
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        }
      );
      successor.stderr.on('data', chunk => {
        stderr += chunk.toString();
      });
      await eventually(async () => {
        if (successor.exitCode !== null) throw new Error(stderr || `Successor exited ${successor.exitCode}`);
        const waiting = await pool.query(
          `SELECT count(*)::integer AS count FROM pg_stat_activity
           WHERE application_name = $1 AND wait_event_type = 'Lock' AND wait_event = 'relation'`,
          [applicationName]
        );
        return waiting.rows[0].count > 0;
      });
      assert.equal(successor.exitCode, null, stderr);
      const buyStore = createListedBuyStore({
        pool,
        accountId,
        productId: 'rr-test-product',
        pricingOptionId: 'rr-test-cpm',
      });
      const created = await buyStore.create({
        idempotency_key: randomUUID(),
        account: { account_id: accountId },
        brand: { domain: 'rr-test.example' },
        start_time: 'asap',
        end_time: new Date(Date.now() + 86_400_000).toISOString(),
        packages: [{ product_id: 'rr-test-product', pricing_option_id: 'rr-test-cpm', budget: 100 }],
      });
      await incumbent.query('SELECT pg_advisory_unlock(hashtext($1), hashtext($2))', [
        'listed-reporting-seller',
        accountId,
      ]);
      incumbentLocked = false;
      await blocker.query('ROLLBACK');
      blockerOpen = false;
      client = await eventually(async () => {
        if (successor.exitCode !== null) throw new Error(stderr || `Successor exited ${successor.exitCode}`);
        return connect(port);
      });
      const result = await client.callTool({
        name: 'get_media_buys',
        arguments: { account: { account_id: accountId } },
      });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.equal(payload(result).media_buys[0].media_buy_id, created.buy.media_buy_id);
      await client.close();
      client = undefined;
      const holder = await pool.query(
        `SELECT locks.pid FROM pg_locks locks
         JOIN pg_stat_activity activity ON activity.pid = locks.pid
         WHERE locks.locktype = 'advisory' AND locks.granted AND activity.application_name = $1`,
        [applicationName]
      );
      assert.equal(holder.rows.length, 1);
      const terminated = await pool.query('SELECT pg_terminate_backend($1) AS terminated', [holder.rows[0].pid]);
      assert.equal(terminated.rows[0].terminated, true);
      await eventually(() => successor.exitCode !== null || successor.signalCode !== null);
      assert.equal(successor.exitCode, 1, stderr);
      assert.match(stderr, /RR test seller lock session lost/);
      await assert.rejects(connect(port));
    } finally {
      await client?.close().catch(() => {});
      if (incumbentLocked) {
        await incumbent.query('SELECT pg_advisory_unlock(hashtext($1), hashtext($2))', [
          'listed-reporting-seller',
          accountId,
        ]);
      }
      if (blockerOpen) await blocker.query('ROLLBACK');
      incumbent.release();
      blocker.release();
      if (successor && successor.exitCode === null && successor.signalCode === null) {
        successor.kill('SIGTERM');
        await once(successor, 'exit');
      }
      await pool.query('DELETE FROM listed_rr_test_media_buys WHERE account_id = $1', [accountId]);
      await pool.query('DELETE FROM listed_rr_test_installation WHERE account_id = $1 AND buyer_id = $2', [
        accountId,
        buyerId,
      ]);
      await pool.end();
      unlinkSync(keyPath);
    }
  }
);

test(
  'the PostgreSQL runner refuses configured and persisted buys for one seller',
  {
    skip: !localDatabase && 'REPORTING_TEST_DATABASE_URL must name a dedicated localhost adcp_listed_ database',
    timeout: 60_000,
  },
  async () => {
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
    const { createListedBuyStore } =
      await import('../../packages/reporting-storage/examples/listed-reporting-seller/buys.mjs');
    const suffix = randomUUID().slice(0, 8);
    const accountId = `rr-test-mixed-${suffix}`;
    const buyerId = `rr-test-mixed-buyer-${suffix}`;
    const pool = new Pool({ connectionString: databaseUrl });
    const keyPath = join(root, `.context/tmp/listed-mixed-${suffix}.jwk`);
    mkdirSync(join(root, '.context/tmp'), { recursive: true });
    writeFileSync(keyPath, JSON.stringify(generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' })), {
      mode: 0o600,
    });
    const port = await availablePort();
    let contractPort = await availablePort();
    while (contractPort === port) contractPort = await availablePort();
    const activatedAt = new Date(Date.now() - 86_400_000).toISOString();
    let runner;
    let stderr = '';
    try {
      const buyStore = createListedBuyStore({
        pool,
        accountId,
        productId: 'rr-test-product',
        pricingOptionId: 'rr-test-cpm',
      });
      await buyStore.create({
        idempotency_key: randomUUID(),
        account: { account_id: accountId },
        brand: { domain: 'rr-test.example' },
        start_time: 'asap',
        end_time: new Date(Date.now() + 86_400_000).toISOString(),
        packages: [{ product_id: 'rr-test-product', pricing_option_id: 'rr-test-cpm', budget: 100 }],
      });
      runner = spawn(
        process.execPath,
        [join(root, 'packages/reporting-storage/examples/listed-reporting-seller/run.mjs')],
        {
          cwd: root,
          env: {
            ...process.env,
            REPORTING_DATABASE_URL: databaseUrl,
            REPORTING_ACKNOWLEDGE_ISOLATED_DATABASE: 'yes',
            REPORTING_BUYER_TOKEN: 'listed-local-token',
            REPORTING_BUYER_ID: buyerId,
            REPORTING_ACCOUNT_ID: accountId,
            REPORTING_PUBLIC_URL: 'https://listed.example/mcp',
            REPORTING_CONTRACT_ORIGIN: 'https://listed.example',
            REPORTING_SIGNER_KEY_ID: 'listed-local',
            REPORTING_SIGNER_PRIVATE_JWK_PATH: keyPath,
            REPORTING_PUBLISHER_DOMAIN: 'rr-test.example',
            REPORTING_ACTIVATED_AT: activatedAt,
            REPORTING_MEDIA_BUY_ID: `rr-test-configured-buy-${suffix}`,
            REPORTING_PACKAGE_ID: `rr-test-configured-package-${suffix}`,
            REPORTING_BUY_START: new Date(Date.now() - 43_200_000).toISOString(),
            REPORTING_BUY_END: new Date(Date.now() + 86_400_000).toISOString(),
            REPORTING_DAILY_IMPRESSIONS: '10',
            REPORTING_DAILY_SPEND: '1.25',
            REPORTING_ALLOWED_HOSTS: 'localhost,listed.example',
            REPORTING_CYCLE_MS: '60000',
            PORT: String(port),
            REPORTING_CONTRACT_PORT: String(contractPort),
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        }
      );
      runner.stderr.on('data', chunk => {
        stderr += chunk.toString();
      });
      await eventually(() => runner.exitCode !== null || runner.signalCode !== null, 5_000);
      assert.equal(runner.exitCode, 1, stderr);
      assert.match(stderr, /Configured RR test buys cannot share a seller with live or persisted buys/);
    } finally {
      if (runner && runner.exitCode === null && runner.signalCode === null) {
        runner.kill('SIGTERM');
        await once(runner, 'exit');
      }
      await pool.query('DELETE FROM listed_rr_test_media_buys WHERE account_id = $1', [accountId]);
      await pool.query('DELETE FROM listed_rr_test_installation WHERE account_id = $1 AND buyer_id = $2', [
        accountId,
        buyerId,
      ]);
      await pool.end();
      unlinkSync(keyPath);
    }
  }
);
