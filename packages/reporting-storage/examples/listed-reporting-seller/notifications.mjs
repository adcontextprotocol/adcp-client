import { readFileSync } from 'node:fs';

import {
  createPersistentNotificationRuntime,
  createPostgresWebhookRuntime,
  principalNotificationSubscriptionStore,
} from '@adcp/sdk/server';
import { createPostgresReportingNotificationAttemptCheckpoint } from '@adcp/reporting-storage/notifications';

export function createListedNotifications({ pool, storage, buyerId, accountId, signerKeyId, signerKeyPath }) {
  const privateKey = JSON.parse(readFileSync(signerKeyPath, 'utf8'));
  const signerKey = {
    keyid: signerKeyId,
    alg: 'ed25519',
    privateKey: {
      ...privateKey,
      kid: signerKeyId,
      alg: 'ed25519',
      adcp_use: 'request-signing',
      key_ops: ['sign'],
    },
  };
  const checkpointDeliveryAttempt = createPostgresReportingNotificationAttemptCheckpoint({
    db: pool,
    namespace: 'listed-reporting-seller',
    tableName: 'listed_rr_notification_activity',
  });
  let webhooks;
  const runtime = createPersistentNotificationRuntime({
    store: principalNotificationSubscriptionStore(storage.principals),
    proofAdapter: { prove: async () => ({ proved: false }) },
    checkpointDeliveryAttempt,
    authorizeDelivery: async input => ({
      authorized:
        input.scope.principalId === buyerId && (input.accountId === undefined || input.accountId === accountId),
    }),
    createEmitter(authorizeAttempt) {
      webhooks = createPostgresWebhookRuntime({
        db: pool,
        publisherScope: 'listed-reporting-seller',
        signerKey,
        deliveries: { tableName: 'listed_rr_webhook_deliveries' },
        outbox: { tableName: 'listed_rr_webhook_outbox' },
        authorizeAttempt,
      });
      return webhooks.emitter;
    },
  });
  return {
    runtime,
    probe: async () => {
      await pool.query('SELECT 1 FROM listed_rr_notification_activity LIMIT 0');
      await webhooks.probe();
    },
    recoverOnce: options => webhooks.recoverOnce(options),
  };
}
