import { timingSafeEqual } from 'node:crypto';
import { writeSync } from 'node:fs';
import { createServer } from 'node:http';
import { Pool } from 'pg';

import { PostgresStateStore, serve } from '@adcp/sdk/server';
import { postgresStorage } from '@adcp/reporting-storage';

import { createListedReportingSeller } from './seller.mjs';
import { createListedNotifications } from './notifications.mjs';
import { createListedBuyStore } from './buys.mjs';

const required = name => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const databaseUrl = required('REPORTING_DATABASE_URL');
if (required('REPORTING_ACKNOWLEDGE_ISOLATED_DATABASE') !== 'yes') {
  throw new Error('REPORTING_ACKNOWLEDGE_ISOLATED_DATABASE must be yes');
}
const token = required('REPORTING_BUYER_TOKEN');
const buyerId = required('REPORTING_BUYER_ID');
const publicUrl = required('REPORTING_PUBLIC_URL');
const endpoint = new URL(publicUrl);
if (endpoint.protocol !== 'https:' || endpoint.pathname !== '/mcp' || endpoint.search || endpoint.hash) {
  throw new TypeError('REPORTING_PUBLIC_URL must be an HTTPS MCP URL ending in /mcp');
}
const port = Number(process.env.PORT ?? 3000);
const intervalMilliseconds = Number(process.env.REPORTING_CYCLE_MS ?? 60_000);
const contractPort = Number(process.env.REPORTING_CONTRACT_PORT ?? 3001);
if (![port, contractPort].every(value => Number.isSafeInteger(value) && value > 0 && value <= 65_535)) {
  throw new TypeError('Ports must be integers from 1 through 65535');
}
if (port === contractPort) throw new TypeError('The MCP and contract ports must differ');
if (!Number.isSafeInteger(intervalMilliseconds) || intervalMilliseconds <= 0 || intervalMilliseconds > 2_147_483_647) {
  throw new TypeError('The cycle interval must be a positive timer duration');
}
const pool = new Pool({ connectionString: databaseUrl });
const accountId = required('REPORTING_ACCOUNT_ID');
const productId = process.env.REPORTING_PRODUCT_ID ?? 'rr-test-product';
const pricingOptionId = process.env.REPORTING_PRICING_OPTION_ID ?? 'rr-test-cpm';
const buyStore = createListedBuyStore({ pool, accountId, productId, pricingOptionId });
const storage = postgresStorage({ pool, acknowledgeIsolatedDatabase: true, namespace: 'listed-reporting-seller' });
await storage.checkSchema();
const notifications = createListedNotifications({
  pool,
  storage,
  buyerId,
  accountId,
  signerKeyId: required('REPORTING_SIGNER_KEY_ID'),
  signerKeyPath: required('REPORTING_SIGNER_PRIVATE_JWK_PATH'),
});
await notifications.probe();

