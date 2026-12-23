import { Pool } from 'pg';

import {
  getWebhookDeliveryMigration,
  getWebhookDeliveryRecoveryMigration,
  getAllAdcpMigrations,
} from '@adcp/sdk/server';
import { getReportingNotificationActivityMigration } from '@adcp/reporting-storage/notifications';

const databaseUrl = process.env.REPORTING_DATABASE_URL;
if (!databaseUrl) throw new Error('REPORTING_DATABASE_URL is required');
const pool = new Pool({ connectionString: databaseUrl });
try {
  await pool.query(getWebhookDeliveryMigration({ tableName: 'listed_rr_webhook_deliveries' }));
  await pool.query(getWebhookDeliveryRecoveryMigration({ tableName: 'listed_rr_webhook_outbox' }));
  await pool.query(getReportingNotificationActivityMigration({ tableName: 'listed_rr_notification_activity' }));
  await pool.query(getAllAdcpMigrations({ taskRegistryNamespace: 'listed-reporting-seller' }));
  await pool.query(`CREATE TABLE IF NOT EXISTS listed_rr_test_media_buys (
    media_buy_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_sha256 TEXT NOT NULL,
    buy JSONB NOT NULL,
    response JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (account_id, idempotency_key)
  )`);
  await pool.query(
    'CREATE UNIQUE INDEX IF NOT EXISTS listed_rr_test_media_buys_account_idx ON listed_rr_test_media_buys (account_id)'
  );
  await pool.query(`CREATE TABLE IF NOT EXISTS listed_rr_test_installation (
    id TEXT PRIMARY KEY CHECK (id = 'seller'),
    account_id TEXT NOT NULL,
    buyer_id TEXT NOT NULL
  )`);
} finally {
  await pool.end();
}
