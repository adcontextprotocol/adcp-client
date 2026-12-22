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
} finally {
  await pool.end();
}
