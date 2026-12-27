const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { ADCP_VERSION, DEFAULT_ADCP_VERSION } = require('@adcp/sdk');
const { serve } = require('@adcp/sdk/server');
const { createReportingTestKit, offerings, reportingTestStart } = require('@adcp/sdk/testing/reporting');
const Ajv = require('ajv');
const Ajv2020 = require('ajv/dist/2020');
const addFormats = require('ajv-formats');

process.env.NODE_ENV = 'test';
const payload = result =>
  result.structuredContent ??
  JSON.parse(result.content.find(item => item.type === 'text' && item.text.startsWith('{')).text);

test('the runnable seller binds public contract documents to its offerings', async () => {
  const { createListedReportingSeller } =
    await import('../../packages/reporting-storage/examples/listed-reporting-seller/seller.mjs');
  const seller = createListedReportingSeller({
    buyerId: 'listed-buyer',
    accountId: 'listed-account',
    mediaBuyId: 'listed-buy',
    packageId: 'listed-package',
    impressions: 10,
    spend: '1.25',
    activatedAt: '2026-12-18T00:00:00.000Z',
    startsAt: '2026-12-19T00:00:00.000Z',
    endsAt: '2027-01-18T00:00:00.000Z',
    contractOrigin: 'https://listed.example',
  });
  const [schema, definition] = seller.contracts.documents;
  for (const document of seller.contracts.documents) {
    assert.equal(createHash('sha256').update(document.bytes).digest('hex'), document.sha256);
    assert.ok(document.uri.startsWith('https://listed.example/reporting/contracts/'));
  }
  assert.equal(definition.body.contract_version, '1.2');
  assert.deepEqual(definition.body.dimensions, ['media_buy_id', 'package_id']);
  // The release the seller speaks by default, and the one its types come from.
  for (const release of new Set([DEFAULT_ADCP_VERSION, ADCP_VERSION])) {
    const schemaRoot = join(__dirname, '../../schemas/cache', release);
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    ajv.addSchema(JSON.parse(readFileSync(join(schemaRoot, 'enums/reporting-custody.json'), 'utf8')));
    const definitionSchema = JSON.parse(
      readFileSync(join(schemaRoot, 'core/reporting-report-definition.json'), 'utf8')
    );
    assert.equal(ajv.validate(definitionSchema, definition.body), true, JSON.stringify(ajv.errors));
  }
  const rowValidator = new Ajv2020({ strict: false, allErrors: true });
  assert.equal(
    rowValidator.validate(schema.body, {
      media_buy_id: 'listed-buy',
      package_id: 'listed-package',
      impressions: 10,
      spend: '1.25',
    }),
    true,
    JSON.stringify(rowValidator.errors)
  );
  assert.equal(seller.contracts.sourceContract.schemaSha256, schema.sha256);
  assert.equal(seller.contracts.sourceContract.reportDefinitionSha256, definition.sha256);
  assert.deepEqual(seller.service.capabilities.offerings.map(offering => offering.supported_finality).sort(), [
    ['official'],
    ['snapshot'],
  ]);
});

