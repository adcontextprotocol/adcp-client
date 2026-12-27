const { test } = require('node:test');
const assert = require('node:assert/strict');
const schemas = [require('@adcp/sdk/schemas'), require('@adcp/sdk/schemas/browser')];
const { validateResponse } = require('../../dist/lib/validation/schema-validator');

const installment_ref = {
  installment_id: 'e1',
  collection_ref: { publisher_domain: 'example.com', collection_id: 'show' },
};
const publication = {
  published_at: '2026-12-01T00:00:00Z',
  posts: [{ asset_type: 'published_post', post_url: 'https://example.com/p' }],
};

function check(row, expected) {
  const response = {
    status: 'completed',
    reporting_period: { start: '2026-12-01T00:00:00Z', end: '2026-12-02T00:00:00Z' },
    media_buy_deliveries: [
      {
        media_buy_id: 'm',
        status: 'active',
        totals: { spend: 0, impressions: 0 },
        by_package: [
          {
            package_id: 'p',
            spend: 0,
            pricing_model: 'cpm',
            rate: 2,
            currency: 'USD',
            by_installment: [row],
            by_installment_truncated: false,
            by_installment_sorted_by: 'spend',
            by_installment_sort_direction: 'desc',
          },
        ],
      },
    ],
  };
  assert.equal(validateResponse('get_media_buy_delivery', response, '3.3').valid, expected);
  for (const { InstallmentDeliveryMetricsSchema, GetMediaBuyDeliveryResponseSchema } of schemas) {
    assert.equal(InstallmentDeliveryMetricsSchema.safeParse(row).success, expected);
    assert.equal(GetMediaBuyDeliveryResponseSchema.safeParse(response).success, expected);
  }
}

test('installment spend is required and can be zero', () => {
  check({ installment_ref, spend: 0 }, true);
  check({ installment_ref }, false);
});
test('publication evidence is allowed for published or unspecified status', () => {
  check({ installment_ref, spend: 0, installment_status: 'published', publication }, true);
  check({ installment_ref, spend: 0, publication }, true);
});
for (const installment_status of ['scheduled', 'tentative', 'postponed', 'cancelled', 'live']) {
  test(`publication is disallowed on a ${installment_status} installment`, () => {
    check({ installment_ref, spend: 0, installment_status }, true);
    check({ installment_ref, spend: 0, installment_status, publication }, false);
  });
}