let leaseReleased = false;
const lease = await pool.connect();
const failOnLeaseLoss = () => {
  if (leaseReleased) return;
  writeSync(2, 'RR test seller lock session lost\n');
  process.exit(1);
};
lease.on('error', failOnLeaseLoss);
lease.on('end', failOnLeaseLoss);
const lock = await lease.query('SELECT pg_try_advisory_lock(hashtext($1), hashtext($2)) AS acquired', [
  'listed-reporting-seller',
  accountId,
]);
if (lock.rows[0]?.acquired !== true) {
  leaseReleased = true;
  lease.release();
  await pool.end();
  throw new Error('The reporting database already has a running test seller');
}
await pool.query(
  "INSERT INTO listed_rr_test_installation (id, account_id, buyer_id) VALUES ('seller', $1, $2) ON CONFLICT DO NOTHING",
  [accountId, buyerId]
);
const installation = await pool.query(
  "SELECT account_id, buyer_id FROM listed_rr_test_installation WHERE id = 'seller'"
);
if (installation.rows[0]?.account_id !== accountId || installation.rows[0]?.buyer_id !== buyerId) {
  await lease.query('SELECT pg_advisory_unlock(hashtext($1), hashtext($2))', ['listed-reporting-seller', accountId]);
  leaseReleased = true;
  lease.release();
  await pool.end();
  throw new Error('The reporting database belongs to another test seller');
}
const buys = await buyStore.list();
const mediaBuyId = process.env.REPORTING_MEDIA_BUY_ID;
const seller = createListedReportingSeller({
  storage,
  notifications: notifications.runtime,
  serverPool: pool,
  stateStore: new PostgresStateStore(pool),
  buyerId,
  accountId,
  buyStore: mediaBuyId ? undefined : buyStore,
  buys,
  productId,
  pricingOptionId,
  publisherDomain: required('REPORTING_PUBLISHER_DOMAIN'),
  mediaBuyId,
  packageId: process.env.REPORTING_PACKAGE_ID,
  activatedAt: required('REPORTING_ACTIVATED_AT'),
  startsAt: process.env.REPORTING_BUY_START,
  endsAt: process.env.REPORTING_BUY_END,
  contractOrigin: required('REPORTING_CONTRACT_ORIGIN'),
  agentUrl: publicUrl,
  impressions: Number(required('REPORTING_DAILY_IMPRESSIONS')),
  spend: required('REPORTING_DAILY_SPEND'),
});

const documents = new Map(seller.contracts.documents.map(document => [document.path, document]));
const contractServer = createServer((request, response) => {
  const document = documents.get(request.url ?? '');
  if (request.method !== 'GET' || !document) {
    response.writeHead(404).end();
    return;
  }
  response
    .writeHead(200, {
      'content-type': document.body.media_type ?? 'application/json',
      'content-length': document.bytes.length,
    })
    .end(document.bytes);
});
contractServer.listen(contractPort);

const server = serve(seller.createServer, {
  port,
  publicUrl,
  ...(process.env.REPORTING_ALLOWED_HOSTS
    ? { allowedHosts: process.env.REPORTING_ALLOWED_HOSTS.split(',').map(value => value.trim()) }
    : {}),
  authenticate: request => {
    const supplied = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '')?.[1] ?? '';
    const expectedBytes = Buffer.from(token);
    const suppliedBytes = Buffer.from(supplied);
    return suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes)
      ? { principal: buyerId }
      : null;
  },
});

let activeCycle = Promise.resolve();
const cycle = () => {
  activeCycle = (async () => {
    const results = await Promise.allSettled([
      seller.service.runCycle({ deploymentWide: true }),
      notifications.recoverOnce({ limit: 10 }),
    ]);
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        process.stderr.write(`RR test ${index === 0 ? 'reporting cycle' : 'notification recovery'} failed\n`);
      }
    }
  })();
  return activeCycle;
};
await cycle();
let timer;
let stopping = false;
const schedule = () => {
  timer = setTimeout(async () => {
    if (stopping) return;
    try {
      await cycle();
    } catch {
      process.stderr.write('RR test cycle failed\n');
    } finally {
      if (!stopping) schedule();
    }
  }, intervalMilliseconds);
};
schedule();

let stopPromise;
const stop = () => {
  if (stopPromise) return stopPromise;
  stopping = true;
  clearTimeout(timer);
  stopPromise = (async () => {
    try {
      const finished = await Promise.allSettled([activeCycle]);
      const closed = await Promise.allSettled([
        new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve()))),
        new Promise((resolve, reject) => contractServer.close(error => (error ? reject(error) : resolve()))),
      ]);
      const failure = [...finished, ...closed].find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    } finally {
      try {
        await lease.query('SELECT pg_advisory_unlock(hashtext($1), hashtext($2))', [
          'listed-reporting-seller',
          accountId,
        ]);
        leaseReleased = true;
      } finally {
        lease.release();
        await pool.end();
      }
    }
  })();
  return stopPromise;
};

process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
