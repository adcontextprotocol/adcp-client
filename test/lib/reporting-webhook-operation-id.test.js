const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { SingleAgentClient, ProtocolClient } = require('../../dist/lib/index.js');

const agent = { id: 'seller', name: 'Seller', agent_uri: 'https://seller.example/mcp', protocol: 'mcp' };
const request = {
  account: { account_id: 'account-1' },
  brand: { domain: 'advertiser.example' },
  start_time: 'asap',
  end_time: '2027-12-31T00:00:00Z',
  packages: [{ product_id: 'product-1', pricing_option_id: 'price-1', budget: 1000 }],
};

for (const version of ['3.1', '3.2', '3.3']) {
  test(`reporting callback and operation ID agree for AdCP ${version}`, async () => {
    const original = ProtocolClient.callTool;
    let sent;
    ProtocolClient.callTool = async (_agent, task, params) => {
      if (task === 'create_media_buy' || task === 'update_media_buy') sent = params;
      return { status: 'completed', media_buy_id: 'buy-1' };
    };
    try {
      const client = new SingleAgentClient(agent, {
        webhookUrlTemplate: 'https://buyer.example/{task_type}/{agent_id}/{operation_id}',
        webhookSecret: 'a-real-secret-of-at-least-32-characters',
        validateFeatures: false,
        validation: { requests: 'strict', responses: 'off' },
      });
      client.ensureEndpointDiscovered = async () => agent;
      client.getCapabilities = async () => ({
        version: 'v3',
        majorVersions: [3],
        supportedVersions: [version === '3.3' ? client.getAdcpVersion() : version],
        protocols: ['media_buy'],
        features: {},
        extensions: [],
        _synthetic: false,
      });
      await client.createMediaBuy(request);
      assert.ok(sent, 'create_media_buy reaches the protocol client');
      const webhook = sent.reporting_webhook;
      assert.match(webhook.operation_id, /^delivery_report_seller_\d{4}-\d{2}$/);
      assert.equal(new URL(webhook.url).pathname.split('/').pop(), webhook.operation_id);
      sent = undefined;
      await client.updateMediaBuy({ account: request.account, media_buy_id: 'buy-1', reporting_webhook: webhook });
      assert.equal(sent.reporting_webhook.operation_id, webhook.operation_id);
      assert.equal(sent.reporting_webhook.url, webhook.url);
    } finally {
      ProtocolClient.callTool = original;
    }
  });
}

test('caller operation ID is used in the callback at a month boundary', async () => {
  const original = ProtocolClient.callTool;
  let sent;
  mock.timers.enable({ apis: ['Date'], now: new Date('2027-02-01T00:00:00.000Z') });
  ProtocolClient.callTool = async (_agent, task, params) => {
    if (task === 'create_media_buy') sent = params;
    return { status: 'completed', media_buy_id: 'buy-1' };
  };
  try {
    const client = new SingleAgentClient(agent, {
      webhookUrlTemplate: 'https://buyer.example/{task_type}/{agent_id}/{operation_id}',
      webhookSecret: 'a-real-secret-of-at-least-32-characters',
      validateFeatures: false,
      validation: { requests: 'strict', responses: 'off' },
    });
    client.ensureEndpointDiscovered = async () => agent;
    client.getCapabilities = async () => ({
      version: 'v3',
      majorVersions: [3],
      supportedVersions: [client.getAdcpVersion()],
      protocols: ['media_buy'],
      features: {},
      extensions: [],
      _synthetic: false,
    });
    const operation_id = 'delivery_report_seller_2027-01';
    await client.createMediaBuy({ ...request, reporting_webhook: { operation_id } });
    assert.equal(sent.reporting_webhook.operation_id, operation_id);
    assert.equal(new URL(sent.reporting_webhook.url).pathname.split('/').pop(), operation_id);
  } finally {
    mock.timers.reset();
    ProtocolClient.callTool = original;
  }
});