test('a configured seller rejects live sales and persisted buys', async () => {
  const { createListedReportingSeller } =
    await import('../../packages/reporting-storage/examples/listed-reporting-seller/seller.mjs');
  const configured = {
    buyerId: 'listed-buyer',
    accountId: 'listed-account',
    mediaBuyId: 'listed-buy',
    packageId: 'listed-package',
    publisherDomain: 'rr-test.example',
    impressions: 10,
    spend: '1.25',
    activatedAt: '2026-12-18T00:00:00.000Z',
    startsAt: '2026-12-19T00:00:00.000Z',
    endsAt: '2027-01-18T00:00:00.000Z',
    contractOrigin: 'https://listed.example',
  };
  assert.throws(
    () => createListedReportingSeller({ ...configured, buyStore: {} }),
    /Configured RR test buys cannot share a seller with live or persisted buys/
  );
  assert.throws(
    () => createListedReportingSeller({ ...configured, buys: [{ media_buy_id: 'persisted-buy' }] }),
    /Configured RR test buys cannot share a seller with live or persisted buys/
  );
  const seller = createListedReportingSeller(configured);
  const server = serve(seller.createServer, {
    port: 0,
    authenticate: request =>
      request.headers.authorization === 'Bearer listed-token' ? { principal: 'listed-buyer' } : null,
  });
  await new Promise(resolve => server.once('listening', resolve));
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`), {
    requestInit: { headers: { Authorization: 'Bearer listed-token' } },
  });
  const client = new Client({ name: 'listed-configured-buyer', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.equal(
      tools.tools.some(tool => tool.name === 'create_media_buy'),
      false
    );
    const result = await client.callTool({ name: 'create_media_buy', arguments: {} });
    assert.equal(result.isError, true);
  } finally {
    await client.close().catch(() => {});
    await new Promise(resolve => server.close(resolve));
  }
});

test('a listed package seller serves source-final revisions over MCP', async () => {
  const start = reportingTestStart(4);
  const at = days => new Date(Date.parse(start) + days * 86_400_000).toISOString();
  const kit = createReportingTestKit({
    start,
    packageReporting: true,
    offerings: [offerings.dailyAnalytics(), offerings.dailyOfficial()],
    accounts: [{ account_id: 'listed-account', timezone: 'UTC', grants: ['listed-buyer'] }],
    buys: [
      {
        media_buy_id: 'listed-buy',
        account_id: 'listed-account',
        confirmed_at: at(0),
        start_time: at(1),
        end_time: at(8),
        packages: [
          {
            package_id: 'listed-package',
            reporting_delivery_offering_ids: ['fixture-daily-snapshot', 'fixture-daily-official'],
          },
        ],
      },
    ],
    reportRows: ({ packageBindings }) =>
      packageBindings.map(({ mediaBuyId, packageId }) => ({
        media_buy_id: mediaBuyId,
        package_id: packageId,
        impressions: 10,
        spend: '1.25',
      })),
  });
  const buyer = kit.buyer('listed-buyer');
  const subscription = finality => ({
    subscription_id: `listed-${finality}`,
    scope: { all_authorized_accounts: true },
    selector: { feed_purpose: 'analytics', period_duration: 'P1D', required_finality: finality },
    reconciliation_mode: 'delivery_only',
  });
  await buyer.reporting.subscribe(subscription('snapshot'));
  await buyer.reporting.subscribe(subscription('official'));
  await kit.clock.advanceTo(at(3));

  const server = serve(kit.seller.createServer, {
    port: 0,
    authenticate: request =>
      request.headers.authorization === 'Bearer listed-token' ? { principal: 'listed-buyer' } : null,
  });
  await new Promise(resolve => server.once('listening', resolve));
  const address = server.address();
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`), {
    requestInit: { headers: { Authorization: 'Bearer listed-token' } },
  });
  const client = new Client({ name: 'listed-reporting-acceptance', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const buys = await client.callTool({
      name: 'get_media_buys',
      arguments: { account: { account_id: 'listed-account' } },
    });
    assert.notEqual(buys.isError, true, JSON.stringify(buys));
    assert.deepEqual(
      payload(buys).media_buys[0].packages.map(item => item.package_id),
      ['listed-package']
    );
    const status = await client.callTool({
      name: 'get_reporting_status',
      arguments: { account: { account_id: 'listed-account' }, view: 'periods' },
    });
    assert.notEqual(status.isError, true);
    const revisions = payload(status).revisions;
    const snapshot = revisions.find(item => item.finality === 'snapshot');
    const official = revisions.find(item => item.finality === 'official');
    assert.ok(snapshot);
    assert.equal(official.finality_basis, 'source_final');
    assert.deepEqual(official.coverage.covered_package_ids, ['listed-package']);
    const delivery = await client.callTool({
      name: 'get_media_buy_delivery',
      arguments: { account: { account_id: 'listed-account' }, reporting_revision_id: official.reporting_revision_id },
    });
    assert.notEqual(delivery.isError, true, JSON.stringify(delivery));
    assert.equal(payload(delivery).reporting_revision.reporting_revision_id, official.reporting_revision_id);
    assert.equal(payload(delivery).reporting_revision.finality, 'official');
    assert.equal(
      payload(delivery).reporting_revision_binding.control_totals.find(total => total.name === 'spend').unit,
      'USD'
    );
    assert.match(payload(delivery).reporting_revision_binding.content_sha256, /^[a-f0-9]{64}$/);
  } finally {
    await client.close().catch(() => {});
    await new Promise(resolve => server.close(resolve));
  }
});
