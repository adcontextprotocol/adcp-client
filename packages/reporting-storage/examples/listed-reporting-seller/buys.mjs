import { randomUUID } from 'node:crypto';

import { AdcpError, hashPayload } from '@adcp/sdk/server';

const reject = (message, field) => {
  throw new AdcpError('INVALID_REQUEST', { message, field, recovery: 'correctable' });
};

export function createListedBuyStore({ pool, accountId, productId, pricingOptionId, now = () => new Date() }) {
  const query = async (statement, values) => {
    try {
      return await pool.query(statement, values);
    } catch (cause) {
      throw new Error('RR test buy storage unavailable', { cause });
    }
  };
  return {
    async list() {
      const result = await query(
        'SELECT buy FROM listed_rr_test_media_buys WHERE account_id = $1 ORDER BY created_at, media_buy_id',
        [accountId]
      );
      return result.rows.map(row => row.buy);
    },
    async create(request) {
      if (request.account?.account_id !== accountId) reject('The test seller account is required', 'account');
      if (!request.idempotency_key) reject('An idempotency key is required', 'idempotency_key');
      const requestSha256 = hashPayload(request);
      const previous = await query(
        'SELECT buy, response, request_sha256 FROM listed_rr_test_media_buys WHERE account_id = $1 AND idempotency_key = $2',
        [accountId, request.idempotency_key]
      );
      if (previous.rows[0]) {
        if (previous.rows[0].request_sha256 !== requestSha256) {
          throw new AdcpError('IDEMPOTENCY_CONFLICT', {
            message: 'The idempotency key belongs to another RR test buy request',
            field: 'idempotency_key',
            recovery: 'correctable',
          });
        }
        return { buy: previous.rows[0].buy, response: previous.rows[0].response };
      }
      if (!Array.isArray(request.packages) || request.packages.length !== 1) {
        reject('Exactly one RR test package is required', 'packages');
      }
      const [packageRequest] = request.packages;
      if (packageRequest.product_id !== productId) reject('Unknown RR test product', 'packages[0].product_id');
      if (packageRequest.pricing_option_id !== pricingOptionId) {
        reject('Unknown RR test pricing option', 'packages[0].pricing_option_id');
      }
      const confirmed = now();
      const start = request.start_time === 'asap' ? confirmed : new Date(request.start_time);
      const end = new Date(request.end_time);
      if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start || end <= confirmed) {
        reject('The RR test flight must have an end after its start', 'end_time');
      }
      const mediaBuyId = `rr-test-buy-${randomUUID()}`;
      const packageId = `rr-test-package-${randomUUID()}`;
      const totalBudget = request.total_budget?.amount ?? packageRequest.budget;
      if (
        !Number.isFinite(totalBudget) ||
        totalBudget <= 0 ||
        !Number.isFinite(packageRequest.budget) ||
        packageRequest.budget !== totalBudget ||
        (request.total_budget?.currency && request.total_budget.currency !== 'USD')
      ) {
        reject('The RR test buy requires a positive USD budget', 'total_budget');
      }
      const buy = {
        media_buy_id: mediaBuyId,
        account_id: accountId,
        confirmed_at: confirmed.toISOString(),
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        total_budget: totalBudget,
        packages: [
          {
            package_id: packageId,
            budget: packageRequest.budget ?? totalBudget,
            ...(packageRequest.buyer_ref ? { buyer_ref: packageRequest.buyer_ref } : {}),
            reporting_delivery_offering_ids: ['fixture-daily-snapshot', 'fixture-daily-official'],
          },
        ],
      };
      const response = {
        media_buy_id: mediaBuyId,
        confirmed_at: buy.confirmed_at,
        revision: 1,
        media_buy_status: start > confirmed ? 'pending_start' : 'active',
        currency: 'USD',
        total_budget: totalBudget,
        packages: [
          {
            package_id: packageId,
            product_id: productId,
            pricing_option_id: pricingOptionId,
            budget: packageRequest.budget ?? totalBudget,
            ...(packageRequest.buyer_ref ? { buyer_ref: packageRequest.buyer_ref } : {}),
          },
        ],
      };
      const inserted = await query(
        `INSERT INTO listed_rr_test_media_buys
           (media_buy_id, account_id, idempotency_key, request_sha256, buy, response)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
         ON CONFLICT DO NOTHING
         RETURNING buy, response, request_sha256`,
        [mediaBuyId, accountId, request.idempotency_key, requestSha256, JSON.stringify(buy), JSON.stringify(response)]
      );
      const stored =
        inserted.rows[0] ??
        (
          await query(
            'SELECT buy, response, request_sha256 FROM listed_rr_test_media_buys WHERE account_id = $1 AND idempotency_key = $2',
            [accountId, request.idempotency_key]
          )
        ).rows[0];
      if (!stored) reject('The RR test account already has its one permitted buy', 'account');
      if (stored.request_sha256 !== requestSha256) {
        throw new AdcpError('IDEMPOTENCY_CONFLICT', {
          message: 'The idempotency key belongs to another RR test buy request',
          field: 'idempotency_key',
          recovery: 'correctable',
        });
      }
      return { buy: stored.buy, response: stored.response };
    },
  };
}
