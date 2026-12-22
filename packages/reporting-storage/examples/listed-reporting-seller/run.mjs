import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';

import { PostgresStateStore, serve } from '@adcp/sdk/server';
import { postgresStorage } from '@adcp/reporting-storage';

import { createListedReportingSeller } from './seller.mjs';
import { createListedNotifications } from './notifications.mjs';

const required = name => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const databaseUrl = required('REPORTING_DATABASE_URL');
const token = required('REPORTING_BUYER_TOKEN');
const buyerId = required('REPORTING_BUYER_ID');
const port = Number(process.env.PORT ?? 3000);
const intervalMilliseconds = Number(process.env.REPORTING_CYCLE_MS ?? 60_000);
const contractPort = Number(process.env.REPORTING_CONTRACT_PORT ?? 3001);
if (![port, contractPort, intervalMilliseconds].every(value => Number.isSafeInteger(value) && value > 0)) {
  throw new TypeError('Port and cycle settings must be positive integers');
}
const pool = new Pool({ connectionString: databaseUrl });
const storage = postgresStorage({ pool, acknowledgeIsolatedDatabase: true, namespace: 'listed-reporting-seller' });
await storage.checkSchema();
const notifications = createListedNotifications({
  pool,
  storage,
  buyerId,
  accountId: required('REPORTING_ACCOUNT_ID'),
  signerKeyId: required('REPORTING_SIGNER_KEY_ID'),
  signerKeyPath: required('REPORTING_SIGNER_PRIVATE_JWK_PATH'),
});
await notifications.probe();

const seller = createListedReportingSeller({
  storage,
  notifications: notifications.runtime,
  serverPool: pool,
  stateStore: new PostgresStateStore(pool),
  buyerId,
  accountId: required('REPORTING_ACCOUNT_ID'),
  mediaBuyId: required('REPORTING_MEDIA_BUY_ID'),
  packageId: required('REPORTING_PACKAGE_ID'),
  activatedAt: required('REPORTING_ACTIVATED_AT'),
  startsAt: required('REPORTING_BUY_START'),
  endsAt: required('REPORTING_BUY_END'),
  contractOrigin: required('REPORTING_CONTRACT_ORIGIN'),
  agentUrl: required('REPORTING_PUBLIC_URL'),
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
  publicUrl: required('REPORTING_PUBLIC_URL'),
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

const cycle = () =>
  Promise.all([seller.service.runCycle({ deploymentWide: true }), notifications.recoverOnce({ limit: 10 })]).catch(
    error => {
      process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    }
  );
await cycle();
const timer = setInterval(cycle, intervalMilliseconds);

const stop = async () => {
  clearInterval(timer);
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  await new Promise((resolve, reject) => contractServer.close(error => (error ? reject(error) : resolve())));
  await pool.end();
};

process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
