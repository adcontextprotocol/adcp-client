const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

process.env.NODE_ENV = 'test';

const {
  REPORTING_MANAGED_DELIVERY_COMPOSITION_V1,
  ReportingConfigurationImmutableError,
  createReliableReportingService,
  isReportingConfigurationImmutableError,
  runReliableReportingServiceConformanceV1,
} = require('../../dist/lib/reporting/service/index.js');
const {
  createReportingSubscriptionEngineV1,
  reportingConfigurationCapabilitiesV1,
} = require('../../dist/lib/reporting/advanced/index.js');
const {
  createInlineReportingSourceExecutor,
  redactedReportingSourceOfferingV1,
  redactedReportingSourceRequestV1,
  reportingSourceCapabilitiesV1,
  reportingScheduleOriginV1,
} = require('../../dist/lib/reporting/source/index.js');
const { createAdcpServerFromPlatform } = require('../../dist/lib/server/decisioning/runtime/from-platform.js');
const { getValidator } = require('../../dist/lib/validation/schema-loader.js');
const { createReportingStatusHandler } = require('../../dist/lib/reporting/ledger/index.js');
const { MemoryLedgerStore } = require('../helpers/memory-reporting-ledger-store.js');
const { createTestPrincipalLifecycle } = require('../helpers/principal-runtime.js');
const { canonicalize } = require('../../dist/lib/utils/jcs.js');
const { createHash } = require('node:crypto');

// Internal test harness (see src/lib/reporting/source/inline.ts). It is reached
// by deep-importing the module: it is deliberately absent from the source
// barrel, from src/lib/index.ts and from every package entry point, and every
// value it carries is clamped with Math.min against the shipped constant, so it
// can only tighten a budget. These regressions drive the same capacity
// arithmetic at kilobyte scale instead of staging hundreds of megabytes per
// assertion, which is what put this file over the 60s CI file limit. The byte
// ceilings keep the shipped object:scope:total ratio of 2:1:8, divided by 1024.
const {
  createInlineReportingSourceExecutorForTestsV1,
  inlineStagingCapacitiesForTestsV1,
} = require('../../dist/lib/reporting/source/inline.js');
const SMALL_STAGING_BYTES = { object: 64 * 1024, total: 256 * 1024, scope: 32 * 1024 };
const tightExecutor = (fetchSlice, offering, options = {}, capacities = {}, observer = undefined) =>
  createInlineReportingSourceExecutorForTestsV1(
    fetchSlice,
    offering,
    options,
    { ...SMALL_STAGING_BYTES, ...capacities },
    observer
  );

function deferred() {
  let resolve;
  const promise = new Promise(ready => {
    resolve = ready;
  });
  return { promise, resolve };
}

function deliveryOffering() {
  const source = redactedReportingSourceOfferingV1;
  return {
    offering_id: source.offeringId,
    feed_purpose: 'analytics',
    report_definition_id: source.contract.report_definition_id,
    report_definition_uri: source.contract.reportDefinitionUri,
    report_definition_sha256: source.contract.reportDefinitionSha256,
    reporting_profile: {
      id: source.contract.reportingProfile,
      version: source.contract.schemaVersion,
      schema_uri: source.contract.schemaUri,
      schema_sha256: source.contract.schemaSha256,
      schema_dialect: source.contract.schemaDialect,
      schema_ref_policy: source.contract.schemaRefPolicy,
      grain: source.grain,
      primary_keys: ['media_buy_id'],
    },
    schedule: {
      period_duration: 'P1D',
      alignment: 'source_timezone',
      period_timezone_policy: 'fixed',
      period_timezone: 'UTC',
      delivery_sla: 'PT0S',
    },
    supported_finality: ['snapshot'],
    reconciliation_mode: 'delivery_only',
  };
}

function adapter(calls = []) {
  const sourceOffering = structuredClone(redactedReportingSourceOfferingV1);
  // The shared fixture declares a PT6H worst case while the delivery offering
  // below advertises PT0S. Make the fixture internally truthful so the SLA
  // feasibility gate has a consistent baseline to work from.
  sourceOffering.cadence = {
    ...sourceOffering.cadence,
    expectedAvailabilityLag: 'PT0S',
    worstCaseAvailabilityLag: 'PT0S',
  };
  return {
    sourceOffering,
    deliveryOffering: deliveryOffering(),
    fetchSlice: (request, context) => {
      calls.push({ request: structuredClone(request), sourceScope: structuredClone(context.sourceScope) });
      const start = request.start_time ?? request.start_date;
      const end = request.end_time ?? request.end_date;
      return {
        reporting_period: { start, end },
        currency: context.sourceSettings.currency,
        reporting_rows: [],
      };
    },
  };
}

function configuration(overrides = {}) {
  const request = redactedReportingSourceRequestV1();
  const { currency: _currency, ...sourceSettings } = request.sourceSettings;
  return {
    delivery_config_id: 'delivery-config',
    delivery_config_version: 1,
    offeringId: redactedReportingSourceOfferingV1.offeringId,
    report_definition_id: redactedReportingSourceOfferingV1.contract.report_definition_id,
    feedPurpose: 'analytics',
    requiredFinality: 'snapshot',
    requestedMetrics: request.requestedMetrics,
    requestedDimensions: request.requestedDimensions,
    schedule: {
      anchor: '2026-09-01T00:00:00.000Z',
      periodMilliseconds: 86_400_000,
      deliverySlaMilliseconds: 0,
      recoveryWindowMilliseconds: 86_400_000,
    },
    sourceSettings,
    expectedCurrency: 'USD',
    expectedSourceTimezone: 'UTC',
    ...overrides,
  };
}

/** Only this account's own media buy; naming another account's ID is not authorized. */
function authorizedConstituent(accountId) {
  const [template] = redactedReportingSourceRequestV1().coverage.constituents;
  const mediaBuyId = `media-buy-${accountId}`;
  return {
    ...structuredClone(template),
    constituentId: `constituent-${accountId}`,
    mediaBuyId,
    productBinding: { ...structuredClone(template.productBinding), mediaBuyId },
  };
}

/** A fixture whose offering and resolver agree on one non-UTC source timezone. */
function zonedFixture(
  timezone,
  {
    alignment = 'source_timezone',
    periodDuration = 'P1D',
    minimumWindow,
    periodTimezone,
    accountResolved,
    retentionDays,
    evictSettled,
    windowFetch,
  } = {}
) {
  const zoned = adapter();
  if (retentionDays !== undefined) zoned.sourceOffering.retentionDays = retentionDays;
  if (evictSettled) zoned.inlineReplayRetention = { evictSettled: true };
  // `account_resolved` leaves the zone unknown until the account is resolved,
  // so the construction-time gate cannot see it and install-time validation is
  // what runs. Pinning it instead makes construction the decisive gate.
  zoned.sourceOffering.sourceTimezone = accountResolved
    ? { ...zoned.sourceOffering.sourceTimezone, ianaTimezone: undefined }
    : { ...zoned.sourceOffering.sourceTimezone, ianaTimezone: timezone };
  if (accountResolved) delete zoned.sourceOffering.sourceTimezone.ianaTimezone;
  if (minimumWindow) {
    zoned.sourceOffering.windowing = { ...zoned.sourceOffering.windowing, minimumWindow };
  }
  if (/^PT/.test(periodDuration) && periodDuration !== 'PT24H') {
    zoned.sourceOffering.cadence = { ...zoned.sourceOffering.cadence, fastestSafeCadence: periodDuration };
  }
  const { period_timezone_policy, period_timezone, ...base } = zoned.deliveryOffering.schedule;
  zoned.deliveryOffering.schedule =
    alignment === 'utc'
      ? { ...base, alignment, period_duration: periodDuration }
      : accountResolved
        ? { ...base, alignment, period_duration: periodDuration, period_timezone_policy: 'account_resolved' }
        : {
            ...base,
            alignment,
            period_duration: periodDuration,
            period_timezone_policy: 'fixed',
            period_timezone: periodTimezone ?? timezone,
          };
  if (windowFetch) {
    zoned.executor = createInlineReportingSourceExecutor(zoned.fetchSlice, zoned.sourceOffering, {
      replayRetention: zoned.inlineReplayRetention,
      windowDeliveryFetch: zoned.fetchSlice,
    });
    delete zoned.fetchSlice;
  }
  return serviceFixture({
    adapters: { fixture: zoned },
    resolveSource: account => ({
      adapterId: 'fixture',
      sourceScope: { network_id: `network-${account.id}` },
      sourceTimezone: timezone,
    }),
  });
}

/** The first protocol period boundary at/after `isoInstant` for a zone. */
function protocolBoundaryAfter(timezone, isoInstant) {
  const origin = reportingScheduleOriginV1('source_timezone', timezone);
  const target = Date.parse(isoInstant);
  const ordinal = Math.ceil((target - origin) / 86_400_000);
  return new Date(origin + ordinal * 86_400_000).toISOString();
}

function serviceFixture(overrides = {}) {
  const store = new MemoryLedgerStore();
  const currencies = new Map([
    ['account-a', 'USD'],
    ['account-b', 'EUR'],
  ]);
  const reportingAdapter = adapter();
  const service = createReliableReportingService({
    store,
    adapters: { fixture: reportingAdapter },
    contact: { name: 'Reporting operations', email: 'reporting@example.com' },
    automatedRecoveryWindowSeconds: 86_400,
    statusRetentionDays: redactedReportingSourceOfferingV1.retentionDays,
    resolveSource: account => ({
      adapterId: 'fixture',
      sourceScope: { network_id: `network-${account.id}` },
      sourceTimezone: 'UTC',
    }),
    resolveCurrency: account => currencies.get(account.id),
    resolveCoverage: account => ({ constituents: [authorizedConstituent(account.id)] }),
    ...overrides,
  });
  return { service, store, currencies, reportingAdapter };
}

describe('ReliableReportingService', () => {
  test('installs and exactly replays a generation through a caller transaction port', async () => {
    const resolutions = [];
    const { service, store } = serviceFixture({
      resolveSource: () => {
        throw new Error('startup source resolver');
      },
      resolveCurrency: () => {
        throw new Error('startup currency resolver');
      },
      resolveCoverage: () => {
        throw new Error('startup coverage resolver');
      },
    });
    const authority = {
      resolveSource: (account, resolvedConfiguration) => {
        resolutions.push(`source:${account.id}`);
        resolvedConfiguration.schedule.recoveryWindowMilliseconds = 1;
        return {
          adapterId: 'fixture',
          sourceScope: { network_id: `network-${account.id}` },
          sourceTimezone: 'UTC',
        };
      },
      resolveCurrency: (account, resolvedConfiguration) => {
        resolutions.push(`currency:${account.id}`);
        assert.equal(resolvedConfiguration.schedule.recoveryWindowMilliseconds, 86_400_000);
        return 'USD';
      },
      resolveCoverage: (account, resolvedConfiguration) => {
        resolutions.push(`coverage:${account.id}`);
        assert.equal(resolvedConfiguration.schedule.recoveryWindowMilliseconds, 86_400_000);
        return { constituents: [authorizedConstituent(account.id)] };
      },
    };
    store.listConfigurations = async () => {
      throw new Error('bound store read');
    };
    store.putConfiguration = async () => {
      throw new Error('bound store write');
    };
    const records = [];
    const writes = [];
    const authorization = { accountId: 'account-a', projectionId: 'projection', fenceRevision: 'revision' };
    const port = {
      async listConfigurations(accountId) {
        assert.equal(accountId, 'account-a');
        return structuredClone(records);
      },
      async putConfiguration(candidate, receivedAuthorization) {
        assert.deepEqual(receivedAuthorization, authorization);
        writes.push(structuredClone(candidate));
        const record = { data: structuredClone(candidate) };
        records.push(record);
        return { inserted: true, record: structuredClone(record) };
      },
    };
    const context = { account: { id: 'account-a', ctx_metadata: {} } };
    const installed = await service.installConfigurationInCallerTransaction(
      configuration(),
      context,
      authority,
      port,
      authorization
    );
    assert.match(installed.configurationId, /^rcfg_/);
    assert.equal(typeof installed.installedAt, 'string');
    assert.match(installed.semanticFingerprint, /^sha256:/);
    assert.equal(typeof installed.calendarRules?.tzdbVersion, 'string');
    assert.equal(installed.sourceSettings.currency, 'USD');
    assert.equal(installed.schedule.recoveryWindowMilliseconds, 86_400_000);
    assert.deepEqual(installed.mediaBuyIds, ['media-buy-account-a']);
    const replay = await service.installConfigurationInCallerTransaction(
      configuration(),
      context,
      authority,
      port,
      authorization
    );
    assert.deepEqual(replay, installed);
    assert.equal(writes.length, 1);
    assert.deepEqual(resolutions, [
      'source:account-a',
      'currency:account-a',
      'coverage:account-a',
      'source:account-a',
      'currency:account-a',
      'coverage:account-a',
    ]);
    await assert.rejects(
      service.installConfigurationInCallerTransaction(
        configuration({ requestedMetrics: ['impressions'] }),
        context,
        authority,
        port,
        authorization
      ),
      ReportingConfigurationImmutableError
    );
    assert.equal(writes.length, 1);
  });

  test('caller authority failures wait for transaction resolver quiescence', async () => {
    for (const failureMode of ['synchronous', 'asynchronous']) {
      const { service } = serviceFixture({
        resolveSource: () => {
          throw new Error('startup source resolver');
        },
        resolveCurrency: () => {
          throw new Error('startup currency resolver');
        },
        resolveCoverage: () => {
          throw new Error('startup coverage resolver');
        },
      });
      const sourceEntered = deferred();
      const releaseSource = deferred();
      const events = [];
      const expected = new Error(`${failureMode} currency failure`);
      const authority = {
        async resolveSource(account) {
          events.push('source:first-read');
          sourceEntered.resolve();
          await releaseSource.promise;
          events.push('source:second-read');
          return {
            adapterId: 'fixture',
            sourceScope: { network_id: `network-${account.id}` },
            sourceTimezone: 'UTC',
          };
        },
        resolveCurrency:
          failureMode === 'synchronous'
            ? () => {
                events.push('currency:failed');
                throw expected;
              }
            : async () => {
                events.push('currency:failed');
                await Promise.resolve();
                throw expected;
              },
        resolveCoverage() {
          events.push('coverage:called');
          return { constituents: [authorizedConstituent('account-a')] };
        },
      };
      const port = {
        listConfigurations: async () => [],
        putConfiguration: async () => {
          throw new Error('caller configuration write');
        },
      };
      const installing = service.installConfigurationInCallerTransaction(
        configuration(),
        { account: { id: 'account-a', ctx_metadata: {} } },
        authority,
        port,
        { accountId: 'account-a', projectionId: 'projection', fenceRevision: 'revision' }
      );
      await sourceEntered.promise;
      assert.deepEqual(events, ['source:first-read']);
      releaseSource.resolve();
      await assert.rejects(installing, error => error === expected);
      assert.deepEqual(events, ['source:first-read', 'source:second-read', 'currency:failed']);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(events, ['source:first-read', 'source:second-read', 'currency:failed']);
    }
  });

  test('rejects generated caller lineage and history context before authority resolution', async () => {
    const { service } = serviceFixture({
      resolveSource: () => {
        throw new Error('startup source resolver');
      },
      resolveCurrency: () => {
        throw new Error('startup currency resolver');
      },
      resolveCoverage: () => {
        throw new Error('startup coverage resolver');
      },
    });
    const authority = {
      resolveSource: () => {
        throw new Error('transaction source resolver');
      },
      resolveCurrency: () => {
        throw new Error('transaction currency resolver');
      },
      resolveCoverage: () => {
        throw new Error('transaction coverage resolver');
      },
    };
    const port = {
      listConfigurations: async () => {
        throw new Error('caller configuration read');
      },
      putConfiguration: async () => {
        throw new Error('caller configuration write');
      },
    };
    const authorization = { accountId: 'account-a', projectionId: 'projection', fenceRevision: 'revision' };
    const context = { account: { id: 'account-a', ctx_metadata: {} } };
    const intervalSchedule = {
      ...configuration().schedule,
      anchor: '2026-03-08T06:55:00.000Z',
      periodMilliseconds: 300_000,
    };
    for (const [field, input] of [
      ['configurationId', { ...configuration(), configurationId: 'caller-id' }],
      ['installedAt', { ...configuration({ schedule: intervalSchedule }), installedAt: '2026-03-08T06:55:00.000Z' }],
      ['semanticFingerprint', { ...configuration({ schedule: intervalSchedule }), semanticFingerprint: 'caller' }],
      [
        'calendarRules',
        {
          ...configuration(),
          calendarRules: {
            canonicalTimezone: 'America/New_York',
            tzdbVersion: 'caller',
            icuVersion: 'caller',
            firstOwnedOrdinal: 0,
            firstOwnedBoundary: '2026-03-08T05:00:00.000Z',
          },
        },
      ],
    ]) {
      await assert.rejects(
        service.installConfigurationInCallerTransaction(input, context, authority, port, authorization),
        new RegExp(`trusted lineage field ${field}`)
      );
    }
    await assert.rejects(
      service.installConfigurationInCallerTransaction(
        configuration(),
        { ...context, historyStart: '2026-03-08T05:00:00.000Z' },
        authority,
        port,
        authorization
      ),
      /cannot install reporting history ownership/
    );
  });

  test('runs only matching installed sub-day definitions', async () => {
    const calls = [];
    const reportingAdapter = adapter(calls);
    const { service, store } = serviceFixture({ adapters: { fixture: reportingAdapter } });
    const subday = await service.installConfiguration(configuration(), {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    const {
      configurationId: _configurationId,
      installedAt: _installedAt,
      semanticFingerprint: _semanticFingerprint,
      calendarRules: _calendarRules,
      historyStart: _historyStart,
      historyStartOrdinal: _historyStartOrdinal,
      subscription: _subscription,
      owedSet: _owedSet,
      ...installedInput
    } = store.configurations.get(subday.configurationId);
    const daily = await service.producer.installConfiguration({
      ...installedInput,
      delivery_config_id: 'daily-config',
      report_definition_id: 'delivery-daily-v1',
      schedule: {
        anchor: '2026-01-01T00:00:00.000Z',
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
    });
    Object.assign(store.configurations.get(subday.configurationId), {
      installedAt: '2026-01-01T00:00:00.000Z',
      schedule: {
        anchor: '2026-01-01T00:00:00.000Z',
        periodMilliseconds: 300_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
    });
    store.configurations.get(daily.configurationId).installedAt = '2026-01-01T00:00:00.000Z';

    const skipped = await service.runLatestClosedSubdayPeriods({
      now: new Date('2026-01-01T00:05:01.000Z'),
      accountId: 'account-a',
      definitionIds: ['another-definition'],
    });
    assert.equal(skipped.planned, 0);
    const result = await service.runLatestClosedSubdayPeriods({
      now: new Date('2026-01-01T00:05:01.000Z'),
      accountId: 'account-a',
      definitionIds: [subday.report_definition_id],
    });
    assert.equal(result.planned, 2);
    assert.equal(result.claimed, 1);
    assert.equal(
      (await store.listObligations()).every(value => value.configurationId === subday.configurationId),
      true
    );
  });

  test('isolates a latest-period failure to its configuration', async () => {
    const { service, store } = serviceFixture();
    const failing = await service.installConfiguration(configuration({ delivery_config_id: 'failing-config' }), {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    const succeeding = await service.installConfiguration(configuration({ delivery_config_id: 'succeeding-config' }), {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    for (const installed of [failing, succeeding]) {
      Object.assign(store.configurations.get(installed.configurationId), {
        installedAt: '2026-01-01T00:00:00.000Z',
        schedule: {
          anchor: '2026-01-01T00:00:00.000Z',
          periodMilliseconds: 300_000,
          deliverySlaMilliseconds: 0,
          recoveryWindowMilliseconds: 86_400_000,
        },
      });
    }
    const expected = new Error('configuration unavailable');
    const attempted = [];
    service.producer.runLatestClosedPeriod = async input => {
      attempted.push(input.configurationId);
      if (input.configurationId === failing.configurationId) throw expected;
      return {
        planned: 1,
        claimed: 1,
        revisionsCommitted: 1,
        notReady: 0,
        failed: 0,
        reconcilesDeferred: 0,
      };
    };

    const result = await service.runLatestClosedSubdayPeriods({
      now: new Date('2026-01-01T00:05:01.000Z'),
      accountId: 'account-a',
    });

    assert.equal(result.planned, 1);
    assert.equal(result.claimed, 1);
    assert.equal(result.failed, 1);
    assert.deepEqual(result.configurationFailures, [{ configurationId: failing.configurationId, error: expected }]);
    assert.deepEqual(attempted, [failing.configurationId, succeeding.configurationId]);
  });

  test('shares the latest period lease with a concurrent runCycle', async () => {
    let sourceEntered;
    const entered = new Promise(resolve => {
      sourceEntered = resolve;
    });
    let releaseSource;
    const release = new Promise(resolve => {
      releaseSource = resolve;
    });
    const reportingAdapter = adapter();
    reportingAdapter.executor = {
      capabilities: reportingSourceCapabilitiesV1([reportingAdapter.sourceOffering]),
      async execute() {
        sourceEntered();
        await release;
        return { ok: false, error: { code: 'NOT_READY', retry: 'retryable', message: 'pending observation' } };
      },
      async read() {
        throw new Error('no manifest object');
      },
    };
    delete reportingAdapter.fetchSlice;
    const { service, store } = serviceFixture({ adapters: { fixture: reportingAdapter } });
    const installed = await service.installConfiguration(configuration(), {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    Object.assign(store.configurations.get(installed.configurationId), {
      installedAt: '2026-01-01T00:00:00.000Z',
      schedule: {
        anchor: '2026-01-01T00:00:00.000Z',
        periodMilliseconds: 300_000,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: 86_400_000,
      },
    });
    const now = new Date('2026-01-01T00:05:01.000Z');
    const latest = service.runLatestClosedSubdayPeriods({ now, accountId: 'account-a' });
    await entered;
    const cycle = await service.runCycle({
      accountId: 'account-a',
      now,
      maxObligations: 1,
      maxWorkerIterations: 1,
    });
    assert.equal(cycle.claimed, 0);
    releaseSource();
    const result = await latest;
    assert.equal(result.claimed, 1);
    assert.equal(result.notReady, 1);
  });

  test('serves an installed contract after the advertised contract changes', async () => {
    const installedAdapter = adapter();
    const { service: installing, store } = serviceFixture({ adapters: { fixture: installedAdapter } });
    const installed = await installing.installConfiguration(configuration(), {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    const now = new Date();
    const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const anchor = new Date(boundary - 86_400_000).toISOString();
    store.configurations.get(installed.configurationId).schedule.anchor = anchor;
    store.configurations.get(installed.configurationId).installedAt = anchor;

    const calls = [];
    const currentAdapter = adapter(calls);
    currentAdapter.sourceOffering.contract.reportDefinitionUri =
      'https://contracts.example/reporting/delivery-daily-v2';
    currentAdapter.sourceOffering.contract.reportDefinitionSha256 = 'd'.repeat(64);
    currentAdapter.deliveryOffering.report_definition_uri = currentAdapter.sourceOffering.contract.reportDefinitionUri;
    currentAdapter.deliveryOffering.report_definition_sha256 =
      currentAdapter.sourceOffering.contract.reportDefinitionSha256;
    currentAdapter.installedOfferings = [installedAdapter.sourceOffering];
    currentAdapter.executor = createInlineReportingSourceExecutor(
      currentAdapter.fetchSlice,
      currentAdapter.sourceOffering,
      {
        installedOfferings: currentAdapter.installedOfferings,
      }
    );
    delete currentAdapter.fetchSlice;
    const { service: serving } = serviceFixture({
      store,
      adapters: { fixture: currentAdapter },
    });
    const cycle = await serving.runCycle({ accountId: 'account-a', maxObligations: 1, maxWorkerIterations: 1 });
    assert.equal(calls.length, 1, JSON.stringify(cycle));
    assert.equal(store.revisions.size, 1);
    const [obligation] = await store.listObligations();
    const [revision] = await store.listRevisions(obligation.reporting_obligation_id);
    assert.equal(
      revision.wireRevision.report_definition_sha256,
      installedAdapter.sourceOffering.contract.reportDefinitionSha256
    );
    assert.deepEqual(
      serving.capabilities.offerings.map(offering => offering.report_definition_sha256),
      [currentAdapter.sourceOffering.contract.reportDefinitionSha256]
    );
  });

  test('installs and executes per-buy products from trusted host-attested coverage', async () => {
    const calls = [];
    const reportingAdapter = adapter(calls);
    reportingAdapter.sourceOffering.applicability = {
      constituentKinds: ['media_buy'],
      productIds: [],
      products: { kind: 'host_attested' },
    };
    const originalOffering = structuredClone(reportingAdapter.sourceOffering);
    const products = ['per_buy_awareness_buy1__product_a', 'per_buy_awareness_buy1__product_b'];
    const { service, store } = serviceFixture({
      adapters: { fixture: reportingAdapter },
      resolveCoverage: account => ({
        constituents: products.map(productId => {
          const constituent = authorizedConstituent(account.id);
          return {
            ...constituent,
            constituentId: `constituent-${account.id}-${productId}`,
            productId,
            productBinding: {
              ...constituent.productBinding,
              bindingId: `binding-${productId}`,
              bindingSha256: createHash('sha256').update(productId).digest('hex'),
              productId,
            },
          };
        }),
      }),
    });
    const context = { account: { id: 'account-a', ctx_metadata: {} } };
    const installed = await service.installConfiguration(configuration(), context);
    assert.deepEqual(
      installed.constituents.map(value => value.productId),
      products
    );
    assert.equal(new Set(installed.constituents.map(value => value.constituentId)).size, 2);
    assert.deepEqual(installed.mediaBuyIds, ['media-buy-account-a']);
    await service.installConfiguration(configuration({ expectedCurrency: 'EUR' }), {
      account: { id: 'account-b', ctx_metadata: {} },
    });

    const now = new Date();
    const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const anchor = new Date(boundary - 86_400_000).toISOString();
    store.configurations.get(installed.configurationId).schedule.anchor = anchor;
    store.configurations.get(installed.configurationId).installedAt = anchor;
    await service.runCycle({ accountId: 'account-a', maxObligations: 1, maxWorkerIterations: 1 });
    assert.equal(calls.length, 1);
    assert.deepEqual(
      calls[0].request.constituents.map(value => value.constituent_id),
      products.map(productId => `constituent-account-a-${productId}`)
    );
    assert.deepEqual(calls[0].request.media_buy_ids, ['media-buy-account-a']);
    assert.equal(JSON.stringify(calls).includes('account-b'), false);
    assert.equal(store.revisions.size, 1, 'dynamic products must produce a validated revision');

    products.push('per_buy_awareness_buy2__product_c');
    await assert.rejects(service.installConfiguration(configuration(), context), error => {
      // Typed so successor-installing hosts need not match on message text.
      assert.ok(error instanceof ReportingConfigurationImmutableError);
      assert.ok(isReportingConfigurationImmutableError(error));
      assert.equal(error.code, 'REPORTING_CONFIGURATION_IMMUTABLE');
      assert.equal(error.accountId, 'account-a');
      assert.equal(error.deliveryConfigVersion, configuration().delivery_config_version);
      assert.match(error.message, /Reporting configuration generation is immutable/);
      return true;
    });
    const next = await service.installConfiguration(configuration({ delivery_config_version: 2 }), context);
    assert.deepEqual(
      next.constituents.map(value => value.productId),
      products
    );
    assert.equal(
      store.configurations.get(installed.configurationId).constituents.length,
      2,
      'existing generation keeps its frozen denominator'
    );
    assert.deepEqual(reportingAdapter.sourceOffering, originalOffering, 'no catalogue rebuild needed');
  });

  test('host-attested offerings retain trusted coverage ownership and product-binding checks', async () => {
    const context = { account: { id: 'account-a', ctx_metadata: {} } };
    const reportingAdapter = adapter();
    reportingAdapter.sourceOffering.applicability = {
      constituentKinds: ['media_buy'],
      productIds: [],
      products: { kind: 'host_attested' },
    };
    for (const declaration of [
      { constituents: [authorizedConstituent('account-b')] },
      { mediaBuyIds: ['media-buy-account-b'] },
      { applicability: { products: { kind: 'host_attested' } } },
      { products: { kind: 'host_attested' } },
      { productIds: ['other-product'] },
      { planningEnd: '2026-01-02T00:00:00.000Z' },
    ]) {
      const { service } = serviceFixture({ adapters: { fixture: reportingAdapter } });
      await assert.rejects(
        service.installConfiguration({ ...configuration(), ...declaration }, context),
        /must not supply trusted lineage field/
      );
    }
    for (const mutate of [
      constituent => {
        constituent.productBinding.productId = 'other-product';
      },
      constituent => {
        constituent.productBinding.mediaBuyId = 'media-buy-account-b';
      },
    ]) {
      const { service } = serviceFixture({
        adapters: { fixture: reportingAdapter },
        resolveCoverage: account => {
          const constituent = authorizedConstituent(account.id);
          mutate(constituent);
          return { constituents: [constituent] };
        },
      });
      await assert.rejects(service.installConfiguration(configuration(), context), /contradicts its product binding/);
    }
  });

  test('listed offerings reject products outside their applicability and buyer-written overrides', async () => {
    for (const applicability of [
      { constituentKinds: ['media_buy'], productIds: ['other-product'] },
      { constituentKinds: ['media_buy'], productIds: ['fixture-product'] },
    ]) {
      const reportingAdapter = adapter();
      reportingAdapter.sourceOffering.applicability = applicability;
      const { service } = serviceFixture({ adapters: { fixture: reportingAdapter } });
      const install = () =>
        service.installConfiguration(configuration(), { account: { id: 'account-a', ctx_metadata: {} } });
      if (applicability.productIds.includes('fixture-product')) await install();
      else await assert.rejects(install, /product is outside its offering applicability/);
      await assert.rejects(
        service.installConfiguration(
          { ...configuration(), applicability: { products: { kind: 'host_attested' } } },
          { account: { id: 'account-a', ctx_metadata: {} } }
        ),
        /trusted lineage field applicability/
      );
    }
  });

  test('an injected executor can narrow but cannot broaden declared product applicability', () => {
    const listed = productIds => ({ constituentKinds: ['media_buy'], productIds });
    const hostAttested = { constituentKinds: ['media_buy'], productIds: [], products: { kind: 'host_attested' } };
    for (const [declared, routed, allowed] of [
      [listed(['fixture-product']), hostAttested, false],
      [listed(['fixture-product']), listed(['other-product']), false],
      [listed(['fixture-product', 'other-product']), listed(['fixture-product']), true],
      [hostAttested, listed(['fixture-product']), true],
      [hostAttested, hostAttested, true],
    ]) {
      const { fetchSlice: _fetch, ...reportingAdapter } = adapter();
      reportingAdapter.sourceOffering.applicability = declared;
      const executorOffering = { ...reportingAdapter.sourceOffering, applicability: routed };
      reportingAdapter.executor = createInlineReportingSourceExecutor(() => [], executorOffering);
      const create = () => serviceFixture({ adapters: { fixture: reportingAdapter } });
      if (allowed) assert.doesNotThrow(create);
      else assert.throws(create, /must not broaden its declared product applicability/);
    }
  });

  test('installs account-isolated configurations with trusted frozen currency', async () => {
    const { service, store, currencies } = serviceFixture();
    const account = { account: { id: 'account-a', ctx_metadata: { access_token: 'must-not-copy' } } };
    const installed = await service.installConfiguration(configuration(), account);
    assert.equal(installed.account.account_id, 'account-a');
    assert.equal(installed.sourceSettings.currency, 'USD');
    assert.deepEqual(installed.sourceScope, {
      network_id: 'network-account-a',
      _adcp_reporting_adapter: 'fixture',
    });
    assert.equal(JSON.stringify(installed).includes('must-not-copy'), false);

    currencies.set('account-a', 'EUR');
    await assert.rejects(
      service.installConfiguration(configuration({ expectedCurrency: 'EUR' }), account),
      /immutable/i,
      'a later resolver result cannot mutate a frozen generation'
    );
    assert.equal((await store.listConfigurations('account-a'))[0].sourceSettings.currency, 'USD');

    const isolated = await service.installConfiguration(configuration({ expectedCurrency: 'EUR' }), {
      account: { id: 'account-b', ctx_metadata: {} },
    });
    assert.notEqual(isolated.configurationId, installed.configurationId);
    assert.equal(isolated.sourceSettings.currency, 'EUR');
  });

  test('fails closed on missing/conflicting currency and credential-bearing source scopes', async () => {
    const base = serviceFixture({ resolveCurrency: () => undefined });
    await assert.rejects(
      base.service.installConfiguration(configuration(), { account: { id: 'account-a', ctx_metadata: {} } }),
      /resolveCurrency/
    );

    const conflict = serviceFixture({ resolveCurrency: () => 'EUR' });
    await assert.rejects(
      conflict.service.installConfiguration(configuration(), { account: { id: 'account-a', ctx_metadata: {} } }),
      /conflicts/
    );

    for (const sourceScope of [{ access_token: 'secret' }, { nested: { ctx_metadata: { tenant: 'x' } } }]) {
      const unsafe = serviceFixture({
        resolveSource: () => ({ adapterId: 'fixture', sourceScope, sourceTimezone: 'UTC' }),
      });
      await assert.rejects(
        unsafe.service.installConfiguration(configuration(), { account: { id: 'account-a', ctx_metadata: {} } }),
        /non-secret routing identifiers/
      );
    }

    const invalidTimezone = serviceFixture({
      resolveSource: () => ({ adapterId: 'fixture', sourceScope: {}, sourceTimezone: 'not/a-zone' }),
    });
    await assert.rejects(
      invalidTimezone.service.installConfiguration(configuration(), {
        account: { id: 'account-a', ctx_metadata: {} },
      }),
      /valid IANA sourceTimezone/
    );

    const injected = serviceFixture();
    await assert.rejects(
      injected.service.installConfiguration(
        { ...configuration(), account: { account_id: 'account-b' } },
        { account: { id: 'account-a', ctx_metadata: {} } }
      ),
      /trusted lineage field account/
    );
    await assert.rejects(
      injected.service.installConfiguration(
        {
          ...configuration(),
          sourceSettings: { ...configuration().sourceSettings, currency: 'EUR' },
        },
        { account: { id: 'account-a', ctx_metadata: {} } }
      ),
      /sourceSettings\.currency/
    );
  });

  test('legacyRevisionReader serves revisions the SDK ledger does not hold and never shadows SDK revisions', async () => {
    const legacyCalls = [];
    const legacyResponse = { reporting_rows: [{ source: 'legacy' }] };
    const calls = [];
    const { service, store } = serviceFixture({
      adapters: { fixture: adapter(calls) },
      legacyRevisionReader: async (request, context) => {
        legacyCalls.push({ request, context });
        return request.reporting_revision_id === 'rrev_legacy' && context.account.id === 'account-a'
          ? legacyResponse
          : null;
      },
    });
    const now = new Date();
    const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const anchor = new Date(boundary - 86_400_000).toISOString();
    const input = configuration();
    input.schedule.anchor = anchor;
    const installed = await service.installConfiguration(input, { account: { id: 'account-a', ctx_metadata: {} } });
    store.configurations.get(installed.configurationId).installedAt = anchor;
    await service.runCycle({ deploymentWide: true, maxObligations: 1, maxWorkerIterations: 1 });
    const obligation = (await store.listObligations('account-a'))[0];
    const revision = (await store.listRevisions(obligation.reporting_obligation_id))[0];

    const context = { account: { id: 'account-a' } };
    const sdk = await service.platform.getMediaBuyDelivery(
      { reporting_revision_id: revision.reporting_revision_id },
      context
    );
    assert.equal(sdk.reporting_revision.reporting_revision_id, revision.reporting_revision_id);
    assert.equal(legacyCalls.length, 0);

    assert.equal(
      await service.platform.getMediaBuyDelivery({ reporting_revision_id: 'rrev_legacy' }, context),
      legacyResponse
    );
    assert.equal(legacyCalls.length, 1);
    await assert.rejects(
      service.platform.getMediaBuyDelivery({ reporting_revision_id: 'rrev_legacy' }, { account: { id: 'account-b' } }),
      error => error.code === 'REFERENCE_NOT_FOUND'
    );
    // account-b asking for account-a's SDK revision is offered to legacy, which scopes it away.
    await assert.rejects(
      service.platform.getMediaBuyDelivery(
        { reporting_revision_id: revision.reporting_revision_id },
        { account: { id: 'account-b' } }
      ),
      error => error.code === 'REFERENCE_NOT_FOUND'
    );
  });

  test('plans, produces, and serves one exact revision through the installed service', async () => {
    const calls = [];
    const reportingAdapter = adapter(calls);
    const { service, store } = serviceFixture({
      adapters: { fixture: reportingAdapter },
      resolveConsumerId: context => context.authInfo.clientId,
    });
    const now = new Date();
    const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const anchor = new Date(boundary - 86_400_000).toISOString();
    const input = configuration();
    input.schedule.anchor = anchor;
    const installed = await service.installConfiguration(input, {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    store.configurations.get(installed.configurationId).installedAt = anchor;

    const cycle = await service.runCycle({
      deploymentWide: true,
      maxObligations: 1,
      maxWorkerIterations: 1,
    });
    assert.equal(cycle.planned, 1);
    assert.equal(cycle.revisionsCommitted, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sourceScope.network_id, 'network-account-a');

    const obligation = (await store.listObligations('account-a'))[0];
    const revision = (await store.listRevisions(obligation.reporting_obligation_id))[0];
    const exact = await service.platform.getMediaBuyDelivery(
      { reporting_revision_id: revision.reporting_revision_id },
      { account: { id: 'account-a' } }
    );
    assert.equal(exact.reporting_revision.reporting_revision_id, revision.reporting_revision_id);
    assert.deepEqual(exact.reporting_rows, []);

    const platform = service.install({
      capabilities: { specialisms: [], supported_versions: ['3.2', '3.3'], config: {} },
      accounts: {
        resolution: 'explicit',
        resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
        upsert: async () => [],
      },
    });
    const server = createAdcpServerFromPlatform(platform, {
      name: 'reporting-revision-test',
      version: '1.0.0',
      adcpVersion: '3.3.0',
      defaultAdcpVersion: '3.2',
      validation: { requests: 'strict', responses: 'strict' },
    });
    for (const [release, schemaRelease] of [
      ['3.2', '3.2.8'],
      ['3.3', '3.3.0'],
    ]) {
      const capabilityResult = await server.dispatchTestRequest({
        method: 'tools/call',
        params: { name: 'get_adcp_capabilities', arguments: { adcp_version: release } },
      });
      assert.notEqual(capabilityResult.isError, true, JSON.stringify(capabilityResult.structuredContent));
      const advertised = capabilityResult.structuredContent.media_buy.reporting_delivery;
      const taskNames = Object.entries(advertised)
        .filter(([key]) => key.endsWith('_task') || key.endsWith('_tasks'))
        .flatMap(([, value]) => (Array.isArray(value) ? value : [value]));
      assert.deepEqual(taskNames.sort(), [
        'get_media_buy_delivery',
        'get_reporting_status',
        'sync_accounts',
        'sync_reporting_status',
      ]);

      const listed = await server.dispatchTestRequest({
        method: 'tools/list',
        params: { _meta: { adcp_version: release } },
      });
      const requests = {
        sync_accounts: { idempotency_key: `reporting-capability-${release}`, accounts: [] },
        sync_reporting_status: {
          account: { account_id: 'account-a' },
          idempotency_key: `reporting-status-capability-${release}`,
          statuses: [
            {
              reporting_status_id: `reporting-status-capability-${release}`,
              delivery_config_id: installed.configurationId,
              delivery_config_version: 1,
              report_definition_id: input.report_definition_id,
              period: { start: anchor, end: new Date(boundary).toISOString(), source_timezone: 'UTC' },
              consumer_status: 'obligation_missing',
              status_as_of: new Date().toISOString(),
            },
          ],
        },
        get_reporting_status: { account: { account_id: 'account-a' }, view: 'summary' },
        get_media_buy_delivery: {
          account: { account_id: 'account-a' },
          reporting_revision_id: revision.reporting_revision_id,
        },
      };
      for (const taskName of taskNames) {
        assert.ok(
          listed.tools.some(tool => tool.name === taskName),
          `${taskName} absent from ${release} tools/list`
        );
        const request = { adcp_version: release, ...requests[taskName] };
        const validateRequest = getValidator(taskName, 'request', schemaRelease);
        assert.equal(validateRequest(request), true, JSON.stringify(validateRequest.errors));
        const result = await server.dispatchTestRequest(
          { method: 'tools/call', params: { name: taskName, arguments: request } },
          { authInfo: { clientId: 'buyer-a' } }
        );
        assert.notEqual(result.isError, true, `${taskName} at ${release}: ${JSON.stringify(result.structuredContent)}`);
        const validateResponse = getValidator(taskName, 'sync', schemaRelease);
        assert.equal(validateResponse(result.structuredContent), true, JSON.stringify(validateResponse.errors));
        if (taskName === 'get_media_buy_delivery') {
          assert.equal(
            result.structuredContent.reporting_revision.reporting_revision_id,
            revision.reporting_revision_id
          );
        }
      }
    }
  });

  test('preserves source data-through precision through the ledger and reporting reads', async () => {
    for (const precision of [undefined, 'exact', 'lower_bound', 'unknown']) {
      const reportingAdapter = adapter();
      reportingAdapter.fetchSlice = (request, context) => ({
        reporting_period: { start: request.start_date, end: request.end_date },
        currency: context.sourceSettings.currency,
        reporting_rows: [],
        observed_at: request.end_date,
        data_through: precision === 'unknown' ? null : request.end_date,
        ...(precision === undefined ? {} : { data_through_precision: precision }),
      });
      const { service, store } = serviceFixture({ adapters: { fixture: reportingAdapter } });
      const now = new Date();
      const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
      const anchor = new Date(boundary - 86_400_000).toISOString();
      const input = configuration();
      input.schedule.anchor = anchor;
      const installed = await service.installConfiguration(input, {
        account: { id: 'account-a', ctx_metadata: {} },
      });
      store.configurations.get(installed.configurationId).installedAt = anchor;
      const cycle = await service.runCycle({ accountId: 'account-a', maxObligations: 1, maxWorkerIterations: 1 });
      assert.equal(cycle.revisionsCommitted, 1);

      const [obligation] = await store.listObligations('account-a');
      const [stored] = await store.listRevisions(obligation.reporting_obligation_id);
      const expectedPrecision = precision ?? 'exact';
      const expectedDataThrough = precision === 'unknown' ? null : obligation.period.end;
      assert.equal(stored.dataThroughPrecision, precision);
      assert.equal(stored.wireRevision.data_through_precision, expectedPrecision);
      assert.equal(stored.wireRevision.data_through, expectedDataThrough);

      const status = await service.platform.getReportingStatus(
        { account: { account_id: 'account-a' }, view: 'periods' },
        { account: { id: 'account-a' }, agent: { agent_url: 'https://buyer.example' } }
      );
      assert.equal(status.revisions[0].data_through_precision, expectedPrecision);
      assert.equal(status.revisions[0].data_through, expectedDataThrough);

      const delivery = await service.platform.getMediaBuyDelivery(
        { reporting_revision_id: stored.reporting_revision_id },
        { account: { id: 'account-a' } }
      );
      assert.equal(delivery.reporting_revision.data_through_precision, expectedPrecision);
      assert.equal(delivery.reporting_revision.data_through, expectedDataThrough);
    }
  });

  test('builds 3.3 registration capabilities without changing the default shape', async () => {
    const { service } = serviceFixture();
    assert.deepEqual(reportingConfigurationCapabilitiesV1(), { configuration_task: 'sync_accounts' });
    assert.equal(service.capabilities.configuration_task, 'sync_accounts');
    assert.equal(service.capabilities.configuration_tasks, undefined, 'the default shape is unchanged');
    const registration = reportingConfigurationCapabilitiesV1({ subscriptions: { maxAccounts: 500 } });
    assert.deepEqual(registration, {
      configuration_task: 'sync_accounts',
      configuration_tasks: ['sync_principal', 'sync_accounts'],
      subscriptions: { supported: true, max_accounts: 500 },
    });
    assert.deepEqual(
      reportingConfigurationCapabilitiesV1({ subscriptions: {}, accountConfigurations: false }),
      { configuration_tasks: ['sync_principal'], subscriptions: { supported: true } },
      'configuration_task appears only when configuration_tasks lists sync_accounts'
    );
    assert.throws(() => reportingConfigurationCapabilitiesV1({ accountConfigurations: false }), {
      name: 'PlatformConfigError',
      code: 'PLATFORM_CONFIG_INVALID',
      configField: 'accountConfigurations',
    });
    assert.throws(() => reportingConfigurationCapabilitiesV1({ subscriptions: { maxAccounts: 0 } }), {
      name: 'PlatformConfigError',
      configField: 'subscriptions.maxAccounts',
    });
  });

  test('advertises reporting subscriptions end to end, valid under strict 3.3 validation', async () => {
    const { lifecycle } = createTestPrincipalLifecycle({
      reportingSubscriptions: {},
      includeCompatibilityNotificationTask: true,
    });
    const capabilityChanges = {
      capabilities_version: 'caps-1',
      cache_ttl_seconds: 3600,
      notifications: { supported: true, registration_task: 'sync_principal', event_types: ['capabilities.changed'] },
    };
    const engine = createReportingSubscriptionEngineV1({
      principal: lifecycle,
      offerings: [],
      statusRetentionDays: redactedReportingSourceOfferingV1.retentionDays,
      maxAccounts: 100,
      hooks: {
        listAuthorizedAccounts: () => ({
          accounts: [{ account_id: 'account-a', authorized_at: '2026-10-01T00:00:00.000Z' }],
        }),
        listAccountBuys: () => [],
        resolveRevocationInstant: (_principal, _account, input) => input.observedAt,
        isPeriodDelivered: () => false,
      },
    });
    const request = redactedReportingSourceRequestV1();
    const { currency: _currency, ...sourceSettings } = request.sourceSettings;
    const subscriptionOptions = {
      engine,
      resolvePrincipal: () => ({ tenantId: 't', principalId: 'p' }),
      listSubscriptionPrincipals: () => [{ tenantId: 't', principalId: 'p' }],
      resolveSubscriptionConfiguration: () => ({
        requestedMetrics: request.requestedMetrics,
        requestedDimensions: request.requestedDimensions,
        sourceSettings,
      }),
    };
    assert.throws(
      () => serviceFixture({ reportingSubscriptions: subscriptionOptions }),
      /standard_dimensions/,
      'sellers advertising subscriptions publish standard_dimensions on every offering'
    );
    const reportingAdapter = adapter();
    reportingAdapter.deliveryOffering.standard_dimensions = ['package'];
    const { service } = serviceFixture({
      adapters: { fixture: reportingAdapter },
      subscriptions: subscriptionOptions,
    });
    assert.deepEqual(service.capabilities.offerings[0].standard_dimensions, ['package']);
    assert.deepEqual(service.capabilities.configuration_tasks, ['sync_principal', 'sync_accounts']);
    assert.equal(service.capabilities.configuration_task, 'sync_accounts');
    assert.deepEqual(service.capabilities.subscriptions, {
      supported: true,
      max_accounts: 100,
      backfill_on_regrant: false,
    });
    assert.deepEqual(lifecycle.capabilities.supported_sections, ['notification_configs', 'reporting_subscriptions']);
    const accounts = {
      resolution: 'explicit',
      resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
      upsert: async () => [],
    };
    assert.throws(
      () =>
        createAdcpServerFromPlatform(service.install({ capabilities: { specialisms: [], config: {} }, accounts }), {
          name: 'reporting-subscriptions-without-principal',
          version: '1.0.0',
        }),
      /capabilities\.principal/,
      'subscriptions without the principal section fail at construction, not on the wire'
    );
    const { service: plain } = serviceFixture();
    assert.throws(
      () =>
        createAdcpServerFromPlatform(
          plain.install({ capabilities: { specialisms: [], config: {}, principal: lifecycle.capabilities }, accounts }),
          { name: 'reporting-subscriptions-section-without-task', version: '1.0.0' }
        ),
      /does not list sync_principal/,
      'the principal section without the registration task is refused too'
    );
    const platform = service.install({
      capabilities: {
        specialisms: [],
        config: {},
        principal: lifecycle.capabilities,
        capability_changes: capabilityChanges,
      },
      accounts,
    });
    const server = createAdcpServerFromPlatform(platform, {
      name: 'reporting-subscriptions-capabilities-test',
      version: '1.0.0',
      protocol: lifecycle.protocol,
      validation: { requests: 'strict', responses: 'strict' },
    });
    const result = await server.dispatchTestRequest({
      method: 'tools/call',
      params: { name: 'get_adcp_capabilities', arguments: {} },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
    assert.deepEqual(result.structuredContent.experimental_features, [
      'media_buy.reporting_delivery',
      'media_buy.reporting_subscriptions',
      'protocol.principal',
    ]);
    assert.deepEqual(result.structuredContent.adcp.principal.supported_sections, [
      'notification_configs',
      'reporting_subscriptions',
    ]);
    // standard_dimensions is defined from 3.3.0-beta.2 (adcp#8585), so the offerings are served whole.
    assert.deepEqual(result.structuredContent.media_buy.reporting_delivery, structuredClone(service.capabilities));

    // Callers pinned to 3.2 see neither the 3.3 registration fields nor the 3.3 section.
    const legacy = createAdcpServerFromPlatform(platform, {
      name: 'reporting-subscriptions-capabilities-3-2',
      version: '1.0.0',
      adcpVersion: '3.2.1',
      protocol: lifecycle.protocol,
      validation: { requests: 'strict', responses: 'strict' },
    });
    const legacyResult = await legacy.dispatchTestRequest({
      method: 'tools/call',
      params: { name: 'get_adcp_capabilities', arguments: {} },
    });
    assert.notEqual(legacyResult.isError, true, JSON.stringify(legacyResult.structuredContent));
    assert.equal(legacyResult.structuredContent.media_buy.reporting_delivery.configuration_tasks, undefined);
    assert.equal(legacyResult.structuredContent.media_buy.reporting_delivery.subscriptions, undefined);
    assert.equal(
      legacyResult.structuredContent.experimental_features.includes('media_buy.reporting_subscriptions'),
      false
    );
    assert.deepEqual(legacyResult.structuredContent.adcp.principal.supported_sections, ['notification_configs']);

    // Below 3.2 neither the principal block nor its feature id is advertised.
    const pinned31 = await server.dispatchTestRequest({
      method: 'tools/call',
      params: { name: 'get_adcp_capabilities', arguments: { adcp_version: '3.1' } },
    });
    assert.notEqual(pinned31.isError, true, JSON.stringify(pinned31.structuredContent));
    assert.equal(pinned31.structuredContent.adcp.principal, undefined);
    assert.equal(pinned31.structuredContent.experimental_features?.includes('protocol.principal') ?? false, false);

    // subscription_coverage reaches 3.3 callers only; 3.2 response shapes are closed.
    const subscribed = await lifecycle.protocol.syncPrincipal(
      {
        idempotency_key: 'subscription-coverage-0001',
        configuration: {
          reporting_subscriptions: [
            {
              subscription_id: 'analytics-daily',
              subscription_version: 1,
              active: true,
              scope: { all_authorized_accounts: true },
              selector: { feed_purpose: 'analytics', period_duration: 'P1D', required_finality: 'official' },
              reconciliation_mode: 'delivery_only',
            },
          ],
        },
      },
      { callerMutationScope: { tenant_id: 't', principal_id: 'p', principal_kind: 'buyer_agent' } }
    );
    assert.equal(subscribed.result.kind, 'applied', JSON.stringify(subscribed));
    await engine.reconcile({ tenantId: 't', principalId: 'p' });
    const statusFor = async target =>
      target.dispatchTestRequest(
        {
          method: 'tools/call',
          params: {
            name: 'get_reporting_status',
            arguments: { account: { account_id: 'account-a' }, view: 'summary' },
          },
        },
        { authInfo: { clientId: 'buyer-a' } }
      );
    const current = await statusFor(server);
    assert.notEqual(current.isError, true, JSON.stringify(current.structuredContent));
    assert.deepEqual(current.structuredContent.subscription_coverage, [
      { subscription_id: 'analytics-daily', subscription_version: 1, status: 'active', excluded: [] },
    ]);
    const older = await statusFor(legacy);
    assert.notEqual(older.isError, true, JSON.stringify(older.structuredContent));
    assert.equal(older.structuredContent.subscription_coverage, undefined);
  });

  test('derives Core-only capabilities and installs native server handlers', async () => {
    const { service } = serviceFixture();
    assert.equal(service.capabilities.consumer_status_task, undefined);
    for (const claim of ['managed_delivery', 'reconciled_billing', 'status_notification', 'ledger_notification']) {
      assert.equal(service.capabilities[claim], undefined);
    }
    assert.deepEqual(service.setup.migrations, [], 'the in-memory store has nothing to install');

    const platform = service.install({
      capabilities: { specialisms: [], config: {} },
      accounts: {
        resolution: 'explicit',
        resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
        upsert: async () => [],
      },
    });
    const server = createAdcpServerFromPlatform(platform, {
      name: 'reporting-service-test',
      version: '1.0.0',
      adcpVersion: '3.2.1',
      validation: { requests: 'strict', responses: 'strict' },
    });
    const result = await server.dispatchTestRequest({
      method: 'tools/call',
      params: { name: 'get_adcp_capabilities', arguments: {} },
    });
    assert.deepEqual(
      result.structuredContent.experimental_features,
      ['media_buy.reporting_delivery'],
      JSON.stringify(result.structuredContent)
    );
    assert.deepEqual(result.structuredContent.media_buy.reporting_delivery, service.capabilities);

    const status = await server.dispatchTestRequest(
      {
        method: 'tools/call',
        params: {
          name: 'get_reporting_status',
          arguments: { account: { account_id: 'account-a' }, view: 'summary' },
        },
      },
      { authInfo: { clientId: 'buyer-a' } }
    );
    assert.equal(status.structuredContent.status, 'completed');

    const unauthenticated = await server.dispatchTestRequest({
      method: 'tools/call',
      params: {
        name: 'get_reporting_status',
        arguments: { account: { account_id: 'account-a' }, view: 'summary' },
      },
    });
    assert.equal(unauthenticated.structuredContent.adcp_error.code, 'AUTH_MISSING');
  });

  test("hands a status read's cancel signal to the ledger store", async () => {
    const { service, store } = serviceFixture();
    const createSnapshot = store.createSnapshot.bind(store);
    const received = [];
    store.createSnapshot = async (query, options) => {
      received.push(options?.signal);
      return createSnapshot(query);
    };
    const server = createAdcpServerFromPlatform(
      service.install({
        capabilities: { specialisms: [], config: {} },
        accounts: {
          resolution: 'explicit',
          resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
          upsert: async () => [],
        },
      }),
      { name: 'reporting-cancel-test', version: '1.0.0', adcpVersion: '3.2.1' }
    );
    const request = new AbortController();

    const status = await server.dispatchTestRequest(
      {
        method: 'tools/call',
        params: {
          name: 'get_reporting_status',
          arguments: { account: { account_id: 'account-a' }, view: 'summary' },
        },
      },
      { authInfo: { clientId: 'buyer-a' }, signal: request.signal }
    );

    assert.equal(status.structuredContent.status, 'completed');
    assert.deepEqual(received, [request.signal]);
  });

  test('refuses to advertise a configuration task without the native account handler', () => {
    const { service } = serviceFixture();
    assert.throws(
      () =>
        service.install({
          capabilities: { specialisms: [], config: {} },
          accounts: {
            resolution: 'explicit',
            resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
          },
        }),
      /sync_accounts configuration task/
    );
  });

  test('preserves an existing exact-revision delivery handler when the service is absent', async () => {
    const seen = [];
    const server = createAdcpServerFromPlatform(
      {
        capabilities: { specialisms: [], config: {} },
        accounts: {
          resolution: 'explicit',
          resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
        },
        sales: {
          getMediaBuyDelivery: async request => {
            seen.push(request);
            return {
              reporting_period: { start: '2026-09-01', end: '2026-09-02' },
              currency: 'USD',
              media_buy_deliveries: [],
            };
          },
        },
      },
      {
        name: 'legacy-exact-reporting-test',
        version: '1.0.0',
        validation: { requests: 'off', responses: 'off' },
      }
    );
    const result = await server.dispatchTestRequest({
      method: 'tools/call',
      params: {
        name: 'get_media_buy_delivery',
        arguments: {
          account: { account_id: 'account-a' },
          reporting_revision_id: 'revision-existing-handler',
        },
      },
    });
    assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
    assert.equal(seen[0].reporting_revision_id, 'revision-existing-handler');
  });

  test('advertises consumer status only with its authenticated handler and atomic store port', () => {
    const { service } = serviceFixture({ resolveConsumerId: context => context.agent.agent_url });
    assert.equal(service.capabilities.consumer_status_task, 'sync_reporting_status');
    assert.equal(typeof service.platform.syncReportingStatus, 'function');

    assert.throws(
      () =>
        serviceFixture({
          store: {},
          resolveConsumerId: context => context.agent.agent_url,
        }),
      /reporting ledger store|putConfiguration/
    );

    assert.throws(
      () =>
        serviceFixture({
          consumerMismatchEscalation: {
            escalationSeconds: 60,
            operationsContact: { email: 'reporting@example.com' },
          },
        }),
      /requires resolveConsumerId/
    );
  });

  test('advertises the escalation window the store enforces, not only the one it was handed', () => {
    // The status handler honours a window configured on the ledger store when
    // it is given none of its own. Advertising only the option published
    // nothing for a store-only deployment while still enforcing the store's
    // clock, so buyers aged issues against a window the capability document
    // denied.
    const escalation = {
      escalationSeconds: 3_600,
      operationsContact: { email: 'reporting-ops@example.com', url: 'https://example.com/ops' },
    };
    const storeOnly = new MemoryLedgerStore();
    storeOnly.consumerMismatchEscalation = escalation;
    const { service } = serviceFixture({
      store: storeOnly,
      resolveConsumerId: context => context.agent.agent_url,
    });
    assert.equal(service.capabilities.consumer_mismatch_escalation_seconds, 3_600);
    assert.deepEqual(service.capabilities.operations_contact, {
      url: 'https://example.com/ops',
      email: 'reporting-ops@example.com',
    });

    // An option-only deployment is unchanged, and the two configured together
    // must agree rather than letting the views diverge.
    const optionOnly = serviceFixture({
      resolveConsumerId: context => context.agent.agent_url,
      consumerMismatchEscalation: escalation,
    }).service;
    assert.equal(optionOnly.capabilities.consumer_mismatch_escalation_seconds, 3_600);

    const disagreeing = new MemoryLedgerStore();
    disagreeing.consumerMismatchEscalation = { ...escalation, escalationSeconds: 7_200 };
    assert.throws(
      () =>
        serviceFixture({
          store: disagreeing,
          resolveConsumerId: context => context.agent.agent_url,
          consumerMismatchEscalation: escalation,
        }),
      /consumerMismatchEscalation differs between createReliableReportingService and the reporting ledger store/
    );

    // A store window with no consumer-status handler advertises nothing: the
    // escalation clock only exists for consumer receipts.
    const inert = new MemoryLedgerStore();
    inert.consumerMismatchEscalation = escalation;
    const noConsumer = serviceFixture({ store: inert }).service;
    assert.equal(noConsumer.capabilities.consumer_status_task, undefined);
    assert.equal(noConsumer.capabilities.consumer_mismatch_escalation_seconds, undefined);
  });

  test('scopes reporting receipt replay by the resolved consumer, end to end', async () => {
    // The framework must learn the receipt identity from the platform, not
    // guess it from the credential: two operator seats sharing one OAuth
    // client_id are distinct reporting consumers, and the service knows it.
    const { service } = serviceFixture({ resolveConsumerId: context => `consumer-${context.authInfo.operator}` });
    assert.equal(typeof service.platform.resolveConsumerId, 'function');

    const seen = [];
    const platform = service.install({
      capabilities: { specialisms: [], config: {} },
      accounts: {
        resolution: 'explicit',
        resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
        upsert: async () => [],
      },
      sales: { getMediaBuyDelivery: async () => ({ media_buys: [] }) },
    });
    // Wrapped rather than mutated: the installed reporting surface is frozen.
    const observed = {
      ...platform,
      reporting: {
        ...platform.reporting,
        syncReportingStatus: async (request, context) => {
          seen.push(context.authInfo.operator);
          return {
            status: 'completed',
            results: request.statuses.map(status => ({
              result: 'created',
              reporting_status_id: status.reporting_status_id,
            })),
          };
        },
      },
    };
    const { createIdempotencyStore, memoryBackend } = require('../../dist/lib/server/idempotency/index.js');
    const server = createAdcpServerFromPlatform(observed, {
      name: 'consumer-scope-test',
      version: '1.0.0',
      adcpVersion: '3.2.1',
      validation: { requests: 'off', responses: 'off' },
      idempotency: createIdempotencyStore({ backend: memoryBackend({ sweepIntervalMs: 0 }) }),
      // Shared by both seats, exactly as the credential is.
      resolveSessionKey: () => 'shared-oauth-client',
    });

    const call = operator =>
      server.dispatchTestRequest(
        {
          method: 'tools/call',
          params: {
            name: 'sync_reporting_status',
            arguments: {
              account: { account_id: 'account-a' },
              idempotency_key: 'reporting-status-e2e-operator-0001',
              statuses: [{ reporting_status_id: 'reporting-status-e2e-0001' }],
            },
          },
        },
        {
          authInfo: {
            operator,
            credential: { kind: 'oauth', client_id: 'shared-oauth-client', scopes: [], expires_at: null },
          },
        }
      );

    for (const operator of ['seat-a', 'seat-b']) {
      const result = await call(operator);
      assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
    }
    assert.deepEqual(seen, ['seat-a', 'seat-b'], 'each resolved consumer must deposit its own receipt');
  });

  test('scopes reconciled-billing receipt replay by the resolved consumer', async () => {
    const { service } = serviceFixture({ resolveConsumerId: context => `consumer-${context.authInfo.operator}` });
    const seen = [];
    const platform = service.install({
      capabilities: { specialisms: [], config: {} },
      accounts: {
        resolution: 'explicit',
        resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
        upsert: async () => [],
      },
    });
    const observed = {
      ...platform,
      reporting: {
        ...platform.reporting,
        syncReportingReceipts: async (request, context) => {
          seen.push(context.authInfo.operator);
          return {
            status: 'completed',
            results: request.receipts.map(receipt => ({
              result: 'accepted',
              reporting_receipt_id: receipt.reporting_receipt_id,
            })),
          };
        },
      },
    };
    const { createIdempotencyStore, memoryBackend } = require('../../dist/lib/server/idempotency/index.js');
    const server = createAdcpServerFromPlatform(observed, {
      name: 'reporting-receipt-consumer-scope-test',
      version: '1.0.0',
      adcpVersion: '3.2.1',
      validation: { requests: 'off', responses: 'off' },
      idempotency: createIdempotencyStore({ backend: memoryBackend({ sweepIntervalMs: 0 }) }),
      resolveSessionKey: () => 'shared-oauth-client',
    });
    const call = operator =>
      server.dispatchTestRequest(
        {
          method: 'tools/call',
          params: {
            name: 'sync_reporting_receipts',
            arguments: {
              account: { account_id: 'account-a' },
              idempotency_key: 'reporting-receipts-e2e-operator-0001',
              receipts: [
                {
                  reporting_receipt_id: 'reporting-receipt-e2e-0001',
                  reporting_obligation_id: 'obligation-e2e-0001',
                  reporting_revision_id: 'revision-e2e-0001',
                  reporting_materialization_id: 'materialization-e2e-0001',
                  status: 'accepted',
                },
              ],
            },
          },
        },
        {
          authInfo: {
            operator,
            credential: { kind: 'oauth', client_id: 'shared-oauth-client', scopes: [], expires_at: null },
          },
        }
      );

    for (const operator of ['seat-a', 'seat-b']) {
      const result = await call(operator);
      assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
    }
    assert.deepEqual(seen, ['seat-a', 'seat-b'], 'each resolved consumer must deposit its own receipt');
  });

  test('rejects adapter declarations for uninstalled reporting tiers', () => {
    for (const mutate of [
      offering => {
        offering.method = {};
      },
      offering => {
        offering.reconciliation_mode = 'consumer_receipt';
      },
      offering => {
        offering.feed_purpose = 'billing';
      },
    ]) {
      const candidate = adapter();
      mutate(candidate.deliveryOffering);
      assert.throws(
        () =>
          createReliableReportingService({
            store: new MemoryLedgerStore(),
            adapters: { fixture: candidate },
            contact: { name: 'Reporting operations' },
            automatedRecoveryWindowSeconds: 86_400,
            statusRetentionDays: redactedReportingSourceOfferingV1.retentionDays,
            resolveSource: () => ({ adapterId: 'fixture', sourceScope: {}, sourceTimezone: 'UTC' }),
            resolveCurrency: () => 'USD',
            resolveCoverage: account => ({ constituents: [authorizedConstituent(account.id)] }),
          }),
        /createPostgresReliableReportingProductionService from @adcp\/reporting-storage\/service/
      );
    }

    // The composition token is the composer's assertion that a managed-delivery runtime serves the offering. It
    // must name the service's own store: a copied `true`, or some other store, does not lift the refusal.
    const managed = adapter();
    managed.deliveryOffering.method = {};
    const withToken = value =>
      serviceFixture({
        adapters: { fixture: managed },
        [REPORTING_MANAGED_DELIVERY_COMPOSITION_V1]: value,
      });
    assert.throws(() => withToken(true), /createPostgresReliableReportingProductionService/);
    assert.throws(() => withToken(new MemoryLedgerStore()), /createPostgresReliableReportingProductionService/);

    const malformed = adapter();
    malformed.deliveryOffering.schedule.alignment = 'invented';
    assert.throws(() => serviceFixture({ adapters: { fixture: malformed } }), /alignment/);
  });

  test('refuses to project Reliable Reporting onto a pre-3.2 server', () => {
    const { service } = serviceFixture();
    const platform = service.install({
      capabilities: { specialisms: [], config: {} },
      accounts: {
        resolution: 'explicit',
        resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
        upsert: async () => [],
      },
    });
    assert.throws(
      () =>
        createAdcpServerFromPlatform(platform, {
          name: 'old-reporting-pin',
          version: '1.0.0',
          adcpVersion: '3.1.18',
        }),
      /requires an AdCP 3\.2\.0-rc\.4/
    );
  });

  test('advertises Reliable Reporting on 3.2 but not pre-3.2', async () => {
    const { service } = serviceFixture();
    const platform = service.install({
      capabilities: {
        specialisms: [],
        supported_versions: ['3.1', '3.2'],
        config: {},
      },
      accounts: {
        resolution: 'explicit',
        resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
        upsert: async () => [],
      },
    });
    const server = createAdcpServerFromPlatform(platform, {
      name: 'version-bound-reporting-service',
      version: '1.0.0',
      adcpVersion: '3.2.1',
      defaultAdcpVersion: '3.1',
      validation: { requests: 'strict', responses: 'strict' },
    });

    const legacyTools = await server.dispatchTestRequest({
      method: 'tools/list',
      params: { _meta: { adcp_version: '3.1' } },
    });
    const currentTools = await server.dispatchTestRequest({
      method: 'tools/list',
      params: { _meta: { adcp_version: '3.2' } },
    });
    for (const tool of ['get_reporting_status', 'get_media_buy_delivery']) {
      assert.equal(
        legacyTools.tools.some(candidate => candidate.name === tool),
        false,
        `${tool} leaked into 3.1`
      );
      assert.equal(
        currentTools.tools.some(candidate => candidate.name === tool),
        true,
        `${tool} missing from 3.2`
      );
    }

    const legacyCapabilities = await server.dispatchTestRequest({
      method: 'tools/call',
      params: {
        name: 'get_adcp_capabilities',
        arguments: {},
      },
    });
    const currentCapabilities = await server.dispatchTestRequest({
      method: 'tools/call',
      params: {
        name: 'get_adcp_capabilities',
        arguments: { adcp_version: '3.2' },
      },
    });
    assert.notEqual(legacyCapabilities.isError, true, JSON.stringify(legacyCapabilities.structuredContent));
    assert.notEqual(currentCapabilities.isError, true, JSON.stringify(currentCapabilities.structuredContent));
    assert.equal(legacyCapabilities.structuredContent.media_buy?.reporting_delivery, undefined);
    assert.deepEqual(currentCapabilities.structuredContent.media_buy?.reporting_delivery, service.capabilities);
  });

  test('runs the reusable replay, isolation, currency, lifecycle, and capability conformance helper', async () => {
    const { service, reportingAdapter } = serviceFixture();
    const result = await runReliableReportingServiceConformanceV1({
      service,
      adapter: reportingAdapter,
      replayRequest: redactedReportingSourceRequestV1({ sourceExecutionKey: 'service-conformance' }),
      primary: {
        context: { account: { id: 'account-a', ctx_metadata: {} } },
        configuration: configuration(),
      },
      isolated: {
        context: { account: { id: 'account-b', ctx_metadata: {} } },
        configuration: configuration({ expectedCurrency: 'EUR' }),
      },
    });
    assert.equal(result.manifest.rowCount, 0);
    assert.deepEqual(result.checks, [
      'adapter_replay',
      'account_isolation',
      'frozen_currency',
      'lifecycle_start_stop',
      'capability_truthfulness',
    ]);
  });

  test('keeps media-buy lineage trusted so one buyer cannot report on another buyer', async () => {
    const calls = [];
    const reportingAdapter = adapter(calls);
    // A shared upstream network: sourceScope alone separates nothing, so the
    // constituent denominator is the whole authorization boundary.
    const { service, store } = serviceFixture({
      adapters: { fixture: reportingAdapter },
      resolveSource: () => ({
        adapterId: 'fixture',
        sourceScope: { network_id: 'shared-network' },
        sourceTimezone: 'UTC',
      }),
    });
    const attacker = { account: { id: 'account-a', ctx_metadata: {} } };
    const victimConstituent = authorizedConstituent('account-b');

    // A declaration can no longer carry its own denominator at all.
    for (const injected of [{ constituents: [victimConstituent] }, { mediaBuyIds: ['media-buy-account-b'] }]) {
      await assert.rejects(
        service.installConfiguration({ ...configuration(), ...injected }, attacker),
        /must not supply trusted lineage field (constituents|mediaBuyIds)/,
        `buyer-supplied ${Object.keys(injected)[0]} must be refused`
      );
    }

    // An assertion that disagrees with the authorized scope fails closed
    // instead of widening it.
    await assert.rejects(
      service.installConfiguration(
        configuration({ expectedMediaBuyIds: ['media-buy-account-a', 'media-buy-account-b'] }),
        attacker
      ),
      /conflicts with the configuration media-buy assertion/
    );

    const installed = await service.installConfiguration(
      configuration({ expectedMediaBuyIds: ['media-buy-account-a'] }),
      attacker
    );
    assert.deepEqual(installed.mediaBuyIds, ['media-buy-account-a']);
    assert.deepEqual(
      installed.constituents.map(value => value.constituentId),
      ['constituent-account-a']
    );

    // Drive a real cycle and prove the victim's ID never reaches the adapter.
    const now = new Date();
    const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const anchor = new Date(boundary - 86_400_000).toISOString();
    store.configurations.get(installed.configurationId).schedule.anchor = anchor;
    store.configurations.get(installed.configurationId).installedAt = anchor;
    await service.runCycle({ accountId: 'account-a', maxObligations: 1, maxWorkerIterations: 1 });

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].request.media_buy_ids, ['media-buy-account-a']);
    assert.equal(JSON.stringify(calls[0]).includes('media-buy-account-b'), false);
    assert.equal(JSON.stringify(calls[0]).includes('constituent-account-b'), false);
  });

  test('refuses a coverage resolution that is missing, empty, or self-contradicting', async () => {
    const context = { account: { id: 'account-a', ctx_metadata: {} } };
    for (const [resolveCoverage, expected] of [
      [() => undefined, /authorized constituent denominator/],
      [() => ({ constituents: 'all' }), /authorized constituent denominator/],
      [() => ({ constituents: [] }), /at least 1|too_small|greater than or equal/i],
      [
        () => ({
          constituents: [authorizedConstituent('account-a'), authorizedConstituent('account-a')],
        }),
        /unique constituent identities/,
      ],
    ]) {
      const { service } = serviceFixture({ resolveCoverage });
      await assert.rejects(service.installConfiguration(configuration(), context), expected);
    }
  });

  test('serves populated hash-bound reporting rows without creative-format projection', async () => {
    // Columns a real ad-server reporting feed carries. `creative_id` +
    // `format_kind` is exactly the pair that trips response creative-format
    // projection, which would rewrite content out from under the revision's
    // content digest.
    const rows = [
      {
        media_buy_id: 'media-buy-account-a',
        creative_id: 'creative-1',
        format_kind: 'display_300x250',
        impressions: 1000,
        spend: 12.34,
      },
    ];
    const reportingAdapter = adapter();
    reportingAdapter.sourceOffering.dimensions = [
      { name: 'media_buy_id', support: 'exact' },
      { name: 'creative_id', support: 'exact' },
      { name: 'format_kind', support: 'exact' },
    ];
    reportingAdapter.fetchSlice = (request, context) => ({
      reporting_period: { start: request.start_date, end: request.end_date },
      currency: context.sourceSettings.currency,
      reporting_rows: structuredClone(rows),
    });
    const { service, store } = serviceFixture({ adapters: { fixture: reportingAdapter } });

    const now = new Date();
    const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const anchor = new Date(boundary - 86_400_000).toISOString();
    const input = configuration({ requestedDimensions: ['media_buy_id', 'creative_id', 'format_kind'] });
    input.schedule.anchor = anchor;
    const installed = await service.installConfiguration(input, {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    store.configurations.get(installed.configurationId).installedAt = anchor;
    const cycle = await service.runCycle({ accountId: 'account-a', maxObligations: 1, maxWorkerIterations: 1 });
    assert.equal(cycle.revisionsCommitted, 1);

    const obligation = (await store.listObligations('account-a'))[0];
    const revision = (await store.listRevisions(obligation.reporting_obligation_id))[0];
    const platform = service.install({
      capabilities: { specialisms: [], config: {} },
      accounts: {
        resolution: 'explicit',
        resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
        upsert: async () => [],
      },
    });
    const server = createAdcpServerFromPlatform(platform, {
      name: 'reporting-rows-test',
      version: '1.0.0',
      adcpVersion: '3.2.1',
      validation: { requests: 'strict', responses: 'strict' },
    });
    const wire = await server.dispatchTestRequest(
      {
        method: 'tools/call',
        params: {
          name: 'get_media_buy_delivery',
          arguments: {
            account: { account_id: 'account-a' },
            reporting_revision_id: revision.reporting_revision_id,
          },
        },
      },
      { authInfo: { clientId: 'buyer-a' } }
    );
    assert.notEqual(wire.isError, true, JSON.stringify(wire.structuredContent));
    assert.deepEqual(wire.structuredContent.reporting_rows, rows, 'exact revision content must reach the wire intact');

    // The bytes on the wire still satisfy the revision's own content binding.
    const wireRevision = wire.structuredContent.reporting_revision;
    const rebound = createHash('sha256')
      .update(
        Buffer.from(
          canonicalize({
            reporting_revision_id: wireRevision.reporting_revision_id,
            row_count: wireRevision.row_count,
            control_totals: wireRevision.control_totals,
            reporting_rows: wire.structuredContent.reporting_rows,
          }),
          'utf8'
        )
      )
      .digest('hex');
    assert.equal(rebound, wireRevision.revision_content_sha256);
  });

  test('projects unbound delivery even when sales and reporting share one handler', async () => {
    // An adopter may legitimately wire a single function into both delivery
    // slots. Handler identity alone must not decide the raw-passthrough gate.
    const rows = [
      {
        media_buy_id: 'media-buy-account-a',
        creative_id: 'creative-1',
        format_kind: 'display_300x250',
        impressions: 1000,
        spend: 12.34,
      },
    ];
    const reportingAdapter = adapter();
    reportingAdapter.sourceOffering.dimensions = [
      { name: 'media_buy_id', support: 'exact' },
      { name: 'creative_id', support: 'exact' },
      { name: 'format_kind', support: 'exact' },
    ];
    reportingAdapter.fetchSlice = (request, context) => ({
      reporting_period: { start: request.start_date, end: request.end_date },
      currency: context.sourceSettings.currency,
      reporting_rows: structuredClone(rows),
    });
    const { service, store } = serviceFixture({ adapters: { fixture: reportingAdapter } });

    const now = new Date();
    const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const anchor = new Date(boundary - 86_400_000).toISOString();
    const input = configuration({ requestedDimensions: ['media_buy_id', 'creative_id', 'format_kind'] });
    input.schedule.anchor = anchor;
    const installed = await service.installConfiguration(input, {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    store.configurations.get(installed.configurationId).installedAt = anchor;
    await service.runCycle({ accountId: 'account-a', maxObligations: 1, maxWorkerIterations: 1 });
    const obligation = (await store.listObligations('account-a'))[0];
    const revision = (await store.listRevisions(obligation.reporting_obligation_id))[0];

    // One function reference in both slots: exact reads delegate to the
    // ledger, cumulative reads return an ordinary creative-bearing delivery.
    const shared = async (request, context) =>
      request.reporting_revision_id
        ? service.platform.getMediaBuyDelivery(request, context)
        : {
            reporting_period: { start: '2026-09-01', end: '2026-09-02' },
            currency: 'USD',
            media_buy_deliveries: [
              { media_buy_id: 'media-buy-account-a', creative_id: 'creative-1', format_kind: 'display_300x250' },
            ],
          };
    const server = createAdcpServerFromPlatform(
      {
        capabilities: { specialisms: [], config: {} },
        accounts: {
          resolution: 'explicit',
          resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
          upsert: async () => [],
        },
        sales: { getMediaBuyDelivery: shared },
        reporting: {
          capabilities: service.capabilities,
          getReportingStatus: service.platform.getReportingStatus,
          getMediaBuyDelivery: shared,
        },
      },
      {
        name: 'shared-delivery-handler-test',
        version: '1.0.0',
        adcpVersion: '3.2.1',
        // Projection, not schema validation, is the behavior under test.
        validation: { requests: 'off', responses: 'off' },
      }
    );

    const cumulative = await server.dispatchTestRequest(
      {
        method: 'tools/call',
        params: {
          name: 'get_media_buy_delivery',
          arguments: {
            account: { account_id: 'account-a' },
            media_buy_ids: ['media-buy-account-a'],
            start_date: '2026-09-01',
            end_date: '2026-09-02',
          },
        },
      },
      { authInfo: { clientId: 'buyer-a' } }
    );
    assert.equal(cumulative.isError, true, 'an unbound delivery read must still be projected');
    assert.equal(cumulative.structuredContent.adcp_error.code, 'INVALID_REQUEST');

    const exact = await server.dispatchTestRequest(
      {
        method: 'tools/call',
        params: {
          name: 'get_media_buy_delivery',
          arguments: {
            account: { account_id: 'account-a' },
            reporting_revision_id: revision.reporting_revision_id,
          },
        },
      },
      { authInfo: { clientId: 'buyer-a' } }
    );
    assert.notEqual(exact.isError, true, JSON.stringify(exact.structuredContent));
    assert.deepEqual(exact.structuredContent.reporting_rows, rows);
  });

  test('refuses schedule semantics the installed executor cannot satisfy', async () => {
    const context = { account: { id: 'account-a', ctx_metadata: {} } };

    // Alignment the service does not generate periods for. Refused at
    // construction so discovery never advertises an uninstallable schedule.
    assert.throws(
      () => zonedFixture('UTC', { alignment: 'billing_cycle' }),
      /cannot honor 'billing_cycle' period alignment/
    );
    // account_timezone periods follow each account's zone, which only the subscription engine
    // resolves; without a subscriptions block nothing could ever owe them.
    assert.throws(
      () => zonedFixture('UTC', { alignment: 'account_timezone' }),
      /'account_timezone' period alignment only on the subscription path/
    );

    // UTC-aligned offerings need a zero-offset source timezone, and the zone is
    // pinned, so this is decidable before the offering is ever published.
    assert.throws(() => zonedFixture('Asia/Kolkata', { alignment: 'utc' }), /UTC offset is zero/);
    assert.throws(
      () =>
        zonedFixture('Asia/Kolkata', {
          alignment: 'utc',
          periodDuration: 'PT5M',
          minimumWindow: 'PT5M',
        }),
      /UTC offset is zero/
    );

    const realNow = Date.now;
    try {
      for (const now of ['2026-01-15T12:00:00.000Z', '2026-07-15T12:00:00.000Z']) {
        Date.now = () => Date.parse(now);
        assert.throws(
          () =>
            zonedFixture('Europe/London', {
              alignment: 'utc',
              periodDuration: 'PT5M',
              minimumWindow: 'PT5M',
            }),
          /UTC offset is zero/,
          `UTC alignment must reject a seasonally nonzero source timezone when checked in ${now}`
        );
      }
    } finally {
      Date.now = realNow;
    }

    assert.doesNotThrow(
      () =>
        zonedFixture('Australia/Lord_Howe', {
          periodDuration: 'PT1H',
          minimumWindow: 'PT1H',
        }),
      'source-local hourly periods are regenerated from each local day across a 30-minute offset change'
    );

    // An anchor off the protocol period boundary: the executor refuses every
    // slice, so the generation must never install.
    const noonAnchored = serviceFixture();
    await assert.rejects(
      noonAnchored.service.installConfiguration(
        configuration({
          schedule: {
            anchor: '2026-09-01T12:00:00.000Z',
            periodMilliseconds: 86_400_000,
            deliverySlaMilliseconds: 0,
            recoveryWindowMilliseconds: 86_400_000,
          },
        }),
        context
      ),
      /is not on a 'source_timezone' period boundary/
    );

    // A delivery offering that pins a period timezone its source offering does
    // not declare is now refused before it can be advertised.
    assert.throws(
      () => zonedFixture('Asia/Kolkata', { periodTimezone: 'UTC' }),
      /pins a period timezone its source offering does not declare/
    );

    assert.throws(
      () => zonedFixture('America/New_York', { periodDuration: 'PT24H' }),
      /UTC offset|schedule-origin offset/,
      'an elapsed PT24H grid cannot hold local midnight in a DST zone'
    );

    // The same zone behind an account_resolved policy is unknown until install,
    // so install-time validation is what has to catch it.
    const lateDst = zonedFixture('America/New_York', { accountResolved: true, periodDuration: 'PT24H' });
    await assert.rejects(
      lateDst.service.installConfiguration(
        configuration({
          expectedSourceTimezone: 'America/New_York',
          schedule: {
            anchor: '2026-01-01T05:00:00.000Z',
            periodMilliseconds: 86_400_000,
            deliverySlaMilliseconds: 0,
            recoveryWindowMilliseconds: 86_400_000,
          },
        }),
        context
      ),
      /UTC offset|schedule-origin offset/
    );

    // A historical anchor whose offset change lands between the anchor and the
    // periods being generated now. Asia/Almaty held UTC+6 through 2023 and
    // moved to UTC+5 on 2024-03-01, so a 2022 generation looks stable for its
    // first year and every currently generated boundary sits at 23:00 local.
    const almaty = zonedFixture('Asia/Almaty', { accountResolved: true, periodDuration: 'PT24H' });
    await assert.rejects(
      almaty.service.installConfiguration(
        configuration({
          expectedSourceTimezone: 'Asia/Almaty',
          schedule: {
            anchor: '2021-12-31T18:00:00.000Z', // 2022-01-01T00:00 +06:00
            periodMilliseconds: 86_400_000,
            deliverySlaMilliseconds: 0,
            recoveryWindowMilliseconds: 86_400_000,
          },
        }),
        context
      ),
      /UTC offset|schedule-origin offset/,
      'validation must reach from the anchor through the periods being generated now'
    );

    // Positive controls: a fixed-offset non-UTC zone installs both at a recent
    // boundary and at the protocol's own 1970 local-midnight origin, which is
    // exactly what a spec-following adopter sends. The rule is "no offset
    // change", not "UTC only" or "recent anchors only".
    const kolkata = zonedFixture('Asia/Kolkata');
    for (const anchor of ['2026-09-01T18:30:00.000Z', '1969-12-31T18:30:00.000Z']) {
      const installed = await kolkata.service.installConfiguration(
        configuration({
          delivery_config_id: `delivery-config-${anchor}`,
          expectedSourceTimezone: 'Asia/Kolkata',
          schedule: {
            anchor,
            periodMilliseconds: 86_400_000,
            deliverySlaMilliseconds: 0,
            recoveryWindowMilliseconds: 86_400_000,
          },
        }),
        context
      );
      assert.equal(installed.sourceTimezone, 'Asia/Kolkata');
    }
  });

  test('plans every elapsed PT5M period across a source-timezone spring-forward day', async () => {
    const start = '2026-03-08T05:00:00.000Z';
    const end = '2026-03-09T04:00:00.000Z';
    const { service } = zonedFixture('America/New_York', {
      periodDuration: 'PT5M',
      minimumWindow: 'PT5M',
      retentionDays: 400,
    });
    await service.installConfiguration(
      configuration({
        expectedSourceTimezone: 'America/New_York',
        schedule: {
          anchor: new Date(reportingScheduleOriginV1('source_timezone', 'America/New_York')).toISOString(),
          periodMilliseconds: 300_000,
          deliverySlaMilliseconds: 0,
          recoveryWindowMilliseconds: 86_400_000,
        },
      }),
      { account: { id: 'account-a', ctx_metadata: {} }, historyStart: start }
    );

    const planned = await service.producer.planObligations(new Date(end), {
      account_id: 'account-a',
      maxObligations: 1_000,
    });

    assert.equal(planned.length, 276);
    assert.ok(planned.every(obligation => Date.parse(obligation.period.end) <= Date.parse(end)));
  });

  test('anchors source-local sub-day grids at each local day start', async () => {
    const cases = [
      {
        zone: 'Asia/Singapore',
        duration: 'PT1H',
        periodMilliseconds: 3_600_000,
        start: '2026-11-30T16:00:00.000Z',
        end: '2026-12-01T16:00:00.000Z',
        expected: 24,
      },
      {
        zone: 'Asia/Kathmandu',
        duration: 'PT30M',
        periodMilliseconds: 1_800_000,
        start: '2026-11-30T18:15:00.000Z',
        end: '2026-12-01T18:15:00.000Z',
        expected: 48,
      },
      {
        zone: 'Africa/Monrovia',
        duration: 'PT5M',
        periodMilliseconds: 300_000,
        start: '2026-12-01T00:00:00.000Z',
        end: '2026-12-02T00:00:00.000Z',
        expected: 288,
      },
    ];

    for (const fixture of cases) {
      const { service } = zonedFixture(fixture.zone, {
        periodDuration: fixture.duration,
        minimumWindow: fixture.duration,
        retentionDays: 400,
      });
      await service.installConfiguration(
        configuration({
          delivery_config_id: `delivery-config-${fixture.zone}`,
          expectedSourceTimezone: fixture.zone,
          schedule: {
            anchor: new Date(reportingScheduleOriginV1('source_timezone', fixture.zone)).toISOString(),
            periodMilliseconds: fixture.periodMilliseconds,
            deliverySlaMilliseconds: 0,
            recoveryWindowMilliseconds: 86_400_000,
          },
        }),
        { account: { id: 'account-a', ctx_metadata: {} }, historyStart: fixture.start }
      );

      const planned = await service.producer.planObligations(new Date(fixture.end), {
        account_id: 'account-a',
        maxObligations: 1_000,
      });
      assert.equal(planned.length, fixture.expected, fixture.zone);
      assert.equal(planned[0].period.start, fixture.start, fixture.zone);
      assert.equal(planned.at(-1).period.end, fixture.end, fixture.zone);
    }
  });

  test('commits and pages 300 zero-row PT5M revisions for a fall-back account-day', async () => {
    const start = '2026-11-01T04:00:00.000Z';
    const end = '2026-11-02T05:00:00.000Z';
    const { service, store } = zonedFixture('America/New_York', {
      periodDuration: 'PT5M',
      minimumWindow: 'PT5M',
      retentionDays: 400,
      evictSettled: true,
      windowFetch: true,
    });
    await service.installConfiguration(
      configuration({
        expectedSourceTimezone: 'America/New_York',
        schedule: {
          anchor: new Date(reportingScheduleOriginV1('source_timezone', 'America/New_York')).toISOString(),
          periodMilliseconds: 300_000,
          deliverySlaMilliseconds: 0,
          recoveryWindowMilliseconds: 86_400_000,
        },
      }),
      { account: { id: 'account-a', ctx_metadata: {} }, historyStart: start }
    );
    assert.equal(
      (
        await service.producer.planObligations(new Date(Date.parse(start) + 300_000 - 1), {
          account_id: 'account-a',
        })
      ).length,
      0,
      'the first PT5M obligation is not exposed before its period ends'
    );

    const cycle = await service.runCycle({
      accountId: 'account-a',
      now: new Date(end),
      maxObligations: 300,
      maxWorkerIterations: 300,
      maxHistorySlicesPerSource: 300,
    });
    assert.equal(cycle.planned, 300);
    assert.equal(cycle.revisionsCommitted, 300, JSON.stringify(cycle));
    store.ledgerAsOf = new Date(Date.parse(end) + 1).toISOString();

    const periodIds = new Set();
    const revisionIds = new Set();
    let cursor;
    do {
      const status = await service.platform.getReportingStatus(
        {
          account: { account_id: 'account-a' },
          view: 'periods',
          period: { start, end },
          pagination: { max_results: 100, ...(cursor ? { cursor } : {}) },
        },
        { account: { id: 'account-a' }, agent: { agent_url: 'https://buyer.example' } }
      );
      assert.equal(status.pagination.total_count, 600);
      for (const period of status.periods) periodIds.add(period.reporting_obligation_id);
      for (const revision of status.revisions) {
        revisionIds.add(revision.reporting_revision_id);
        assert.equal(revision.row_count, 0);
      }
      cursor = status.pagination.has_more ? status.pagination.cursor : undefined;
    } while (cursor);

    assert.equal(periodIds.size, 300);
    assert.equal(revisionIds.size, 300);
  });

  test('keeps a legacy cumulative delivery handler reachable after installing reporting', async () => {
    // A reporting-only platform: no native sales/lifecycle delivery, so the
    // adopter's own handler is still the one that serves cumulative reads.
    const { service } = serviceFixture();
    const seen = [];
    const server = createAdcpServerFromPlatform(
      service.install({
        capabilities: { specialisms: [], config: {} },
        accounts: {
          resolution: 'explicit',
          resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
          upsert: async () => [],
        },
      }),
      {
        name: 'legacy-cumulative-delivery-test',
        version: '1.0.0',
        adcpVersion: '3.2.1',
        validation: { requests: 'off', responses: 'off' },
        legacyHandlers: {
          mediaBuy: {
            getMediaBuyDelivery: async request => {
              seen.push(request.media_buy_ids);
              return {
                reporting_period: { start: '2026-09-01', end: '2026-09-02' },
                currency: 'USD',
                media_buy_deliveries: [],
              };
            },
          },
        },
      }
    );

    const cumulative = await server.dispatchTestRequest(
      {
        method: 'tools/call',
        params: {
          name: 'get_media_buy_delivery',
          arguments: {
            account: { account_id: 'account-a' },
            media_buy_ids: ['media-buy-account-a'],
            start_date: '2026-09-01',
            end_date: '2026-09-02',
          },
        },
      },
      { authInfo: { clientId: 'buyer-a' } }
    );
    assert.notEqual(cumulative.isError, true, JSON.stringify(cumulative.structuredContent));
    assert.deepEqual(seen, [['media-buy-account-a']], 'installing reporting must not shadow the legacy handler');

    // The reporting ledger still owns exact revision reads.
    const exact = await server.dispatchTestRequest(
      {
        method: 'tools/call',
        params: {
          name: 'get_media_buy_delivery',
          arguments: { account: { account_id: 'account-a' }, reporting_revision_id: 'revision-unknown' },
        },
      },
      { authInfo: { clientId: 'buyer-a' } }
    );
    assert.equal(seen.length, 1, 'an exact revision read must not reach the legacy handler');
    assert.equal(exact.isError, true);
  });

  test('projects an installed source_timezone schedule as itself, not billing_cycle', async () => {
    const { service, store } = serviceFixture();
    const now = new Date();
    const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const anchor = new Date(boundary - 86_400_000).toISOString();
    const input = configuration();
    input.schedule.anchor = anchor;
    const installed = await service.installConfiguration(input, {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    store.configurations.get(installed.configurationId).installedAt = anchor;
    await service.runCycle({ accountId: 'account-a', maxObligations: 1, maxWorkerIterations: 1 });

    const status = await service.platform.getReportingStatus(
      { account: { account_id: 'account-a' }, view: 'periods' },
      { account: { id: 'account-a' }, agent: { agent_url: 'https://buyer.example' } }
    );
    const [obligation] = status.periods;
    // installed_schedule_match: the status must echo exactly what was
    // installed. A source_timezone offering must not be reported as `utc`
    // merely because a UTC source clock also sits on the UTC origin, and P1D
    // must not be re-expressed as PT86400S.
    assert.equal(obligation.schedule.alignment, 'source_timezone');
    assert.equal(obligation.schedule.period_duration, 'P1D');
    assert.equal(obligation.schedule.period_timezone, 'UTC');
    assert.equal(obligation.schedule.period_anchor, undefined, 'period_anchor is forbidden outside billing_cycle');
    assert.equal(
      obligation.schedule.delivery_sla,
      service.capabilities.offerings[0].schedule.delivery_sla,
      'the echoed SLA must match the advertised offering'
    );
  });

  test('refuses an official delivery SLA the source cannot finalize within', async () => {
    const infeasible = adapter();
    const { cadence, ...sourceOffering } = infeasible.sourceOffering;
    infeasible.sourceOffering = {
      ...sourceOffering,
      publicationClass: 'AUTHORITATIVE',
      finalization: {
        // Finalizes 01:00 source-local the same day. The typical publish lag is
        // PT15M, but the worst case is PT6H — so the honest floor is 7h, and a
        // PT2H SLA is only ever met on a good day.
        schedule: { sourceLocalReadyTime: '01:00', daysAfterPeriodEnd: 0 },
        expectedAvailabilityLag: 'PT15M',
        worstCaseAvailabilityLag: 'PT6H',
        triggerSupport: cadence.triggerSupport,
        correctionWindow: 'P7D',
        correctionPolicy: 'immutable_correction',
      },
      revisionSemantics: 'official_with_declared_correction_policy',
    };
    infeasible.deliveryOffering.supported_finality = ['official'];
    infeasible.deliveryOffering.schedule.delivery_sla = 'PT2H';
    assert.throws(
      () => serviceFixture({ adapters: { fixture: infeasible } }),
      /shorter than the source can finalize and publish/,
      'the expected lag is not the promise; the worst case is'
    );

    // Widening the advertised SLA past the worst-case publish makes it honest.
    infeasible.deliveryOffering.schedule.delivery_sla = 'PT7H';
    const feasible = serviceFixture({ adapters: { fixture: infeasible } });
    assert.equal(feasible.service.capabilities.offerings[0].schedule.delivery_sla, 'PT7H');
  });

  test('applies per-account budgets and rotates tenants in deployment-wide mode', async () => {
    const { service } = serviceFixture({ resolveCurrency: () => 'USD' });
    for (const id of ['account-a', 'account-b', 'account-c']) {
      const installed = await service.installConfiguration(configuration(), {
        account: { id, ctx_metadata: {} },
      });
      assert.equal(installed.account.account_id, id);
    }

    const passes = [];
    let current = [];
    service.producer.planObligations = async (_now, options) => {
      current.push([options?.account_id, options?.maxObligations]);
      return [];
    };
    service.producer.runWorker = async options => {
      assert.equal(options?.maxIterations, 7, 'per-account worker budget must reach the worker');
      return { claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 };
    };

    service.start({
      intervalMilliseconds: 60,
      deploymentWide: true,
      maxObligationsPerAccount: 5,
      maxWorkerIterationsPerAccount: 7,
    });
    while (passes.length < 2) {
      await new Promise(resolve => setTimeout(resolve, 20));
      if (current.length >= 3) {
        passes.push(current.slice(0, 3));
        current = current.slice(3);
      }
    }
    await service.stop();

    // Every tenant gets its own bounded cycle, not one global sweep.
    for (const pass of passes) {
      assert.deepEqual(
        pass.map(entry => entry[1]),
        [5, 5, 5],
        'the per-account obligation budget must be applied per account'
      );
      assert.deepEqual(
        [...pass.map(entry => entry[0])].sort(),
        ['account-a', 'account-b', 'account-c'],
        'a deployment-wide pass must still cover every tenant'
      );
    }
    assert.notDeepEqual(
      passes[0].map(entry => entry[0]),
      passes[1].map(entry => entry[0]),
      'the starting tenant must rotate so a fixed order cannot starve'
    );
  });

  test('refuses a keyless generation replay once a second adapter is installed', async () => {
    const { service, store } = serviceFixture();
    const context = { account: { id: 'account-a', ctx_metadata: {} } };
    const input = configuration();
    const { expectedCurrency, expectedSourceTimezone, sourceSettings, ...ledgerInput } = input;
    await service.producer.installConfiguration({
      ...ledgerInput,
      account: { account_id: 'account-a' },
      sourceScope: { network_id: 'network-account-a' },
      sourceTimezone: 'UTC',
      sourceSettings: { ...sourceSettings, currency: 'USD' },
      contract: structuredClone(redactedReportingSourceOfferingV1.contract),
      constituents: [authorizedConstituent('account-a')],
      mediaBuyIds: ['media-buy-account-a'],
    });

    // A second adapter means the sole-adapter fallback no longer resolves, so a
    // keyless generation could never route. Refuse rather than replay it into a
    // configuration whose every execute and read would fail.
    const second = adapter();
    second.sourceOffering.offeringId = 'fixture-daily-snapshot-two';
    second.deliveryOffering.offering_id = 'fixture-daily-snapshot-two';
    const multi = serviceFixture({ store, adapters: { fixture: adapter(), other: second } });
    await assert.rejects(
      multi.service.installConfiguration(configuration(), context),
      /cannot be routed with multiple adapters installed/
    );

    // The single-adapter deployment still replays it.
    const replayed = await service.installConfiguration(configuration(), context);
    assert.deepEqual(replayed.sourceScope, { network_id: 'network-account-a' });
  });

  test('refuses constituent lineage that contradicts its product binding', async () => {
    const context = { account: { id: 'account-a', ctx_metadata: {} } };
    const contradictions = [
      [
        constituent => {
          constituent.productBinding.mediaBuyId = 'media-buy-account-b';
        },
        /mediaBuyId contradicts its product binding/,
      ],
      [
        constituent => {
          constituent.productBinding.productId = 'other-product';
        },
        /productId contradicts its product binding/,
      ],
    ];
    for (const [mutate, expected] of contradictions) {
      const { service } = serviceFixture({
        resolveCoverage: account => {
          const constituent = authorizedConstituent(account.id);
          mutate(constituent);
          return { constituents: [constituent] };
        },
      });
      await assert.rejects(service.installConfiguration(configuration(), context), expected);
    }
  });

  test('installs package items bound to authorized media buys', async () => {
    const broad = adapter();
    broad.sourceOffering.applicability = {
      ...broad.sourceOffering.applicability,
      constituentKinds: ['media_buy', 'package_item'],
    };
    broad.sourceOffering.dimensions.push({ name: 'package_id', support: 'exact' });
    broad.deliveryOffering.reporting_profile.primary_keys.push('package_id');
    broad.fetchSlice = (request, context) => ({
      reporting_period: { start: request.start_date, end: request.end_date },
      currency: context.sourceSettings.currency,
      reporting_rows: [
        { media_buy_id: 'media-buy-account-a', package_id: 'package-1', impressions: 10, spend: '1.25' },
      ],
      availability_evidence: {
        version: '1.0',
        cells: request.constituents.flatMap(constituent =>
          request.requested_metrics.map(metric => ({
            constituent_id: constituent.constituent_id,
            metric,
            status: 'present',
            data_through: request.end_date,
          }))
        ),
      },
    });
    const [template] = redactedReportingSourceRequestV1().coverage.constituents;
    const mediaBuyConstituent = authorizedConstituent('account-a');
    const packageConstituent = {
      constituentId: 'constituent-package',
      constituentKind: 'package_item',
      productId: template.productId,
      packageId: 'package-1',
      productBinding: {
        ...structuredClone(template.productBinding),
        bindingKind: 'package_item_product',
        packageId: 'package-1',
        mediaBuyId: undefined,
      },
    };
    delete packageConstituent.productBinding.mediaBuyId;

    const trustedPackageBindings = [
      { constituentId: packageConstituent.constituentId, mediaBuyId: mediaBuyConstituent.mediaBuyId },
    ];
    let resolvedPackageBindings = [];
    const packaged = serviceFixture({
      adapters: { fixture: broad },
      resolveCoverage: () => ({
        constituents: [mediaBuyConstituent, packageConstituent],
        packageBindings: resolvedPackageBindings,
      }),
    });
    const input = configuration({ requestedDimensions: ['media_buy_id', 'package_id'] });
    const now = new Date();
    const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const anchor = new Date(boundary - 86_400_000).toISOString();
    input.schedule.anchor = anchor;
    const callerContext = { account: { id: 'account-a', ctx_metadata: {} } };
    await assert.rejects(
      packaged.service.installConfiguration(input, callerContext),
      /bind every package_item constituent/
    );
    resolvedPackageBindings = trustedPackageBindings;
    await assert.rejects(
      packaged.service.installConfiguration({ ...input, packageBindings: trustedPackageBindings }, callerContext),
      /packageBindings/
    );
    await assert.rejects(
      packaged.service.installConfiguration({ ...input, requestedDimensions: ['media_buy_id'] }, callerContext),
      /package_id/
    );
    const installed = await packaged.service.installConfiguration(input, {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    assert.deepEqual(installed.packageBindings, [
      { constituentId: packageConstituent.constituentId, mediaBuyId: mediaBuyConstituent.mediaBuyId },
    ]);
    packaged.store.configurations.get(installed.configurationId).installedAt = anchor;
    const cycle = await packaged.service.runCycle({
      accountId: 'account-a',
      maxObligations: 1,
      maxWorkerIterations: 1,
    });
    assert.equal(cycle.revisionsCommitted, 1);
    const [obligation] = await packaged.store.listObligations('account-a');
    assert.deepEqual(obligation.packageBindings, installed.packageBindings);
    const [revision] = await packaged.store.listRevisions(obligation.reporting_obligation_id);
    assert.deepEqual(revision.wireRevision.coverage.package_ids, ['package-1']);
    assert.deepEqual(revision.wireRevision.coverage.covered_package_ids, ['package-1']);
    const status = await packaged.service.platform.getReportingStatus(
      { account: { account_id: 'account-a' }, view: 'periods' },
      { account: { id: 'account-a' }, agent: { agent_url: 'https://buyer.example' } }
    );
    assert.deepEqual(status.periods[0].coverage.covered_package_ids, ['package-1']);
    const summary = await packaged.service.platform.getReportingStatus(
      { account: { account_id: 'account-a' }, view: 'summary' },
      { account: { id: 'account-a' }, agent: { agent_url: 'https://buyer.example' } }
    );
    assert.deepEqual(summary.coverage.covered_package_ids, ['package-1']);
  });

  test('accepts the same package ID bound separately to two media buys', async () => {
    const broad = adapter();
    broad.sourceOffering.applicability = {
      ...broad.sourceOffering.applicability,
      constituentKinds: ['media_buy', 'package_item'],
    };
    broad.sourceOffering.dimensions.push({ name: 'package_id', support: 'exact' });
    broad.deliveryOffering.reporting_profile.primary_keys.push('package_id');
    const [template] = redactedReportingSourceRequestV1().coverage.constituents;
    const firstBuy = authorizedConstituent('account-a');
    const secondBuy = structuredClone(firstBuy);
    secondBuy.constituentId = 'constituent-second-buy';
    secondBuy.mediaBuyId = 'media-buy-account-b';
    secondBuy.productBinding.mediaBuyId = secondBuy.mediaBuyId;
    const packageFor = (constituentId, bindingId) => ({
      constituentId,
      constituentKind: 'package_item',
      productId: template.productId,
      packageId: 'shared-package',
      productBinding: {
        bindingKind: 'package_item_product',
        bindingId,
        bindingVersion: 1,
        bindingSha256: 'a'.repeat(64),
        owner: 'caller',
        productId: template.productId,
        packageId: 'shared-package',
      },
    });
    const firstPackage = packageFor('a-package-constituent', 'binding-first-package');
    const secondPackage = packageFor('B-package-constituent', 'binding-second-package');
    const packaged = serviceFixture({
      adapters: { fixture: broad },
      resolveCoverage: () => ({
        constituents: [firstBuy, secondBuy, firstPackage, secondPackage],
        packageBindings: [
          { constituentId: firstPackage.constituentId, mediaBuyId: firstBuy.mediaBuyId },
          { constituentId: secondPackage.constituentId, mediaBuyId: secondBuy.mediaBuyId },
        ],
      }),
    });
    const installed = await packaged.service.installConfiguration(
      configuration({ requestedDimensions: ['media_buy_id', 'package_id'] }),
      { account: { id: 'account-a', ctx_metadata: {} } }
    );
    assert.deepEqual(installed.packageBindings, [
      { constituentId: secondPackage.constituentId, mediaBuyId: secondBuy.mediaBuyId },
      { constituentId: firstPackage.constituentId, mediaBuyId: firstBuy.mediaBuyId },
    ]);
  });

  test('still checks offset behavior for an anchor beyond the forward horizon', async () => {
    const context = { account: { id: 'account-a', ctx_metadata: {} } };
    // A 2030 anchor sits past now + forward horizon. Ending the scan at
    // "now + horizon" would put the span end before its start, so the loop body
    // would never run and a DST zone would install.
    for (const timezone of ['America/Santiago', 'Australia/Sydney']) {
      const zone = zonedFixture(timezone, { accountResolved: true, periodDuration: 'PT24H' });
      await assert.rejects(
        zone.service.installConfiguration(
          configuration({
            expectedSourceTimezone: timezone,
            schedule: {
              anchor: protocolBoundaryAfter(timezone, '2030-01-01T00:00:00.000Z'),
              periodMilliseconds: 86_400_000,
              deliverySlaMilliseconds: 0,
              recoveryWindowMilliseconds: 86_400_000,
            },
          }),
          context
        ),
        /UTC offset|schedule-origin offset/,
        `${timezone} observes DST and must be refused even when anchored in the future`
      );
    }
  });

  test('refuses a period wider than the executor can fetch in one request', async () => {
    // P2D sits inside the offering's declared window bounds but above the
    // executor's per-request ceiling, so every execution would fail.
    const wide = adapter();
    wide.sourceOffering.windowing = {
      ...wide.sourceOffering.windowing,
      minimumWindow: 'P1D',
      maximumWindow: 'P2D',
    };
    wide.sourceOffering.sourceExecution = {
      ...wide.sourceOffering.sourceExecution,
      maximumWindowDaysPerRequest: 1,
    };
    wide.deliveryOffering.schedule.period_duration = 'P2D';
    assert.throws(
      () => serviceFixture({ adapters: { fixture: wide } }),
      /maximumWindowDaysPerRequest/,
      'a period no single request can cover must fail at install, not at every execution'
    );

    // Raising the executor ceiling to match makes the same period installable.
    wide.sourceOffering.sourceExecution = {
      ...wide.sourceOffering.sourceExecution,
      maximumWindowDaysPerRequest: 2,
    };
    const ok = serviceFixture({ adapters: { fixture: wide } });
    assert.equal(ok.service.capabilities.offerings[0].schedule.period_duration, 'P2D');
  });

  test('deployment-wide planning keeps the next account continuous while a source spans a PT5M boundary', async () => {
    const { service, store } = serviceFixture({ resolveCurrency: () => 'USD' });
    const periodMilliseconds = 300_000;
    const start = Date.now() - 60_000;
    const period = { start: new Date(start).toISOString(), end: new Date(start + periodMilliseconds).toISOString() };
    for (const id of ['account-a', 'account-b']) {
      const installed = await service.installConfiguration(configuration(), { account: { id, ctx_metadata: {} } });
      // Only A has an elapsed period to fetch. B needs its open period reserved before A's fetch returns.
      const anchor = new Date(id === 'account-a' ? start - periodMilliseconds : start).toISOString();
      Object.assign(store.configurations.get(installed.configurationId), {
        installedAt: anchor,
        schedule: { anchor, periodMilliseconds, deliverySlaMilliseconds: 0, recoveryWindowMilliseconds: 86_400_000 },
      });
    }

    const workers = [];
    service.producer.runWorker = async options => {
      workers.push(options.account_id);
      await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
      return { claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 };
    };
    service.start({ intervalMilliseconds: 60_000, deploymentWide: true });
    try {
      for (let tick = 0; tick < 200 && !workers.length; tick += 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.deepEqual(workers, ['account-a']);
      store.ledgerAsOf = new Date(start + periodMilliseconds + 1).toISOString();
      const account = { account_id: 'account-b' };
      const status = await createReportingStatusHandler(store)({ account, view: 'periods', period }, { account });
      assert.equal(status.status, 'completed');
      const obligations = await store.listObligations('account-b');
      assert.equal(obligations.length, 1);
      assert.equal(obligations[0].nextAttemptAt, period.end);
    } finally {
      await service.stop();
    }
    assert.deepEqual(workers, ['account-a'], 'shutdown leaves queued accounts for another pass');
  });

  test('deployment-wide planning keeps later closes readable while a worker is still publishing', async t => {
    const start = Date.parse('2026-12-20T04:50:00Z');
    const interval = 300_000;
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
    const { service, store } = serviceFixture({ resolveCurrency: () => 'USD' });
    const account = { account_id: 'account-b' };
    const install = async (id, duration, anchor, supersededAt) => {
      const installed = await service.installConfiguration(configuration({ delivery_config_id: id }), {
        account: { id: id === 'publisher' ? 'account-a' : account.account_id, ctx_metadata: {} },
      });
      const at = new Date(anchor).toISOString();
      Object.assign(store.configurations.get(installed.configurationId), {
        installedAt: at,
        supersededAt,
        schedule: {
          anchor: at,
          periodMilliseconds: duration,
          deliverySlaMilliseconds: 0,
          recoveryWindowMilliseconds: 86_400_000,
        },
      });
    };
    await install('publisher', interval, start - interval);
    await install('pacing', interval, start);
    await install('ending', interval, start, new Date(start + interval + 1).toISOString());
    await install('daily', 86_400_000, start + 2 * interval - 86_400_000);
    const workers = [];
    service.producer.runWorker = async options => {
      workers.push(options.account_id);
      await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
      return { claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 };
    };
    const tick = async () => {
      t.mock.timers.tick(60_000);
      await new Promise(resolve => setImmediate(resolve));
    };
    service.start({ deploymentWide: true, intervalMilliseconds: 60_000 });
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(workers, ['account-a']);
      const scans = t.mock.method(store, 'listObligations');
      for (let minute = 0; minute < 6; minute++) await tick();
      assert.equal(scans.mock.callCount(), 0);
      const pending = [...store.obligations.values()].filter(
        row => row.delivery_config_id === 'pacing' && row.periodOrdinal === 1
      );
      assert.equal(pending.length, 1);
      assert.equal(pending[0].nextAttemptAt, new Date(start + 2 * interval).toISOString());
      for (let minute = 6; minute < 11; minute++) await tick();
      assert.equal(scans.mock.callCount(), 0);
      store.ledgerAsOf = new Date().toISOString();
      const period = { start: new Date(start).toISOString(), end: new Date(start + 2 * interval).toISOString() };
      const status = await createReportingStatusHandler(store)({ account, view: 'periods', period }, { account });
      assert.equal(status.status, 'completed');
      const rows = await store.listObligations(account.account_id);
      assert.deepEqual(
        rows
          .filter(row => row.delivery_config_id === 'pacing')
          .map(row => row.periodOrdinal)
          .sort(),
        [0, 1, 2]
      );
      assert.deepEqual(
        rows
          .filter(row => row.delivery_config_id === 'ending')
          .map(row => row.periodOrdinal)
          .sort(),
        [0, 1]
      );
      assert.equal(rows.filter(row => row.delivery_config_id === 'daily' && row.periodOrdinal === 0).length, 1);
      assert.deepEqual(workers, ['account-a']);
    } finally {
      await service.stop();
    }
    const count = store.obligations.size;
    for (let minute = 0; minute < 5; minute++) await tick();
    assert.equal(store.obligations.size, count);
    assert.deepEqual(workers, ['account-a']);
  });

  test('deployment-wide planning and execution failures stay scoped to their accounts', async t => {
    const { service } = serviceFixture({ resolveCurrency: () => 'USD' });
    for (const id of ['account-a', 'account-b', 'account-c']) {
      await service.installConfiguration(configuration(), { account: { id, ctx_metadata: {} } });
    }
    const errors = [];
    const workers = [];
    service.producer.planObligations = async (_now, options) => {
      if (options.account_id === 'account-b') throw new Error('B planning failed');
      return [];
    };
    service.producer.runWorker = async options => {
      workers.push(options.account_id);
      if (options.account_id === 'account-a') throw new Error('A execution failed');
      return { claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 };
    };
    t.after(() => service.stop());
    service.start({ intervalMilliseconds: 60_000, deploymentWide: true, onError: error => errors.push(error.message) });
    for (let tick = 0; tick < 200 && workers.length < 2; tick += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.deepEqual(errors, ['B planning failed', 'A execution failed']);
    assert.deepEqual(workers, ['account-a', 'account-c']);
  });

  test('rotates tenants under the producer default cap, not only explicit budgets', async () => {
    const { service } = serviceFixture({ resolveCurrency: () => 'USD' });
    for (const id of ['account-a', 'account-b']) {
      await service.installConfiguration(configuration(), { account: { id, ctx_metadata: {} } });
    }

    // account-a has far more due work than one pass can drain; account-b has
    // one obligation. Under a single deployment-wide sweep with the producer's
    // default cap, account-a consumes the pass every time and account-b never
    // produces.
    const planned = [];
    service.producer.planObligations = async (_now, options) => {
      planned.push(options?.account_id);
      return options?.account_id === 'account-a' ? new Array(1_000).fill({}) : [{}];
    };
    service.producer.runWorker = async () => ({ claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 });

    service.start({ intervalMilliseconds: 20, deploymentWide: true });
    for (let tick = 0; tick < 300 && planned.length < 6; tick += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await service.stop();

    assert.ok(planned.length >= 4, `expected repeated passes, saw ${planned.length}`);
    assert.ok(planned.includes('account-b'), 'the smaller tenant must still be planned');
    const firstOfEachPass = [planned[0], planned[2]];
    assert.notDeepEqual(firstOfEachPass[0], firstOfEachPass[1], 'the starting tenant must rotate between passes');
  });

  test('composes the reporting/legacy delivery split under strict merge-seam mode', async () => {
    const { service } = serviceFixture();
    const seen = [];
    // strict mode rejects an un-migrated override. This split is deliberate —
    // the ledger owns exact revision reads, the adopter owns cumulative ones —
    // so it must compose rather than be reported as a collision.
    const server = createAdcpServerFromPlatform(
      service.install({
        capabilities: { specialisms: [], config: {} },
        accounts: {
          resolution: 'explicit',
          resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
          upsert: async () => [],
        },
      }),
      {
        name: 'strict-merge-seam-test',
        version: '1.0.0',
        adcpVersion: '3.2.1',
        validation: { requests: 'off', responses: 'off' },
        mergeSeam: 'strict',
        legacyHandlers: {
          mediaBuy: {
            getMediaBuyDelivery: async request => {
              seen.push(request.media_buy_ids);
              return {
                reporting_period: { start: '2026-09-01', end: '2026-09-02' },
                currency: 'USD',
                media_buy_deliveries: [],
              };
            },
          },
        },
      }
    );

    const cumulative = await server.dispatchTestRequest(
      {
        method: 'tools/call',
        params: {
          name: 'get_media_buy_delivery',
          arguments: {
            account: { account_id: 'account-a' },
            media_buy_ids: ['media-buy-account-a'],
            start_date: '2026-09-01',
            end_date: '2026-09-02',
          },
        },
      },
      { authInfo: { clientId: 'buyer-a' } }
    );
    assert.notEqual(cumulative.isError, true, JSON.stringify(cumulative.structuredContent));
    assert.deepEqual(seen, [['media-buy-account-a']]);

    const exact = await server.dispatchTestRequest(
      {
        method: 'tools/call',
        params: {
          name: 'get_media_buy_delivery',
          arguments: { account: { account_id: 'account-a' }, reporting_revision_id: 'revision-unknown' },
        },
      },
      { authInfo: { clientId: 'buyer-a' } }
    );
    assert.equal(seen.length, 1, 'exact revision reads stay with the ledger under strict mode');
    assert.equal(exact.isError, true);
  });

  test('never advertises a schedule offering it would refuse to install', async () => {
    // Discovery-to-install consistency: every alignment reachable in
    // capabilities must be installable, and the unsupported ones must be
    // unreachable because construction refused them.
    assert.throws(() => zonedFixture('UTC', { alignment: 'billing_cycle' }), /cannot honor/);
    assert.throws(() => zonedFixture('UTC', { alignment: 'account_timezone' }), /only on the subscription path/);

    const { service } = serviceFixture();
    const context = { account: { id: 'account-a', ctx_metadata: {} } };
    for (const offering of service.capabilities.offerings) {
      assert.ok(
        ['utc', 'source_timezone'].includes(offering.schedule.alignment),
        `advertised alignment ${offering.schedule.alignment} must be installable`
      );
      const installed = await service.installConfiguration(
        configuration({ delivery_config_id: `dc-${offering.offering_id}` }),
        context
      );
      assert.equal(installed.schedule.alignment, offering.schedule.alignment);
      assert.equal(installed.schedule.periodDuration, offering.schedule.period_duration);
    }
  });

  test('round-trips the exact installed delivery SLA syntax, not an equivalent instant', async () => {
    // installed_schedule_match compares values, not instants: an offering that
    // advertised PT1H must not be echoed back as PT3600S.
    const lexical = adapter();
    lexical.deliveryOffering.schedule.delivery_sla = 'PT1H';
    const { service, store } = serviceFixture({ adapters: { fixture: lexical } });
    assert.equal(service.capabilities.offerings[0].schedule.delivery_sla, 'PT1H');

    const now = new Date();
    const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const anchor = new Date(boundary - 86_400_000).toISOString();
    const input = configuration({
      schedule: {
        anchor,
        periodMilliseconds: 86_400_000,
        deliverySlaMilliseconds: 3_600_000,
        recoveryWindowMilliseconds: 86_400_000,
      },
    });
    const installed = await service.installConfiguration(input, {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    assert.equal(installed.schedule.deliverySlaDuration, 'PT1H');
    store.configurations.get(installed.configurationId).installedAt = anchor;
    await service.runCycle({ accountId: 'account-a', maxObligations: 1, maxWorkerIterations: 1 });

    const status = await service.platform.getReportingStatus(
      { account: { account_id: 'account-a' }, view: 'periods' },
      { account: { id: 'account-a' }, agent: { agent_url: 'https://buyer.example' } }
    );
    const [obligation] = status.periods;
    assert.equal(obligation.schedule.delivery_sla, 'PT1H', 'the status must echo the installed SLA verbatim');
    assert.equal(obligation.schedule.period_duration, 'P1D');
    assert.equal(
      obligation.schedule.delivery_sla,
      service.capabilities.offerings[0].schedule.delivery_sla,
      'discovery and status must agree lexically'
    );
  });

  test('never advertises a period duration installation would reject', async () => {
    // PT25H sits inside a P1D..P2D window but is not a whole source-local day,
    // so publishing it would advertise a period every install refuses.
    const odd = adapter();
    odd.sourceOffering.windowing = {
      ...odd.sourceOffering.windowing,
      minimumWindow: 'P1D',
      maximumWindow: 'P2D',
    };
    odd.sourceOffering.sourceExecution = {
      ...odd.sourceOffering.sourceExecution,
      maximumWindowDaysPerRequest: 2,
    };
    odd.deliveryOffering.schedule.period_duration = 'PT25H';
    assert.throws(
      () => serviceFixture({ adapters: { fixture: odd } }),
      /not a whole number of source-local days/,
      'an install-impossible duration must never reach capabilities'
    );

    // The neighbouring whole-day duration inside the same window is installable.
    odd.deliveryOffering.schedule.period_duration = 'P2D';
    const whole = serviceFixture({ adapters: { fixture: odd } });
    assert.equal(whole.service.capabilities.offerings[0].schedule.period_duration, 'P2D');
    const installed = await whole.service.installConfiguration(
      configuration({
        schedule: {
          // On the 2-day grid from the 1970 origin.
          anchor: '2026-08-31T00:00:00.000Z',
          periodMilliseconds: 172_800_000,
          deliverySlaMilliseconds: 0,
          recoveryWindowMilliseconds: 86_400_000,
        },
      }),
      { account: { id: 'account-a', ctx_metadata: {} } }
    );
    assert.equal(installed.schedule.periodDuration, 'P2D');
  });

  test('never advertises snapshot finality for an authoritative source', async () => {
    // The ledger installs an authoritative source as official only, so
    // advertising snapshot publishes a finality every install rejects.
    const authoritative = adapter();
    const { cadence, ...sourceOffering } = authoritative.sourceOffering;
    authoritative.sourceOffering = {
      ...sourceOffering,
      publicationClass: 'AUTHORITATIVE',
      finalization: {
        schedule: { sourceLocalReadyTime: '01:00', daysAfterPeriodEnd: 0 },
        expectedAvailabilityLag: 'PT15M',
        worstCaseAvailabilityLag: 'PT1H',
        triggerSupport: cadence.triggerSupport,
        correctionWindow: 'P7D',
        correctionPolicy: 'immutable_correction',
      },
      revisionSemantics: 'official_with_declared_correction_policy',
    };
    authoritative.deliveryOffering.schedule.delivery_sla = 'PT2H';

    for (const supported of [['snapshot'], ['snapshot', 'official']]) {
      authoritative.deliveryOffering.supported_finality = supported;
      assert.throws(
        () => serviceFixture({ adapters: { fixture: authoritative } }),
        /cannot advertise snapshot delivery finality/,
        `supported_finality ${JSON.stringify(supported)} must be refused`
      );
    }

    // Official-only is the installable shape, and every advertised finality
    // must be one the ledger will accept.
    authoritative.deliveryOffering.supported_finality = ['official'];
    const { service } = serviceFixture({ adapters: { fixture: authoritative } });
    assert.deepEqual(service.capabilities.offerings[0].supported_finality, ['official']);
  });

  test('gates conditional shape and duration parseability before publishing capabilities', async () => {
    // A source_timezone offering without period_timezone_policy is invalid per
    // reporting-schedule-offering.json, so publishing it would fail a strict
    // get_adcp_capabilities for every buyer.
    const shapeless = adapter();
    delete shapeless.deliveryOffering.schedule.period_timezone_policy;
    assert.throws(
      () => serviceFixture({ adapters: { fixture: shapeless } }),
      /must advertise a period_timezone_policy/
    );

    const anchored = adapter();
    anchored.deliveryOffering.schedule.period_anchor = '2026-09-01T00:00:00.000Z';
    assert.throws(
      () => serviceFixture({ adapters: { fixture: anchored } }),
      /advertises period_anchor, which 'source_timezone' alignment forbids/
    );

    // A snapshot SLA the service cannot express as a fixed duration was
    // published happily and then threw on every install.
    const monthly = adapter();
    monthly.deliveryOffering.schedule.delivery_sla = 'P1M';
    assert.throws(
      () => serviceFixture({ adapters: { fixture: monthly } }),
      /delivery_sla of 'P1M' that this service cannot express/
    );

    const monthlyPeriod = adapter();
    monthlyPeriod.deliveryOffering.schedule.period_duration = 'P1M';
    assert.throws(
      () => serviceFixture({ adapters: { fixture: monthlyPeriod } }),
      /period_duration of 'P1M' that this service cannot express/
    );
  });

  test('projects only the schema-allowed schedule fields for account_timezone', async () => {
    // reporting-schedule.json forbids period_timezone for account_timezone, and
    // a strict get_reporting_status rejects the whole response if it appears.
    const { service, store } = serviceFixture();
    const now = new Date();
    const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const anchor = new Date(boundary - 86_400_000).toISOString();
    const input = configuration();
    input.schedule.anchor = anchor;
    const installed = await service.installConfiguration(input, {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    store.configurations.get(installed.configurationId).installedAt = anchor;
    await service.runCycle({ accountId: 'account-a', maxObligations: 1, maxWorkerIterations: 1 });

    // Rewrite the stored identity to account_timezone the way a non-service
    // ledger adopter could, then read it back through the status handler.
    store.configurations.get(installed.configurationId).schedule.alignment = 'account_timezone';
    // The store clones on read, so mutate the entries it actually holds.
    for (const obligation of store.obligations.values()) {
      obligation.schedule.alignment = 'account_timezone';
    }

    const status = await service.platform.getReportingStatus(
      { account: { account_id: 'account-a' }, view: 'periods' },
      { account: { id: 'account-a' }, agent: { agent_url: 'https://buyer.example' } }
    );
    const [obligation] = status.periods;
    assert.equal(obligation.schedule.alignment, 'account_timezone');
    assert.equal(obligation.schedule.period_timezone, undefined, 'account_timezone forbids period_timezone');
    assert.equal(obligation.schedule.period_anchor, undefined, 'account_timezone forbids period_anchor');
  });

  test('sleeps safely across an interval beyond the platform timer ceiling', async () => {
    const { service } = serviceFixture({ resolveCurrency: () => 'USD' });
    await service.installConfiguration(configuration(), { account: { id: 'account-a', ctx_metadata: {} } });
    let cycles = 0;
    service.producer.planObligations = async () => {
      cycles += 1;
      return [];
    };
    service.producer.runWorker = async () => ({ claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 });

    // 30 days exceeds setTimeout's 2^31-1 ms ceiling. Clamping it to 1ms turns
    // the scheduler into a tight ledger-scan loop.
    service.start({ intervalMilliseconds: 30 * 24 * 60 * 60 * 1_000, deploymentWide: true });
    await new Promise(resolve => setTimeout(resolve, 150));
    const afterSleep = cycles;
    await service.stop();

    assert.equal(afterSleep, 1, `expected one cycle while sleeping, saw ${afterSleep}`);
    assert.equal(service.running, false);
  });

  test('accepts an injectable durable executor in place of the inline one', async () => {
    const inlineAdapter = adapter();
    const durable = tightExecutor(inlineAdapter.fetchSlice, structuredClone(inlineAdapter.sourceOffering));
    const injected = {
      sourceOffering: inlineAdapter.sourceOffering,
      deliveryOffering: inlineAdapter.deliveryOffering,
      executor: durable,
    };
    const { service } = serviceFixture({ adapters: { fixture: injected } });
    const installed = await service.installConfiguration(configuration(), {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    assert.equal(installed.account.account_id, 'account-a');

    // Exactly one of the two must be supplied.
    assert.throws(
      () => serviceFixture({ adapters: { fixture: { ...injected, fetchSlice: inlineAdapter.fetchSlice } } }),
      /exactly one of fetchSlice or executor/
    );
    assert.throws(
      () => serviceFixture({ adapters: { fixture: { ...injected, executor: undefined } } }),
      /exactly one of fetchSlice or executor/
    );
  });

  test('refuses a snapshot delivery SLA shorter than the source worst case', async () => {
    const optimistic = adapter();
    optimistic.sourceOffering.cadence = {
      ...optimistic.sourceOffering.cadence,
      expectedAvailabilityLag: 'PT15M',
      worstCaseAvailabilityLag: 'PT6H',
    };
    optimistic.deliveryOffering.schedule.delivery_sla = 'PT0S';
    assert.throws(
      () => serviceFixture({ adapters: { fixture: optimistic } }),
      /Snapshot reporting delivery SLA is shorter than the source worst-case/,
      'PT0S promises close-time delivery the source cannot make on a bad day'
    );

    // The expected lag is not the promise either: PT15M still under-promises.
    optimistic.deliveryOffering.schedule.delivery_sla = 'PT15M';
    assert.throws(
      () => serviceFixture({ adapters: { fixture: optimistic } }),
      /Snapshot reporting delivery SLA is shorter than the source worst-case/
    );

    // Advertising the worst case is truthful.
    optimistic.deliveryOffering.schedule.delivery_sla = 'PT6H';
    const truthful = serviceFixture({ adapters: { fixture: optimistic } });
    assert.equal(truthful.service.capabilities.offerings[0].schedule.delivery_sla, 'PT6H');
  });

  test('validates delivery metadata against the executor offering that actually routes', async () => {
    // An injected executor answering the declared ID with a different contract
    // would advertise definition A while storing and requesting B.
    const declared = adapter();
    const impostorOffering = structuredClone(declared.sourceOffering);
    impostorOffering.contract = {
      ...impostorOffering.contract,
      report_definition_id: 'delivery-daily-v2-impostor',
    };
    const impostor = createInlineReportingSourceExecutor(declared.fetchSlice, impostorOffering);
    assert.throws(
      () =>
        serviceFixture({
          adapters: {
            fixture: {
              sourceOffering: declared.sourceOffering,
              deliveryOffering: declared.deliveryOffering,
              executor: impostor,
            },
          },
        }),
      /executor offering contract differs from its declared source offering/
    );

    // An executor exposing the declared ID more than once is equally ambiguous.
    const duplicate = {
      capabilities: {
        ...impostor.capabilities,
        offerings: [structuredClone(declared.sourceOffering), structuredClone(declared.sourceOffering)],
      },
      execute: impostor.execute,
      read: impostor.read,
    };
    assert.throws(
      () =>
        serviceFixture({
          adapters: {
            fixture: {
              sourceOffering: declared.sourceOffering,
              deliveryOffering: declared.deliveryOffering,
              executor: duplicate,
            },
          },
        }),
      /exactly one offering with its declared ID/
    );
  });

  test('keeps a 130-period feed producing under an explicit replay retention policy', async () => {
    const ctx = () => ({ signal: new AbortController().signal });
    const key = period => `feed-period-${String(period).padStart(4, '0')}`;
    const executor = options =>
      createInlineReportingSourceExecutor(() => [], structuredClone(redactedReportingSourceOfferingV1), options);

    // Default: every admitted execution is retained, so an admitted key stays
    // replayable and the scope terminalizes at 100 periods.
    const bounded = executor(undefined);
    let boundedFailures = 0;
    let firstFailure;
    for (let period = 0; period < 130; period += 1) {
      const result = await bounded.execute(
        redactedReportingSourceRequestV1({ sourceExecutionKey: key(period) }),
        ctx()
      );
      if (!result.ok) {
        boundedFailures += 1;
        firstFailure ??= { period, code: result.error.code };
      }
    }
    assert.deepEqual(firstFailure, { period: 100, code: 'QUOTA_EXHAUSTED' });
    assert.equal(boundedFailures, 30, 'periods 101-130 terminalize without an explicit policy');

    // Opting in keeps the same feed producing for all 130 periods.
    const retained = executor({ replayRetention: { evictSettled: true } });
    for (let period = 0; period < 130; period += 1) {
      const result = await retained.execute(
        redactedReportingSourceRequestV1({ sourceExecutionKey: key(period) }),
        ctx()
      );
      assert.equal(result.ok, true, `period ${period} must still produce`);
    }

    // The service surfaces the same policy on its adapter.
    const { service } = serviceFixture({
      adapters: { fixture: { ...adapter(), inlineReplayRetention: { evictSettled: true } } },
    });
    const installed = await service.installConfiguration(configuration(), {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    assert.equal(installed.account.account_id, 'account-a');
  });

  test('the capacity harness is absent from every public entry point', async () => {
    // The harness is a deep import on purpose. An earlier revision read a
    // `Symbol.for` key off the adopter-supplied options object instead, which
    // was globally discoverable and -- being an inherited property read --
    // let a poisoned `Object.prototype` entry, or an accessor on it, reach
    // production calls that never opted in.
    const barrel = require('../../dist/lib/reporting/source/index.js');
    const root = require('../../dist/lib/index.js');
    for (const name of ['createInlineReportingSourceExecutorForTestsV1', 'inlineStagingCapacitiesForTestsV1']) {
      assert.equal(name in barrel, false, `${name} must not reach the source barrel`);
      assert.equal(name in root, false, `${name} must not reach the package root`);
    }
    assert.equal(typeof barrel.createInlineReportingSourceExecutor, 'function', 'the public factory is still exported');
    const compiled = require('node:fs').readFileSync('dist/lib/reporting/source/inline.js', 'utf8');
    assert.equal(compiled.includes('Symbol.for('), false, 'no registered symbol may gate a shipped code path');

    // A poisoned prototype cannot reach the shipped ceilings, because nothing
    // is read off the options object at all.
    const poisoned = Symbol.for('adcp.reporting.inline.capacity-seam.v1');
    Object.defineProperty(Object.prototype, poisoned, {
      configurable: true,
      get() {
        throw new Error('the executor must not read an inherited capacity key');
      },
    });
    try {
      const executor = createInlineReportingSourceExecutor(
        () => [],
        structuredClone(redactedReportingSourceOfferingV1)
      );
      const result = await executor.execute(
        redactedReportingSourceRequestV1({ sourceExecutionKey: 'prototype-poison-0001' }),
        { signal: new AbortController().signal }
      );
      assert.equal(result.ok, true, 'an ordinary call is unaffected by a poisoned prototype');
    } finally {
      delete Object.prototype[poisoned];
    }
  });

  test('the test harness only tightens: every ceiling clamps and none can be raised', async () => {
    // The harness exists so these regressions can drive byte pressure at
    // kilobyte scale. What has to hold is that nothing passed through it can
    // widen a production limit. All five ceilings are asserted directly against
    // the shipped constants -- a smaller value applies, a larger one does not,
    // and a malformed one falls back to the shipped value rather than to zero
    // -- and then the two count ceilings are observed taking effect for real.
    const SHIPPED = {
      object: 64 * 1024 * 1024,
      total: 256 * 1024 * 1024,
      scope: 32 * 1024 * 1024,
      executions: 1_000,
      scopeExecutions: 100,
    };

    assert.deepEqual(
      inlineStagingCapacitiesForTestsV1({}),
      SHIPPED,
      'an empty override is exactly the shipped configuration'
    );
    const tightened = { object: 4_096, total: 16_384, scope: 8_192, executions: 12, scopeExecutions: 5 };
    assert.deepEqual(inlineStagingCapacitiesForTestsV1(tightened), tightened, 'every smaller ceiling applies');
    assert.deepEqual(
      inlineStagingCapacitiesForTestsV1({
        object: SHIPPED.object + 1,
        total: SHIPPED.total * 2,
        scope: 2 ** 40,
        executions: 10_000,
        scopeExecutions: 101,
      }),
      SHIPPED,
      'no larger value may raise any ceiling'
    );
    for (const poison of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5, '64', null, undefined, {}, []]) {
      const override = {
        object: poison,
        total: poison,
        scope: poison,
        executions: poison,
        scopeExecutions: poison,
      };
      assert.deepEqual(
        inlineStagingCapacitiesForTestsV1(override),
        SHIPPED,
        `a ${String(poison)} override must fall back to the shipped ceiling, not to zero`
      );
    }
    // One field at a time, so a clamp that silently ignores its own argument
    // cannot hide behind the others.
    for (const [field, value] of Object.entries(tightened)) {
      const resolved = inlineStagingCapacitiesForTestsV1({ [field]: value });
      assert.deepEqual(resolved, { ...SHIPPED, [field]: value }, `${field} clamps independently`);
    }

    // And the resolved numbers are the ones the executor actually enforces.
    const ctx = () => ({ signal: new AbortController().signal });
    const key = index => `harness-slice-${String(index).padStart(4, '0')}`;
    const firstRefusal = async (capacities, scopeOf) => {
      const executor = tightExecutor(
        () => [],
        structuredClone(redactedReportingSourceOfferingV1),
        {},
        { ...SHIPPED, ...capacities }
      );
      for (let index = 0; index <= 12; index += 1) {
        const request = redactedReportingSourceRequestV1({ sourceExecutionKey: key(index) });
        if (scopeOf) request.sourceScope = scopeOf(index);
        const result = await executor.execute(request, ctx());
        if (!result.ok) return { index, code: result.error.code };
      }
      return undefined;
    };
    assert.deepEqual(
      await firstRefusal({ scopeExecutions: 5 }),
      { index: 5, code: 'QUOTA_EXHAUSTED' },
      'the tightened per-scope execution ceiling is the one enforced'
    );
    assert.deepEqual(
      await firstRefusal({ executions: 6, scopeExecutions: 100 }, index => ({
        connection: `fixture-harness-${index}`,
        region: 'test',
      })),
      { index: 6, code: 'QUOTA_EXHAUSTED' },
      'the tightened global execution ceiling is the one enforced'
    );
  });

  test('keeps a legacy generation projecting the identity it was installed with', async () => {
    const { service, store } = serviceFixture();
    const now = new Date();
    const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const anchor = new Date(boundary - 86_400_000).toISOString();
    const input = configuration();
    input.schedule.anchor = anchor;
    const installed = await service.installConfiguration(input, {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    store.configurations.get(installed.configurationId).installedAt = anchor;
    await service.runCycle({ accountId: 'account-a', maxObligations: 1, maxWorkerIterations: 1 });

    // Strip the stored identity the way a pre-existing generation has it. Such
    // a generation was installed as billing_cycle and has always been projected
    // that way; re-deriving from its boundaries would call it `utc` and drop
    // the period_anchor its immutable schedule match depends on.
    store.configurations.get(installed.configurationId).schedule.alignment = undefined;
    for (const obligation of store.obligations.values()) {
      delete obligation.schedule.alignment;
      delete obligation.schedule.periodDuration;
      delete obligation.schedule.periodTimezone;
      delete obligation.schedule.deliverySlaDuration;
    }

    const status = await service.platform.getReportingStatus(
      { account: { account_id: 'account-a' }, view: 'periods' },
      { account: { id: 'account-a' }, agent: { agent_url: 'https://buyer.example' } }
    );
    const [obligation] = status.periods;
    assert.equal(obligation.schedule.alignment, 'billing_cycle');
    assert.equal(obligation.schedule.period_anchor, anchor, 'billing_cycle requires its anchor');
    assert.equal(obligation.schedule.period_timezone, 'UTC', 'billing_cycle requires its timezone');
  });

  test('judges a change-and-return by the operational window, not by history', async () => {
    // Asia/Tehran ran +04:30 through the summers of 2021 and 2022 and has been
    // a constant +03:30 since. Obligations begin at max(anchor, installedAt),
    // so a generation installed today never produces a 2021 period and those
    // transitions cannot put a boundary off local midnight — refusing it would
    // reject a schedule the service executes correctly. What must still be
    // refused is a zone whose offset moves inside the window that is actually
    // generated.
    const context = { account: { id: 'account-a', ctx_metadata: {} } };
    const tehran = zonedFixture('Asia/Tehran', { accountResolved: true });
    const origin = reportingScheduleOriginV1('source_timezone', 'Asia/Tehran');
    const historic = origin + Math.ceil((Date.parse('2021-01-15T00:00:00.000Z') - origin) / 86_400_000) * 86_400_000;
    const installed = await tehran.service.installConfiguration(
      configuration({
        expectedSourceTimezone: 'Asia/Tehran',
        schedule: {
          anchor: new Date(historic).toISOString(),
          periodMilliseconds: 86_400_000,
          deliverySlaMilliseconds: 0,
          recoveryWindowMilliseconds: 86_400_000,
        },
      }),
      context
    );
    assert.equal(installed.sourceTimezone, 'Asia/Tehran', 'history the planner never reaches must not refuse');

    // A zone whose offset moves inside the operational window is still refused.
    const dst = zonedFixture('America/New_York', { accountResolved: true, periodDuration: 'PT24H' });
    const nyOrigin = reportingScheduleOriginV1('source_timezone', 'America/New_York');
    const recent = nyOrigin + Math.ceil((Date.now() - nyOrigin) / 86_400_000) * 86_400_000;
    await assert.rejects(
      dst.service.installConfiguration(
        configuration({
          expectedSourceTimezone: 'America/New_York',
          schedule: {
            anchor: new Date(recent).toISOString(),
            periodMilliseconds: 86_400_000,
            deliverySlaMilliseconds: 0,
            recoveryWindowMilliseconds: 86_400_000,
          },
        }),
        context
      ),
      /UTC offset|schedule-origin offset/,
      'an offset change inside the generated window must still refuse'
    );
  });

  test('reclaims staged evidence and accounting with the execution it evicts', async () => {
    const retained = createInlineReportingSourceExecutor(
      () => [{ media_buy_id: 'fixture-media-buy', impressions: 1, spend: '0.10' }],
      structuredClone(redactedReportingSourceOfferingV1),
      { replayRetention: { evictSettled: true } }
    );
    const ctx = () => ({ signal: new AbortController().signal });
    const key = period => `feed-period-${String(period).padStart(4, '0')}`;
    const request = period => redactedReportingSourceRequestV1({ sourceExecutionKey: key(period) });

    const first = request(0);
    const sealed = await retained.execute(first, ctx());
    assert.equal(sealed.ok, true);
    const manifest = JSON.parse(Buffer.from(Object.values(sealed.manifestBytes)).toString('utf8'));
    const staged = (manifest.objects ?? manifest.publication?.objects ?? [])[0];
    const readInput = {
      objectRef: staged.objectRef,
      objectGeneration: staged.objectGeneration,
      sourceScope: first.sourceScope,
      account: first.account,
      delivery_config_id: first.delivery_config_id,
      delivery_config_version: first.delivery_config_version,
      report_definition_id: first.report_definition_id,
      reporting_obligation_id: first.reporting_obligation_id,
      maxBytes: 1024 * 1024,
      signal: new AbortController().signal,
    };
    const before = await retained.read(readInput);
    assert.ok(before.byteLength > 0, 'staged evidence is readable while its execution is retained');

    // Fill the scope so the first execution is the one reclaimed.
    for (let period = 1; period <= 100; period += 1) {
      assert.equal((await retained.execute(request(period), ctx())).ok, true, `period ${period}`);
    }

    // The staged object is reclaimed with its execution, rather than lingering
    // under its old generation for a later replay to re-stage over.
    await assert.rejects(
      retained.read(readInput),
      /Inline staged object was not found/,
      'evicting an execution must reclaim its staged evidence too'
    );

    // Its bytes returned to the budget, so the scope keeps admitting work.
    for (let period = 101; period <= 130; period += 1) {
      assert.equal((await retained.execute(request(period), ctx())).ok, true, `period ${period} must still stage`);
    }
  });

  test('never advertises an elapsed grid with no source-midnight anchor', async () => {
    // Stable today, but their offset moved after the 1970 origin, so every
    // boundary derived from that origin misses local midnight by 30 or 15
    // minutes and no PT24H anchor can ever install. P1D now resolves civil dates.
    for (const timezone of ['Asia/Singapore', 'Asia/Kathmandu']) {
      assert.throws(
        () => zonedFixture(timezone, { periodDuration: 'PT24H' }),
        /no longer observes its schedule-origin offset/,
        `${timezone} has no installable protocol anchor and must not be advertised`
      );
    }

    // A zone that has held one offset since the origin is still advertisable.
    const kolkata = zonedFixture('Asia/Kolkata');
    assert.equal(kolkata.service.capabilities.offerings[0].schedule.period_timezone, 'Asia/Kolkata');

    // Asia/Shanghai and Asia/Seoul each ran DST in the 1980s and returned to
    // their 1970 offset. Their grid still lands on local midnight and they are
    // stable across the operational horizon, so a recent generation installs —
    // scanning back to the origin refused them for history no obligation is
    // ever generated in.
    for (const timezone of ['Asia/Shanghai', 'Asia/Seoul']) {
      const stable = zonedFixture(timezone);
      assert.equal(
        stable.service.capabilities.offerings[0].schedule.period_timezone,
        timezone,
        `${timezone} is stable today and must remain advertisable`
      );
      // The protocol's own origin is the canonical anchor. Scanning from it
      // walked straight into the 1980s DST era these zones have long left,
      // refusing the exact schedule the same offering accepts at a recent
      // anchor — obligations begin at max(anchor, installedAt), so none of
      // that history is ever generated.
      const origin = reportingScheduleOriginV1('source_timezone', timezone);
      for (const anchorMs of [origin, origin + Math.ceil((Date.now() - origin) / 86_400_000) * 86_400_000]) {
        const installed = await stable.service.installConfiguration(
          configuration({
            delivery_config_id: `dc-${timezone}-${anchorMs}`,
            expectedSourceTimezone: timezone,
            schedule: {
              anchor: new Date(anchorMs).toISOString(),
              periodMilliseconds: 86_400_000,
              deliverySlaMilliseconds: 0,
              recoveryWindowMilliseconds: 86_400_000,
            },
          }),
          { account: { id: 'account-a', ctx_metadata: {} } }
        );
        assert.equal(
          installed.sourceTimezone,
          timezone,
          `${timezone} must install at ${new Date(anchorMs).toISOString()}`
        );
      }
    }
  });

  test('binds each route to its own adapter executor, not a shared offering ID', async () => {
    // A second adapter whose executor also exposes the first adapter's offering
    // ID must not be selectable for it.
    const primary = adapter();
    const secondary = adapter();
    secondary.sourceOffering = structuredClone(primary.sourceOffering);
    secondary.sourceOffering.offeringId = 'fixture-secondary';
    secondary.deliveryOffering = structuredClone(primary.deliveryOffering);
    secondary.deliveryOffering.offering_id = 'fixture-secondary';

    const { service } = serviceFixture({
      adapters: { primary, secondary },
      resolveSource: () => ({
        adapterId: 'secondary',
        sourceScope: { network_id: 'shared' },
        sourceTimezone: 'UTC',
      }),
    });

    // The configuration names the primary offering while routing to secondary.
    await assert.rejects(
      service.installConfiguration(configuration(), { account: { id: 'account-a', ctx_metadata: {} } }),
      /does not provide the selected offering/
    );

    // Routing to the adapter that actually owns the offering installs.
    const consistent = serviceFixture({
      adapters: { primary, secondary },
      resolveSource: () => ({ adapterId: 'primary', sourceScope: { network_id: 'shared' }, sourceTimezone: 'UTC' }),
    });
    const installed = await consistent.service.installConfiguration(configuration(), {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    assert.equal(installed.sourceScope._adcp_reporting_adapter, 'primary');
  });

  test('binds the full delivery contract to its executor at construction', async () => {
    const grainMismatch = adapter();
    grainMismatch.deliveryOffering.reporting_profile.grain = 'source_hour';
    assert.throws(() => serviceFixture({ adapters: { fixture: grainMismatch } }), /grain does not match/);

    const emptyFinality = adapter();
    emptyFinality.deliveryOffering.supported_finality = [];
    assert.throws(
      () => serviceFixture({ adapters: { fixture: emptyFinality } }),
      error => {
        assert.equal(error.name, 'ZodError');
        assert.deepEqual(
          error.issues.map(({ code, path, minimum }) => ({ code, path, minimum })),
          [{ code: 'too_small', path: ['supported_finality'], minimum: 1 }]
        );
        return true;
      }
    );

    const duplicateFinality = adapter();
    duplicateFinality.deliveryOffering.supported_finality = ['snapshot', 'snapshot'];
    assert.throws(
      () => serviceFixture({ adapters: { fixture: duplicateFinality } }),
      /supported finality values must be unique/
    );
  });

  test('refuses a schedule identity that does not describe its own boundaries', async () => {
    // The producer is a public surface, and the status projection emits this
    // identity verbatim as the installed schedule.
    const { service } = serviceFixture();
    const input = configuration();
    const { expectedCurrency, expectedSourceTimezone, sourceSettings, ...ledgerInput } = input;
    const install = schedule =>
      service.producer.installConfiguration({
        ...ledgerInput,
        schedule: { ...ledgerInput.schedule, ...schedule },
        account: { account_id: 'account-a' },
        sourceScope: { network_id: 'n' },
        sourceTimezone: 'UTC',
        sourceSettings: { ...sourceSettings, currency: 'USD' },
        contract: structuredClone(redactedReportingSourceOfferingV1.contract),
        constituents: [authorizedConstituent('account-a')],
        mediaBuyIds: ['media-buy-account-a'],
      });

    await assert.rejects(install({ periodDuration: 'P1M' }), /periodDuration does not describe/);
    await assert.rejects(install({ deliverySlaDuration: 'PT1H' }), /deliverySlaDuration does not describe/);
    await assert.rejects(
      install({ alignment: 'utc', periodTimezone: 'UTC' }),
      /utc alignment must not declare a period timezone/
    );
    await assert.rejects(install({ periodTimezone: 'UTC' }), /requires an explicit schedule alignment/);
    await assert.rejects(
      install({ alignment: 'source_timezone', periodTimezone: 'Asia/Kolkata' }),
      /periodTimezone does not match the configured source timezone/
    );

    // The identity the service itself installs is consistent.
    const ok = await install({ periodDuration: 'P1D', alignment: 'source_timezone', periodTimezone: 'UTC' });
    assert.equal(ok.schedule.periodDuration, 'P1D');
  });

  test('reclaims exactly one execution when the global ceiling frees the same scope', async () => {
    // Fill the global ceiling with the target scope oldest, so the global
    // reclamation picks a victim from that very scope. Recomputing the scope
    // against a stale count then charges a second victim for the same
    // admission, destroying replay evidence that was still owed.
    // Ten per scope against a hundred overall: the shipped 100/1000 pair, tightened
    // by ten so the same two ceilings meet on the same admission.
    const retained = tightExecutor(
      () => [{ media_buy_id: 'fixture-media-buy', impressions: 1, spend: '0.10' }],
      structuredClone(redactedReportingSourceOfferingV1),
      { replayRetention: { evictSettled: true } },
      { executions: 100, scopeExecutions: 10 }
    );
    const ctx = () => ({ signal: new AbortController().signal });
    const scoped = (scope, index) => {
      const value = redactedReportingSourceRequestV1({
        sourceExecutionKey: `scope-${scope}-${String(index).padStart(4, '0')}`,
      });
      value.sourceScope = { connection: `fixture-scope-${scope}`, region: 'test' };
      return value;
    };
    const readInputFor = (request, staged) => ({
      objectRef: staged.objectRef,
      objectGeneration: staged.objectGeneration,
      sourceScope: request.sourceScope,
      account: request.account,
      delivery_config_id: request.delivery_config_id,
      delivery_config_version: request.delivery_config_version,
      report_definition_id: request.report_definition_id,
      reporting_obligation_id: request.reporting_obligation_id,
      maxBytes: 1024 * 1024,
      signal: new AbortController().signal,
    });
    const stagedOf = sealed =>
      (JSON.parse(Buffer.from(Object.values(sealed.manifestBytes)).toString('utf8')).objects ?? [])[0];

    // Target scope first (10 = its ceiling), so its entries are the oldest.
    const targetReads = [];
    for (let index = 0; index < 10; index += 1) {
      const request = scoped(0, index);
      const sealed = await retained.execute(request, ctx());
      assert.equal(sealed.ok, true, `target ${index}`);
      targetReads.push(readInputFor(request, stagedOf(sealed)));
    }
    // Other scopes bring the executor to its global ceiling.
    for (let scope = 1; scope <= 9; scope += 1) {
      for (let index = 0; index < 10; index += 1) {
        assert.equal((await retained.execute(scoped(scope, index), ctx())).ok, true, `scope ${scope}/${index}`);
      }
    }

    // One more request for the target scope: globally and scope exhausted.
    assert.equal((await retained.execute(scoped(0, 10), ctx())).ok, true);

    // Exactly one of the target scope's staged objects may be gone.
    let reclaimed = 0;
    for (const input of targetReads) {
      try {
        await retained.read(input);
      } catch {
        reclaimed += 1;
      }
    }
    assert.equal(reclaimed, 1, 'a single admission must reclaim a single execution');
  });

  test('refuses a raw anchor that is off its declared protocol grid', async () => {
    // Only billing_cycle carries its anchor on the wire, so a utc or
    // source_timezone generation anchored at 06:00 would run 06:00 boundaries
    // while every buyer derives 00:00 from the protocol origin.
    const { service } = serviceFixture();
    const input = configuration();
    const { expectedCurrency, expectedSourceTimezone, sourceSettings, ...ledgerInput } = input;
    const install = schedule =>
      service.producer.installConfiguration({
        ...ledgerInput,
        schedule: { ...ledgerInput.schedule, ...schedule },
        account: { account_id: 'account-a' },
        sourceScope: { network_id: 'n' },
        sourceTimezone: 'UTC',
        sourceSettings: { ...sourceSettings, currency: 'USD' },
        contract: structuredClone(redactedReportingSourceOfferingV1.contract),
        constituents: [authorizedConstituent('account-a')],
        mediaBuyIds: ['media-buy-account-a'],
      });

    for (const alignment of ['utc', 'source_timezone']) {
      await assert.rejects(
        install({
          alignment,
          anchor: '2026-09-01T06:00:00.000Z',
          ...(alignment === 'source_timezone' ? { periodTimezone: 'UTC' } : {}),
        }),
        /anchor is not on a period boundary derived from its protocol origin/,
        `${alignment} must not accept an off-grid anchor`
      );
    }

    // account_timezone has no origin this ledger can resolve, so it is refused
    // rather than published as a schedule nobody can reproduce.
    await assert.rejects(
      install({ alignment: 'account_timezone', anchor: '2026-09-01T00:00:00.000Z' }),
      /account_timezone alignment is not schedulable/
    );

    // billing_cycle emits its anchor, so an off-grid anchor stays reproducible.
    const billing = await install({
      alignment: 'billing_cycle',
      periodTimezone: 'UTC',
      anchor: '2026-09-01T06:00:00.000Z',
    });
    assert.equal(billing.schedule.alignment, 'billing_cycle');
  });

  test('reclaims settled evidence under byte pressure, not only at the count ceiling', async () => {
    // A scope can exhaust its byte budget long before its 100th slice. Without
    // byte-pressure reclamation every later slice terminalizes STAGING_FAILED
    // while the execution count is still well under the ceiling.
    const rows = Array.from({ length: 10 }, (_, index) => ({
      media_buy_id: 'fixture-media-buy',
      impressions: index,
      spend: '0.10',
    }));
    const executor = options =>
      tightExecutor(() => rows, structuredClone(redactedReportingSourceOfferingV1), options ?? {});
    const ctx = () => ({ signal: new AbortController().signal });
    const key = index => `bytes-slice-${String(index).padStart(4, '0')}`;

    const bounded = executor(undefined);
    let boundedOk = 0;
    let boundedFailure;
    for (let index = 0; index < 90; index += 1) {
      const result = await bounded.execute(redactedReportingSourceRequestV1({ sourceExecutionKey: key(index) }), ctx());
      if (result.ok) boundedOk += 1;
      else boundedFailure ??= { index, code: result.error.code };
    }
    assert.ok(boundedOk < 90, 'the scope byte budget is reached well before the 100-execution ceiling');
    assert.equal(boundedFailure.code, 'STAGING_FAILED');
    assert.ok(boundedFailure.index < 100, 'byte pressure, not the count ceiling, is what refuses here');

    // With an explicit policy the same feed keeps staging past that pressure.
    const retained = executor({ replayRetention: { evictSettled: true } });
    for (let index = 0; index < 90; index += 1) {
      const result = await retained.execute(
        redactedReportingSourceRequestV1({ sourceExecutionKey: key(index) }),
        ctx()
      );
      assert.equal(result.ok, true, `slice ${index} must stage under byte pressure`);
    }
  });

  test('stays correct and bounded across many unique reclaimed scopes', async () => {
    // Reclamation now drops a scope's accounting row instead of parking a zero,
    // so a stream of admissions across unique scopes cannot grow that map
    // without limit. The row itself is internal — capacity math reads a missing
    // row and a zero row identically — so what is asserted here is that the
    // executor keeps admitting and staging correctly well past the global
    // ceiling, which is the behavior that bounded accounting has to sustain.
    // Tightened to a 50-execution global ceiling, crossed at the same 1.1x the
    // shipped 1000/1100 pair exercised.
    const retained = tightExecutor(
      () => [{ media_buy_id: 'fixture-media-buy', impressions: 1, spend: '0.10' }],
      structuredClone(redactedReportingSourceOfferingV1),
      { replayRetention: { evictSettled: true } },
      { executions: 50 }
    );
    const ctx = () => ({ signal: new AbortController().signal });
    const scoped = scope => {
      const value = redactedReportingSourceRequestV1({
        sourceExecutionKey: `unique-scope-${String(scope).padStart(5, '0')}`,
      });
      value.sourceScope = { connection: `fixture-unique-${scope}`, region: 'test' };
      return value;
    };

    for (let scope = 0; scope < 55; scope += 1) {
      assert.equal((await retained.execute(scoped(scope), ctx())).ok, true, `scope ${scope}`);
    }
  });

  test('routes a null reporting_revision_id as the cumulative read it is', async () => {
    // A native cumulative handler alongside the installed ledger. Routing on
    // mere presence sent `reporting_revision_id: null` to the ledger as if it
    // were an exact read, so the cumulative request answered
    // SERVICE_UNAVAILABLE wherever request validation is off.
    const { service } = serviceFixture();
    const seen = [];
    const platform = service.install({
      capabilities: { specialisms: [], config: {} },
      accounts: {
        resolution: 'explicit',
        resolve: async ref => ({ id: ref?.account_id ?? 'account-a', ctx_metadata: {} }),
        upsert: async () => [],
      },
      sales: {
        getMediaBuyDelivery: async request => {
          seen.push(request.media_buy_ids);
          return {
            reporting_period: { start: '2026-09-01', end: '2026-09-02' },
            currency: 'USD',
            media_buy_deliveries: [],
          };
        },
      },
    });
    const server = createAdcpServerFromPlatform(platform, {
      name: 'null-revision-test',
      version: '1.0.0',
      adcpVersion: '3.2.1',
      // Production shape: a null is never stripped before routing.
      validation: { requests: 'off', responses: 'off' },
    });

    const result = await server.dispatchTestRequest(
      {
        method: 'tools/call',
        params: {
          name: 'get_media_buy_delivery',
          arguments: {
            account: { account_id: 'account-a' },
            reporting_revision_id: null,
            media_buy_ids: ['media-buy-account-a'],
            start_date: '2026-09-01',
            end_date: '2026-09-02',
          },
        },
      },
      { authInfo: { clientId: 'buyer-a' } }
    );
    assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
    assert.deepEqual(seen, [['media-buy-account-a']], 'a null revision id is not an exact read');
  });

  test('refuses raw daily periods in a zone whose offset moves', async () => {
    // Boundaries advance by fixed milliseconds here while the spec advances
    // calendar days through local civil time. A P1D America/New_York
    // generation anchored at 05:00Z keeps computing 05:00Z after the spring
    // transition, where civil time says 04:00Z.
    const { service } = zonedFixture('America/New_York');
    const input = configuration();
    const { expectedCurrency, expectedSourceTimezone, sourceSettings, ...ledgerInput } = input;
    const install = (schedule, overrides = {}) =>
      service.producer.installConfiguration({
        ...ledgerInput,
        ...overrides,
        schedule: { ...ledgerInput.schedule, ...schedule },
        account: { account_id: 'account-a' },
        sourceScope: { network_id: 'n' },
        sourceTimezone: overrides.sourceTimezone ?? 'UTC',
        sourceSettings: { ...sourceSettings, currency: 'USD' },
        contract: structuredClone(redactedReportingSourceOfferingV1.contract),
        constituents: [authorizedConstituent('account-a')],
        mediaBuyIds: ['media-buy-account-a'],
      });

    const origin = reportingScheduleOriginV1('source_timezone', 'America/New_York');
    const target = Date.parse('2026-03-01T00:00:00.000Z');
    const anchorMs = origin + Math.ceil((target - origin) / 86_400_000) * 86_400_000;
    await assert.rejects(
      install(
        { alignment: 'source_timezone', periodTimezone: 'America/New_York', anchor: new Date(anchorMs).toISOString() },
        { sourceTimezone: 'America/New_York' }
      ),
      /changes its UTC offset/,
      'a DST zone cannot be scheduled with fixed-length periods'
    );
  });

  test('refuses an official identity that understates the advertised delivery SLA', async () => {
    // expected_at is period end + delivery_sla for every finality, so the
    // echoed duration must describe the same six-hour public contract.
    const authoritative = adapter();
    const { cadence, ...sourceOffering } = authoritative.sourceOffering;
    authoritative.sourceOffering = {
      ...sourceOffering,
      publicationClass: 'AUTHORITATIVE',
      finalization: {
        schedule: { sourceLocalReadyTime: '01:00', daysAfterPeriodEnd: 0 },
        expectedAvailabilityLag: 'PT15M',
        worstCaseAvailabilityLag: 'PT1H',
        triggerSupport: cadence.triggerSupport,
        correctionWindow: 'P7D',
        correctionPolicy: 'immutable_correction',
      },
      revisionSemantics: 'official_with_declared_correction_policy',
    };
    authoritative.deliveryOffering.supported_finality = ['official'];
    authoritative.deliveryOffering.schedule.delivery_sla = 'PT6H';
    const { service } = serviceFixture({ adapters: { fixture: authoritative } });

    const input = configuration();
    const { expectedCurrency, expectedSourceTimezone, sourceSettings, ...ledgerInput } = input;
    const install = schedule =>
      service.producer.installConfiguration({
        ...ledgerInput,
        requiredFinality: 'official',
        finalityPolicy: {
          policyId: 'policy-1',
          basis: 'contractual_cutoff',
          durationAfterPeriodEndMilliseconds: 21_600_000,
        },
        schedule: {
          ...ledgerInput.schedule,
          deliverySlaMilliseconds: 21_600_000,
          officialAfterMilliseconds: 21_600_000,
          ...schedule,
        },
        account: { account_id: 'account-a' },
        sourceScope: { network_id: 'n' },
        sourceTimezone: 'UTC',
        sourceSettings: { ...sourceSettings, currency: 'USD' },
        contract: structuredClone(redactedReportingSourceOfferingV1.contract),
        constituents: [authorizedConstituent('account-a')],
        mediaBuyIds: ['media-buy-account-a'],
      });

    await assert.rejects(
      install({ deliverySlaDuration: 'PT2H' }),
      /deliverySlaDuration does not describe the offset its obligations expect/,
      'the published SLA must equal the offset obligations are due at'
    );

    // Publishing the delivery SLA itself is truthful.
    const consistent = await install({ deliverySlaDuration: 'PT6H' });
    assert.equal(consistent.schedule.deliverySlaDuration, 'PT6H');
  });

  test('does not destroy retained replay when a slice fails after reclaiming capacity', async () => {
    // Reclamation used to commit during projection/encoding, so a slice that
    // was later refused — invalid temporal evidence here — had already deleted
    // a valid replay to make room for work that never staged.
    //
    // The fill has to reach real pressure for that to mean anything: against
    // the shipped 32 MiB scope ceiling these 47 slices were four orders of
    // magnitude short, nothing was ever reclaimed, and the assertion held
    // vacuously. Tightened ceilings put the scope over its byte budget during
    // the fill and at its execution ceiling by the end, so the refused slice
    // has a byte-bearing victim reserved at the moment it fails.
    const rows = Array.from({ length: 20 }, (_, index) => ({
      media_buy_id: 'fixture-media-buy',
      impressions: index,
      spend: '0.10',
    }));
    let invalidTemporal = false;
    const retained = tightExecutor(
      request =>
        invalidTemporal
          ? {
              reporting_period: { start: request.start_date, end: request.end_date },
              currency: 'USD',
              reporting_rows: rows,
              // Before the period even starts: refused as invalid evidence,
              // well after capacity has been arranged for.
              data_through: '2020-01-01T00:00:00.000Z',
              observed_at: '2020-01-01T00:00:00.000Z',
            }
          : rows,
      structuredClone(redactedReportingSourceOfferingV1),
      { replayRetention: { evictSettled: true } },
      // Twenty executions is below what the tightened byte ceiling alone would
      // allow, so the count ceiling is what binds once the scope is full and
      // every later admission reserves a byte-bearing victim before it runs.
      { scopeExecutions: 20 }
    );
    const ctx = () => ({ signal: new AbortController().signal });
    const key = index => `pressure-slice-${String(index).padStart(4, '0')}`;

    // Fill the scope until it is under byte pressure.
    const staged = [];
    for (let index = 0; index < 47; index += 1) {
      const request = redactedReportingSourceRequestV1({ sourceExecutionKey: key(index) });
      const sealed = await retained.execute(request, ctx());
      assert.equal(sealed.ok, true, `slice ${index}`);
      const object = (JSON.parse(Buffer.from(Object.values(sealed.manifestBytes)).toString('utf8')).objects ?? [])[0];
      staged.push({
        objectRef: object.objectRef,
        objectGeneration: object.objectGeneration,
        sourceScope: request.sourceScope,
        account: request.account,
        delivery_config_id: request.delivery_config_id,
        delivery_config_version: request.delivery_config_version,
        report_definition_id: request.report_definition_id,
        reporting_obligation_id: request.reporting_obligation_id,
        maxBytes: 8 * 1024 * 1024,
        signal: new AbortController().signal,
      });
    }
    const readable = async () => {
      let count = 0;
      for (const input of staged) {
        try {
          await retained.read({ ...input, signal: new AbortController().signal });
          count += 1;
        } catch {
          /* reclaimed */
        }
      }
      return count;
    };
    const before = await readable();
    assert.ok(before > 0, 'the scope must hold retained replays to risk');
    assert.ok(before < 47, `the fill must actually reclaim under pressure, ${before} of 47 still readable`);

    // A slice that reserves a byte-bearing count victim and is then refused.
    invalidTemporal = true;
    const refused = await retained.execute(redactedReportingSourceRequestV1({ sourceExecutionKey: key(900) }), ctx());
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'SOURCE_PERMANENT');

    assert.equal(await readable(), before, 'a failed admission must not destroy retained replay');
  });

  test('refuses a future-dated anchor in a zone whose offset moves', async () => {
    // An anchor past now + horizon collapsed the scan to a zero-width window,
    // so a DST zone was accepted without ever being probed.
    // account_resolved leaves the zone unpinned, so nothing but the offset scan
    // can refuse this configuration.
    const { service } = zonedFixture('America/New_York', { accountResolved: true });
    const input = configuration();
    const { expectedCurrency, expectedSourceTimezone, sourceSettings, ...ledgerInput } = input;
    const origin = reportingScheduleOriginV1('source_timezone', 'America/New_York');
    const target = Date.parse('2030-01-15T00:00:00.000Z');
    const anchorMs = origin + Math.ceil((target - origin) / 86_400_000) * 86_400_000;

    await assert.rejects(
      service.producer.installConfiguration({
        ...ledgerInput,
        schedule: {
          ...ledgerInput.schedule,
          alignment: 'source_timezone',
          periodTimezone: 'America/New_York',
          anchor: new Date(anchorMs).toISOString(),
        },
        account: { account_id: 'account-a' },
        sourceScope: { network_id: 'n' },
        sourceTimezone: 'America/New_York',
        sourceSettings: { ...sourceSettings, currency: 'USD' },
        contract: structuredClone(redactedReportingSourceOfferingV1.contract),
        constituents: [authorizedConstituent('account-a')],
        mediaBuyIds: ['media-buy-account-a'],
      }),
      /changes its UTC offset/,
      'a future anchor must still be probed for variable offset'
    );
  });

  test('does not destroy count-reclaimed replay when the slice then fails', async () => {
    // The count ceilings reclaimed before executeAndSeal ran, so a slice
    // refused by a later check had already deleted a valid replay.
    let invalidTemporal = false;
    const retained = createInlineReportingSourceExecutor(
      request =>
        invalidTemporal
          ? {
              reporting_period: { start: request.start_date, end: request.end_date },
              currency: 'USD',
              reporting_rows: [{ media_buy_id: 'fixture-media-buy', impressions: 1, spend: '0.10' }],
              data_through: '2020-01-01T00:00:00.000Z',
              observed_at: '2020-01-01T00:00:00.000Z',
            }
          : [{ media_buy_id: 'fixture-media-buy', impressions: 1, spend: '0.10' }],
      structuredClone(redactedReportingSourceOfferingV1),
      { replayRetention: { evictSettled: true } }
    );
    const ctx = () => ({ signal: new AbortController().signal });
    const key = index => `count-slice-${String(index).padStart(4, '0')}`;

    // Fill the scope to its 100-execution ceiling, keeping the first readable.
    const first = redactedReportingSourceRequestV1({ sourceExecutionKey: key(0) });
    const sealed = await retained.execute(first, ctx());
    assert.equal(sealed.ok, true);
    const object = (JSON.parse(Buffer.from(Object.values(sealed.manifestBytes)).toString('utf8')).objects ?? [])[0];
    const readFirst = () =>
      retained.read({
        objectRef: object.objectRef,
        objectGeneration: object.objectGeneration,
        sourceScope: first.sourceScope,
        account: first.account,
        delivery_config_id: first.delivery_config_id,
        delivery_config_version: first.delivery_config_version,
        report_definition_id: first.report_definition_id,
        reporting_obligation_id: first.reporting_obligation_id,
        maxBytes: 1024 * 1024,
        signal: new AbortController().signal,
      });
    assert.ok((await readFirst()).byteLength > 0, 'the first execution is replayable');
    for (let index = 1; index < 100; index += 1) {
      assert.equal(
        (await retained.execute(redactedReportingSourceRequestV1({ sourceExecutionKey: key(index) }), ctx())).ok,
        true,
        `slice ${index}`
      );
    }

    // The 101st needs a count reclamation and is then refused.
    invalidTemporal = true;
    const refused = await retained.execute(redactedReportingSourceRequestV1({ sourceExecutionKey: key(100) }), ctx());
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'SOURCE_PERMANENT');

    assert.ok((await readFirst()).byteLength > 0, 'a slice refused after admission must leave the count victim intact');
  });

  test('reclaims global byte pressure from whichever scope holds it', async () => {
    // A fresh scope has no victims of its own, so searching only its own scope
    // left it STAGING_FAILED while other scopes held the global budget.
    //
    // This has to run against tightened ceilings to mean anything: at the
    // shipped 256 MiB global budget these four dozen small slices were three
    // orders of magnitude short of it, no scope ever came under global
    // pressure, and the fresh scope staged without reclaiming at all. The
    // observer makes that non-vacuity explicit -- the fresh scope must
    // actually ask for capacity, and the ask must be answered from another
    // scope's evidence.
    const rows = Array.from({ length: 100 }, (_, index) => ({
      media_buy_id: 'fixture-media-buy',
      impressions: index,
      spend: '0.10',
    }));
    let requests = 0;
    const retained = tightExecutor(
      () => rows,
      structuredClone(redactedReportingSourceOfferingV1),
      { replayRetention: { evictSettled: true } },
      {},
      {
        onCapacityRequest: () => {
          requests += 1;
        },
      }
    );
    const ctx = () => ({ signal: new AbortController().signal });
    const scoped = (scope, index) => {
      const value = redactedReportingSourceRequestV1({
        sourceExecutionKey: `global-${scope}-${String(index).padStart(4, '0')}`,
      });
      value.sourceScope = { connection: `fixture-global-${scope}`, region: 'test' };
      return value;
    };

    // Consume the global budget across other scopes, each staying under its
    // own per-scope ceiling: four slices of roughly a quarter of the scope
    // ceiling each, across twelve scopes, overruns the global one.
    const staged = [];
    for (let scope = 0; scope < 12; scope += 1) {
      for (let index = 0; index < 4; index += 1) {
        const request = scoped(scope, index);
        const result = await retained.execute(request, ctx());
        if (!result.ok) continue;
        const object = (JSON.parse(Buffer.from(Object.values(result.manifestBytes)).toString('utf8')).objects ?? [])[0];
        staged.push({
          objectRef: object.objectRef,
          objectGeneration: object.objectGeneration,
          sourceScope: request.sourceScope,
          account: request.account,
          delivery_config_id: request.delivery_config_id,
          delivery_config_version: request.delivery_config_version,
          report_definition_id: request.report_definition_id,
          reporting_obligation_id: request.reporting_obligation_id,
          maxBytes: 8 * 1024 * 1024,
        });
      }
    }
    assert.ok(staged.length > 0, 'the other scopes must hold staged evidence');
    const readable = async () => {
      let count = 0;
      for (const input of staged) {
        try {
          await retained.read({ ...input, signal: new AbortController().signal });
          count += 1;
        } catch {
          /* reclaimed */
        }
      }
      return count;
    };
    const before = await readable();
    assert.ok(before > 0, 'other scopes must still hold evidence when the fresh scope arrives');
    const asksDuringFill = requests;
    assert.ok(asksDuringFill > 0, 'the fill itself must reach global pressure');

    // A fresh scope must still be able to stage, by reclaiming globally.
    const fresh = await retained.execute(scoped(99, 0), ctx());
    assert.equal(fresh.ok, true, `a fresh scope must reclaim globally, got ${fresh.ok ? '' : fresh.error.code}`);
    assert.ok(
      requests > asksDuringFill,
      'the fresh scope has no victims of its own, so it must have asked for capacity'
    );
    assert.ok(
      (await readable()) < before,
      'and the ask must have been answered from another scope, which is the whole point'
    );
  });

  test('advances past a zero-byte victim when reclaiming for capacity', async () => {
    // An empty slice reclaims its count and state but frees no bytes. Treating
    // that as "nothing left to reclaim" stranded the scope in STAGING_FAILED
    // with byte-producing victims still available behind it.
    const rowsOf = count =>
      Array.from({ length: count }, (_, index) => ({
        media_buy_id: 'fixture-media-buy',
        impressions: index,
        spend: '0.10',
      }));
    const filler = rowsOf(10);
    // Larger than the headroom the fillers leave, so the last slice is the
    // first to face byte pressure and the empty slice is still the oldest.
    const wide = rowsOf(120);
    const FILLERS = 40;
    let issued = 0;
    const retained = tightExecutor(
      () => {
        const index = issued;
        issued += 1;
        if (index === 0) return [];
        return index <= FILLERS ? filler : wide;
      },
      structuredClone(redactedReportingSourceOfferingV1),
      { replayRetention: { evictSettled: true } }
    );
    const ctx = () => ({ signal: new AbortController().signal });
    const key = index => `zero-byte-${String(index).padStart(4, '0')}`;

    // Oldest entry stages nothing, so it is the first victim and frees 0 bytes.
    assert.equal(
      (await retained.execute(redactedReportingSourceRequestV1({ sourceExecutionKey: key(0) }), ctx())).ok,
      true
    );
    for (let index = 1; index <= FILLERS; index += 1) {
      assert.equal(
        (await retained.execute(redactedReportingSourceRequestV1({ sourceExecutionKey: key(index) }), ctx())).ok,
        true,
        `slice ${index}`
      );
    }

    // Under byte pressure the zero-byte victim must not stop the search.
    const last = FILLERS + 1;
    const next = await retained.execute(redactedReportingSourceRequestV1({ sourceExecutionKey: key(last) }), ctx());
    assert.equal(
      next.ok,
      true,
      `slice ${last} must reclaim past the empty victim, got ${next.ok ? '' : next.error.code}`
    );
  });

  test('credits the bytes its count victim is about to release', async () => {
    // The count ceiling reserves a victim the same commit will delete, so its
    // bytes belong to this slice. Discarding them does not fail outright —
    // byte pressure just reclaims more victims instead — so what is asserted
    // is that a single admission consumes only the one victim it needed.
    const rowsOf = count =>
      Array.from({ length: count }, (_, index) => ({
        media_buy_id: 'fixture-media-buy',
        impressions: index,
        spend: '0.10',
      }));
    const large = rowsOf(50);
    const filler = rowsOf(4);
    let issued = 0;
    const retained = tightExecutor(
      () => {
        const index = issued;
        issued += 1;
        // Oldest and the admitting slice are large; the scope in between sits
        // just under its byte ceiling.
        return index === 0 || index === 100 ? large : filler;
      },
      structuredClone(redactedReportingSourceOfferingV1),
      { replayRetention: { evictSettled: true } }
    );
    const ctx = () => ({ signal: new AbortController().signal });
    const key = index => `credit-slice-${String(index).padStart(4, '0')}`;

    const staged = [];
    for (let index = 0; index < 100; index += 1) {
      const request = redactedReportingSourceRequestV1({ sourceExecutionKey: key(index) });
      const sealed = await retained.execute(request, ctx());
      assert.equal(sealed.ok, true, `slice ${index}`);
      const object = (JSON.parse(Buffer.from(Object.values(sealed.manifestBytes)).toString('utf8')).objects ?? [])[0];
      staged.push({
        objectRef: object.objectRef,
        objectGeneration: object.objectGeneration,
        sourceScope: request.sourceScope,
        account: request.account,
        delivery_config_id: request.delivery_config_id,
        delivery_config_version: request.delivery_config_version,
        report_definition_id: request.report_definition_id,
        reporting_obligation_id: request.reporting_obligation_id,
        maxBytes: 8 * 1024 * 1024,
      });
    }
    const readable = async () => {
      let count = 0;
      for (const input of staged) {
        try {
          await retained.read({ ...input, signal: new AbortController().signal });
          count += 1;
        } catch {
          /* reclaimed */
        }
      }
      return count;
    };
    const before = await readable();

    // The 101st hits the count ceiling and needs roughly what its count victim
    // is about to release.
    const next = await retained.execute(redactedReportingSourceRequestV1({ sourceExecutionKey: key(100) }), ctx());
    assert.equal(next.ok, true, `slice 100 must stage, got ${next.ok ? '' : next.error.code}`);

    assert.equal(
      before - (await readable()),
      1,
      'crediting the count victim must make further byte reclamation unnecessary'
    );
  });

  test('never deletes evidence a concurrent replay joined after reservation', async () => {
    // A replay can join a reserved victim between planning and commit.
    // Reservation keeps the entry replayable on purpose, so the joiner must
    // not have its evidence deleted underneath it.
    let gate;
    const gated = new Promise(resolve => {
      gate = resolve;
    });
    let slow = false;
    const retained = tightExecutor(
      async () => {
        if (slow) await gated;
        return [{ media_buy_id: 'fixture-media-buy', impressions: 1, spend: '0.10' }];
      },
      structuredClone(redactedReportingSourceOfferingV1),
      { replayRetention: { evictSettled: true } }
    );
    const ctx = () => ({ signal: new AbortController().signal });
    const key = index => `join-slice-${String(index).padStart(4, '0')}`;

    const oldest = redactedReportingSourceRequestV1({ sourceExecutionKey: key(0) });
    const sealed = await retained.execute(oldest, ctx());
    assert.equal(sealed.ok, true);
    const object = (JSON.parse(Buffer.from(Object.values(sealed.manifestBytes)).toString('utf8')).objects ?? [])[0];
    for (let index = 1; index < 100; index += 1) {
      assert.equal(
        (await retained.execute(redactedReportingSourceRequestV1({ sourceExecutionKey: key(index) }), ctx())).ok,
        true,
        `slice ${index}`
      );
    }

    // Hold the 101st inside its fetch, with the oldest entry reserved.
    slow = true;
    const admitting = retained.execute(redactedReportingSourceRequestV1({ sourceExecutionKey: key(100) }), ctx());
    await new Promise(resolve => setImmediate(resolve));
    // A replay joins the reserved victim while that admission is in flight.
    const replay = await retained.execute(oldest, ctx());
    assert.equal(replay.ok, true, 'a reserved entry stays replayable');
    gate();
    assert.equal((await admitting).ok, true);

    // The joiner's evidence must still be readable.
    const bytes = await retained.read({
      objectRef: object.objectRef,
      objectGeneration: object.objectGeneration,
      sourceScope: oldest.sourceScope,
      account: oldest.account,
      delivery_config_id: oldest.delivery_config_id,
      delivery_config_version: oldest.delivery_config_version,
      report_definition_id: oldest.report_definition_id,
      reporting_obligation_id: oldest.reporting_obligation_id,
      maxBytes: 1024 * 1024,
      signal: new AbortController().signal,
    });
    assert.ok(bytes.byteLength > 0, 'a successful concurrent replay must not be invalidated');
  });

  test('refuses coverage whose constituent-metric product exceeds the slice bound', async () => {
    // Every slice carries one availability cell per constituent-metric pair,
    // and the source contract bounds that product. 501 constituents against
    // two metrics installed cleanly and then failed every execution.
    const many = Array.from({ length: 501 }, (_, index) => {
      const constituent = authorizedConstituent('account-a');
      constituent.constituentId = `constituent-${index}`;
      return constituent;
    });
    const { service } = serviceFixture({ resolveCoverage: () => ({ constituents: many }) });
    await assert.rejects(
      service.installConfiguration(configuration(), { account: { id: 'account-a', ctx_metadata: {} } }),
      /per-slice metric availability bound/,
      '501 constituents x 2 metrics exceeds the bound and must not install'
    );
  });

  test('a stale admission cannot delete a claim that was revoked and re-taken', async t => {
    // A reserves V; a replay revokes it; B re-reserves V; A commits. With a
    // bare reserved flag A saw "reserved" and deleted B's victim — evidence a
    // replay had already been served from.
    //
    // Every wait below is bounded, so a build without the fix fails on the
    // assertion or the budget rather than hanging the suite.
    const budget = async (promise, label, ms = 10_000) => {
      let timer;
      try {
        return await Promise.race([
          promise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const waitUntil = async (predicate, label, ms = 10_000) => {
      const deadline = Date.now() + ms;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    };

    let stall = false;
    let entered = 0;
    const gates = [];
    const retained = createInlineReportingSourceExecutor(
      async () => {
        if (stall) {
          entered += 1;
          await new Promise(resolve => gates.push(resolve));
        }
        return [{ media_buy_id: 'fixture-media-buy', impressions: 1, spend: '0.10' }];
      },
      structuredClone(redactedReportingSourceOfferingV1),
      { replayRetention: { evictSettled: true } }
    );
    const ctx = () => ({ signal: new AbortController().signal });
    const key = index => `aba-slice-${String(index).padStart(4, '0')}`;

    // Whatever the outcome, every held fetch is released and awaited, so a
    // build without the fix fails on its assertion instead of leaving the
    // runner waiting on work nobody will unblock.
    const inFlight = [];
    t.after(async () => {
      stall = false;
      while (gates.length > 0) gates.shift()();
      await Promise.allSettled(inFlight);
    });

    const oldest = redactedReportingSourceRequestV1({ sourceExecutionKey: key(0) });
    const sealed = await retained.execute(oldest, ctx());
    assert.equal(sealed.ok, true);
    const object = (JSON.parse(Buffer.from(Object.values(sealed.manifestBytes)).toString('utf8')).objects ?? [])[0];
    for (let index = 1; index < 100; index += 1) {
      assert.equal(
        (await retained.execute(redactedReportingSourceRequestV1({ sourceExecutionKey: key(index) }), ctx())).ok,
        true,
        `slice ${index}`
      );
    }

    // A reserves the oldest and is held inside its fetch.
    stall = true;
    const admissionA = retained.execute(redactedReportingSourceRequestV1({ sourceExecutionKey: key(100) }), ctx());
    inFlight.push(admissionA);
    await waitUntil(() => entered === 1, 'admission A to enter its fetch');

    // A replay revokes A's claim on the oldest entry.
    assert.equal((await retained.execute(oldest, ctx())).ok, true, 'a claimed entry stays replayable');

    // B re-reserves that same entry and is held too.
    const admissionB = retained.execute(redactedReportingSourceRequestV1({ sourceExecutionKey: key(101) }), ctx());
    inFlight.push(admissionB);
    await waitUntil(() => entered === 2, 'admission B to enter its fetch');

    // A commits first. Its claim was revoked and re-taken, so it must leave
    // the entry alone — B still holds the claim and has not committed.
    gates.shift()();
    assert.equal((await budget(admissionA, 'admission A')).ok, true);

    const readOldest = () =>
      retained.read({
        objectRef: object.objectRef,
        objectGeneration: object.objectGeneration,
        sourceScope: oldest.sourceScope,
        account: oldest.account,
        delivery_config_id: oldest.delivery_config_id,
        delivery_config_version: oldest.delivery_config_version,
        report_definition_id: oldest.report_definition_id,
        reporting_obligation_id: oldest.reporting_obligation_id,
        maxBytes: 1024 * 1024,
        signal: new AbortController().signal,
      });
    const bytes = await budget(readOldest(), 'read after A committed');
    assert.ok(bytes.byteLength > 0, "a stale commit must not delete another transaction's claim");

    gates.shift()();
    assert.equal((await budget(admissionB, 'admission B')).ok, true);
  });

  test('installs the recovery window it advertises, so pending matches the promise', async () => {
    // recoveryDeadlineAt drives the buyer-facing consumer_status_pending
    // signal, and it is computed from the configured window. A configuration
    // undercutting the advertised value marked buyers pending hours before the
    // deadline the capability promised.
    const { service } = serviceFixture();
    assert.equal(service.capabilities.automated_recovery_window_seconds, 86_400);
    await assert.rejects(
      service.installConfiguration(
        configuration({
          schedule: {
            anchor: '2026-09-01T00:00:00.000Z',
            periodMilliseconds: 86_400_000,
            deliverySlaMilliseconds: 0,
            recoveryWindowMilliseconds: 3_600_000,
          },
        }),
        { account: { id: 'account-a', ctx_metadata: {} } }
      ),
      /must equal the advertised automated recovery window/,
      'a shorter window would page buyers before the advertised deadline'
    );

    const installed = await service.installConfiguration(configuration(), {
      account: { id: 'account-a', ctx_metadata: {} },
    });
    assert.equal(installed.schedule.recoveryWindowMilliseconds, 86_400_000);
  });

  /**
   * Drive an ABA race deterministically: fill a scope, hold one admission
   * inside its fetch, let a replay revoke its claim, let a second admission
   * re-take that claim, then release them in order. Every wait is bounded and
   * every held fetch is drained, so a build without the fix fails on an
   * assertion rather than stranding the runner.
   */
  function abaRace(t, rowsFor, capacities = {}) {
    const gates = [];
    const inFlight = [];
    let entered = 0;
    let stall = false;
    let issued = 0;
    const retained = tightExecutor(
      async () => {
        const index = issued;
        issued += 1;
        if (stall) {
          entered += 1;
          await new Promise(resolve => gates.push(resolve));
        }
        return rowsFor(index);
      },
      structuredClone(redactedReportingSourceOfferingV1),
      { replayRetention: { evictSettled: true } },
      capacities
    );
    t.after(async () => {
      stall = false;
      while (gates.length > 0) gates.shift()();
      await Promise.allSettled(inFlight);
    });
    const ctx = () => ({ signal: new AbortController().signal });
    const budget = async (promise, label, ms = 10_000) => {
      let timer;
      try {
        return await Promise.race([
          promise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const waitUntil = async (predicate, label, ms = 10_000) => {
      const deadline = Date.now() + ms;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    };
    const readInputFor = (request, sealed) => {
      const object = (JSON.parse(Buffer.from(Object.values(sealed.manifestBytes)).toString('utf8')).objects ?? [])[0];
      return {
        objectRef: object.objectRef,
        objectGeneration: object.objectGeneration,
        sourceScope: request.sourceScope,
        account: request.account,
        delivery_config_id: request.delivery_config_id,
        delivery_config_version: request.delivery_config_version,
        report_definition_id: request.report_definition_id,
        reporting_obligation_id: request.reporting_obligation_id,
        maxBytes: 8 * 1024 * 1024,
      };
    };
    return {
      retained,
      ctx,
      budget,
      waitUntil,
      readInputFor,
      read: input => retained.read({ ...input, signal: new AbortController().signal }),
      request: key => redactedReportingSourceRequestV1({ sourceExecutionKey: key }),
      openGate: () => gates.shift()(),
      entered: () => entered,
      beginStalling: () => {
        stall = true;
      },
      track: promise => {
        inFlight.push(promise);
        return promise;
      },
    };
  }

  test('replaces one revoked claim with one victim, not the whole executor', async t => {
    // A reserves entry0; a replay revokes it; B re-reserves it; A commits. A
    // owes exactly one count and one victim's bytes. Growing the replacement
    // loop's own bound made it reclaim every eligible execution instead.
    const row = [{ media_buy_id: 'fixture-media-buy', impressions: 1, spend: '0.10' }];
    const race = abaRace(t, () => row);
    const key = index => `aba-count-${String(index).padStart(4, '0')}`;

    const staged = [];
    for (let index = 0; index < 100; index += 1) {
      const request = race.request(key(index));
      const sealed = await race.retained.execute(request, race.ctx());
      assert.equal(sealed.ok, true, `slice ${index}`);
      staged.push(race.readInputFor(request, sealed));
    }
    const oldest = race.request(key(0));

    race.beginStalling();
    const admissionA = race.track(race.retained.execute(race.request(key(100)), race.ctx()));
    await race.waitUntil(() => race.entered() === 1, 'admission A to enter its fetch');
    assert.equal((await race.retained.execute(oldest, race.ctx())).ok, true, 'a claimed entry stays replayable');
    const admissionB = race.track(race.retained.execute(race.request(key(101)), race.ctx()));
    await race.waitUntil(() => race.entered() === 2, 'admission B to enter its fetch');

    race.openGate();
    assert.equal((await race.budget(admissionA, 'admission A')).ok, true);

    assert.ok((await race.budget(race.read(staged[0]), 'entry0')).byteLength > 0, 'the re-taken claim survives');
    let survivors = 0;
    for (let index = 1; index < 100; index += 1) {
      try {
        await race.read(staged[index]);
        survivors += 1;
      } catch {
        /* reclaimed */
      }
    }
    assert.equal(survivors, 98, `one revoked claim must cost exactly one replacement, saw ${99 - survivors} lost`);

    race.openGate();
    await race.budget(admissionB, 'admission B').catch(() => undefined);
  });

  test('repays only the credit a revoked claim actually granted', async t => {
    // entry0 is the only entry in the scope holding bytes. A reserves it for
    // the count ceiling and a replay revokes that claim while A is still
    // inside its fetch -- before any of entry0's bytes had been granted to A
    // as capacity. Charging A for entry0's full staged size at commit invented
    // debt it never spent: the empty fillers could not repay it, so a slice
    // that comfortably fits was refused. Only the count is owed, and it is
    // owed in full.
    const big = Array.from({ length: 60 }, (_, index) => ({
      media_buy_id: 'fixture-media-buy',
      impressions: index,
      spend: '0.10',
    }));
    const race = abaRace(t, index => (index === 0 || index >= 10 ? big : []), { scopeExecutions: 10 });
    const key = index => `aba-credit-${String(index).padStart(4, '0')}`;

    const oldest = race.request(key(0));
    const sealedOldest = await race.retained.execute(oldest, race.ctx());
    assert.equal(sealedOldest.ok, true);
    const oldestRead = race.readInputFor(oldest, sealedOldest);
    const fillerReads = [];
    for (let index = 1; index < 10; index += 1) {
      const request = race.request(key(index));
      const sealed = await race.retained.execute(request, race.ctx());
      assert.equal(sealed.ok, true, `filler ${index}`);
      fillerReads.push(race.readInputFor(request, sealed));
    }

    race.beginStalling();
    const admissionA = race.track(race.retained.execute(race.request(key(10)), race.ctx()));
    await race.waitUntil(() => race.entered() === 1, 'admission A to enter its fetch');
    // A replay revokes A's claim on the only byte-holding victim, before any of
    // its bytes were ever granted.
    assert.equal((await race.retained.execute(oldest, race.ctx())).ok, true);
    const admissionB = race.track(race.retained.execute(race.request(key(11)), race.ctx()));
    await race.waitUntil(() => race.entered() === 2, 'admission B to enter its fetch');

    race.openGate();
    const outcome = await race.budget(admissionA, 'admission A');
    assert.equal(outcome.ok, true, `no bytes were granted, so none are owed: ${outcome.ok ? '' : outcome.error.code}`);

    assert.ok(
      (await race.budget(race.read(oldestRead), 'oldest')).byteLength > 0,
      'the revoked victim keeps every byte it holds'
    );
    let survivors = 0;
    for (const input of fillerReads) {
      try {
        await race.read(input);
        survivors += 1;
      } catch {
        /* reclaimed */
      }
    }
    assert.equal(survivors, fillerReads.length - 1, 'exactly one empty filler repaid the count debt');

    race.openGate();
    await race.budget(admissionB, 'admission B').catch(() => undefined);
  });

  test('a failed commit deletes nothing across every tenant', async t => {
    // A is admitted past both ceilings, so it reserves a neighbouring tenant's
    // entry for the global count and its own scope's only entry for the
    // scope count. A replay revokes the scoped claim while A is fetching, and the
    // scope has nothing settled left to replace it with -- the only other
    // entries there are two admissions still in flight. Deleting the owned
    // victims before proving that replacement erased the neighbouring tenant's
    // evidence and then failed staging anyway.
    const rows = Array.from({ length: 40 }, (_, index) => ({
      media_buy_id: 'fixture-media-buy',
      impressions: index,
      spend: '0.10',
    }));
    const race = abaRace(t, () => rows, { executions: 3, scopeExecutions: 1 });
    const neighbour = index => {
      const value = race.request(`commit-atomic-neighbour-${index}`);
      value.sourceScope = { connection: `fixture-neighbour-${index}`, region: 'test' };
      return value;
    };

    // Two neighbouring tenants, one retained execution each, staged first so
    // the global ceiling reaches for their entries before this scope's.
    const neighbourReads = [];
    for (let index = 0; index < 2; index += 1) {
      const request = neighbour(index);
      const sealed = await race.retained.execute(request, race.ctx());
      assert.equal(sealed.ok, true, `neighbour ${index}`);
      neighbourReads.push(race.readInputFor(request, sealed));
    }
    const oldest = race.request('commit-atomic-0000');
    const sealedOldest = await race.retained.execute(oldest, race.ctx());
    assert.equal(sealedOldest.ok, true);
    const oldestRead = race.readInputFor(oldest, sealedOldest);

    race.beginStalling();
    const admissionA = race.track(race.retained.execute(race.request('commit-atomic-0001'), race.ctx()));
    await race.waitUntil(() => race.entered() === 1, 'admission A to enter its fetch');
    assert.equal((await race.retained.execute(oldest, race.ctx())).ok, true, 'the scoped claim is revoked');
    const admissionB = race.track(race.retained.execute(race.request('commit-atomic-0002'), race.ctx()));
    await race.waitUntil(() => race.entered() === 2, 'admission B to enter its fetch');

    race.openGate();
    const outcome = await race.budget(admissionA, 'admission A');
    assert.equal(outcome.ok, false, 'the scoped count debt cannot be repaid, so staging must be refused');
    assert.equal(outcome.error.code, 'STAGING_FAILED');

    // Nothing was deleted: not the revoked victim, and not either of the
    // neighbouring tenant's staged objects.
    assert.ok((await race.budget(race.read(oldestRead), 'oldest')).byteLength > 0, 'revoked victim survives');
    for (const [index, input] of neighbourReads.entries()) {
      assert.ok(
        (await race.budget(race.read(input), `neighbour ${index}`)).byteLength > 0,
        `a failed commit must not evict tenant evidence (neighbour ${index})`
      );
    }

    race.openGate();
    await race.budget(admissionB, 'admission B').catch(() => undefined);
  });

  test('stops reclaiming once capacity cannot grow', async () => {
    // When the binding ceiling is the per-object bound, freeing settled
    // evidence moves nothing. Retrying anyway re-projected the response once
    // per reclaimable victim -- synchronously, holding the executor the whole
    // time -- and reached the same terminal answer. Exactly one request for
    // more capacity is made, and it is the one that proves no more is coming.
    const filler = Array.from({ length: 10 }, (_, index) => ({
      media_buy_id: 'fixture-media-buy',
      impressions: index,
      spend: '0.10',
    }));
    // Projects to well over the 4 KiB per-object ceiling below.
    const oversized = Array.from({ length: 400 }, (_, index) => ({
      media_buy_id: 'fixture-media-buy',
      impressions: index,
      spend: '0.10',
    }));
    let requests = 0;
    let issued = 0;
    const VICTIMS = 20;
    const retained = tightExecutor(
      () => {
        const index = issued;
        issued += 1;
        return index < VICTIMS ? filler : oversized;
      },
      structuredClone(redactedReportingSourceOfferingV1),
      { replayRetention: { evictSettled: true } },
      { object: 4 * 1024 },
      {
        onCapacityRequest: () => {
          requests += 1;
        },
      }
    );
    const ctx = () => ({ signal: new AbortController().signal });
    const key = index => `object-bound-${String(index).padStart(4, '0')}`;

    const staged = [];
    for (let index = 0; index < VICTIMS; index += 1) {
      const request = redactedReportingSourceRequestV1({ sourceExecutionKey: key(index) });
      const sealed = await retained.execute(request, ctx());
      assert.equal(sealed.ok, true, `victim ${index}`);
      const object = (JSON.parse(Buffer.from(Object.values(sealed.manifestBytes)).toString('utf8')).objects ?? [])[0];
      staged.push({
        objectRef: object.objectRef,
        objectGeneration: object.objectGeneration,
        sourceScope: request.sourceScope,
        account: request.account,
        delivery_config_id: request.delivery_config_id,
        delivery_config_version: request.delivery_config_version,
        report_definition_id: request.report_definition_id,
        reporting_obligation_id: request.reporting_obligation_id,
        maxBytes: 8 * 1024 * 1024,
      });
    }
    assert.equal(requests, 0, 'the fillers fit without asking for capacity');

    const refused = await retained.execute(
      redactedReportingSourceRequestV1({ sourceExecutionKey: key(VICTIMS) }),
      ctx()
    );
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'STAGING_FAILED');
    assert.equal(requests, 1, `an object-bound slice must ask once, asked ${requests} times`);

    // And it reclaimed nothing on the way out.
    for (const [index, input] of staged.entries()) {
      const bytes = await retained.read({ ...input, signal: new AbortController().signal });
      assert.ok(bytes.byteLength > 0, `victim ${index} must survive an object-bound refusal`);
    }
  });

  test('a cross-scope replacement does not satisfy scoped count debt', async t => {
    // Every entry is an empty NDJSON slice, so the revoked victim holds no
    // bytes at all and only its count is owed. Repaying that from the
    // neighbouring scope -- which planReclaim reaches first, having been
    // staged first -- leaves the requesting scope holding 101 executions
    // against a ceiling of 100, so scoped count is owed independently of the
    // global count and independently of bytes.
    const race = abaRace(t, () => []);
    const key = index => `scoped-count-${String(index).padStart(4, '0')}`;

    // A neighbouring scope whose settled entries a count-only repair would take.
    const otherReads = [];
    for (let index = 0; index < 5; index += 1) {
      const other = race.request(`scoped-count-other-${index}`);
      other.sourceScope = { connection: 'fixture-other-scope', region: 'test' };
      const sealed = await race.retained.execute(other, race.ctx());
      assert.equal(sealed.ok, true, `other ${index}`);
      otherReads.push(race.readInputFor(other, sealed));
    }

    const scopeReads = [];
    for (let index = 0; index < 100; index += 1) {
      const request = race.request(key(index));
      const sealed = await race.retained.execute(request, race.ctx());
      assert.equal(sealed.ok, true, `slice ${index}`);
      scopeReads.push(race.readInputFor(request, sealed));
    }
    const oldest = race.request(key(0));

    race.beginStalling();
    const admissionA = race.track(race.retained.execute(race.request(key(100)), race.ctx()));
    await race.waitUntil(() => race.entered() === 1, 'admission A to enter its fetch');
    assert.equal((await race.retained.execute(oldest, race.ctx())).ok, true, 'the claim is revoked by a replay');
    const admissionB = race.track(race.retained.execute(race.request(key(101)), race.ctx()));
    await race.waitUntil(() => race.entered() === 2, 'admission B to enter its fetch');

    race.openGate();
    assert.equal((await race.budget(admissionA, 'admission A')).ok, true);

    const survivors = async inputs => {
      let count = 0;
      for (const input of inputs) {
        try {
          await race.read(input);
          count += 1;
        } catch {
          /* reclaimed */
        }
      }
      return count;
    };
    // Admission A added one execution to this scope, so exactly one of its
    // originals must have been reclaimed to stay at the ceiling.
    assert.equal(await survivors(scopeReads), 99, 'the scoped count debt must be repaid inside the scope');
    assert.equal(await survivors(otherReads), 5, "a neighbouring scope must not pay this scope's count debt");

    race.openGate();
    await race.budget(admissionB, 'admission B').catch(() => undefined);
  });

  test('refuses to widen a tenant cycle into a deployment-wide scan without the explicit opt-in', async () => {
    const { service } = serviceFixture();
    const seen = [];
    service.producer.planObligations = async (_now, options) => {
      seen.push(['plan', options?.account_id]);
      return [];
    };
    service.producer.runWorker = async options => {
      seen.push(['worker', options?.account_id]);
      return { claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 };
    };

    for (const cycle of [{ accountId: '' }, { accountId: '   '.repeat(100) }, {}, { deploymentWide: false }]) {
      await assert.rejects(
        service.runCycle(cycle),
        /deploymentWide: true or a bounded non-empty accountId/,
        `an unscoped cycle must fail closed: ${JSON.stringify(cycle)}`
      );
    }
    await assert.rejects(
      service.runCycle({ deploymentWide: true, accountId: 'account-a' }),
      /cannot combine deploymentWide with an accountId/
    );
    assert.deepEqual(seen, [], 'no rejected cycle reached the producer');

    await service.runCycle({ deploymentWide: true });
    assert.deepEqual(seen, [
      ['plan', undefined],
      ['worker', undefined],
    ]);
  });

  test('pins the official deadline to the advertised delivery SLA', async () => {
    const officialAdapter = adapter();
    const { cadence, ...sourceOffering } = officialAdapter.sourceOffering;
    officialAdapter.sourceOffering = {
      ...sourceOffering,
      publicationClass: 'AUTHORITATIVE',
      finalization: {
        // Finalizes 01:00 source-local the same day, then PT15M to publish:
        // reachable inside the PT2H official SLA advertised below.
        schedule: { sourceLocalReadyTime: '01:00', daysAfterPeriodEnd: 0 },
        expectedAvailabilityLag: cadence.expectedAvailabilityLag,
        // Worst case 1h after a 01:00 finalization = a 2h floor, exactly the
        // PT2H the offering advertises below.
        worstCaseAvailabilityLag: 'PT1H',
        triggerSupport: cadence.triggerSupport,
        correctionWindow: 'P7D',
        correctionPolicy: 'immutable_correction',
      },
      revisionSemantics: 'official_with_declared_correction_policy',
    };
    officialAdapter.deliveryOffering.supported_finality = ['official'];
    officialAdapter.deliveryOffering.schedule.delivery_sla = 'PT2H';
    const { service } = serviceFixture({ adapters: { fixture: officialAdapter } });
    const advertised = service.capabilities.offerings[0].schedule.delivery_sla;
    assert.equal(advertised, 'PT2H');

    const official = overrides =>
      configuration({
        requiredFinality: 'official',
        finalityPolicy: {
          policyId: 'policy-1',
          basis: 'contractual_cutoff',
          durationAfterPeriodEndMilliseconds: 7_200_000,
        },
        schedule: {
          anchor: '2026-09-01T00:00:00.000Z',
          periodMilliseconds: 86_400_000,
          deliverySlaMilliseconds: 7_200_000,
          recoveryWindowMilliseconds: 86_400_000,
          ...overrides,
        },
      });
    const context = { account: { id: 'account-a', ctx_metadata: {} } };

    await assert.rejects(
      service.installConfiguration(official({ officialAfterMilliseconds: 21_600_000 }), context),
      /official deadline must equal the advertised delivery SLA/,
      'a divergent official deadline would make discovery untruthful'
    );

    // The omitted deadline derives the advertised SLA, and an explicit one may
    // only restate it; both describe the same expected_at.
    const derived = await service.installConfiguration(official(), context);
    assert.equal(derived.schedule.officialAfterMilliseconds, undefined);
    assert.equal(derived.schedule.deliverySlaMilliseconds, 7_200_000);
    const restated = await service.installConfiguration(
      { ...official({ officialAfterMilliseconds: 7_200_000 }), delivery_config_id: 'delivery-config-restated' },
      context
    );
    assert.equal(restated.schedule.officialAfterMilliseconds, 7_200_000);
  });

  test('replays a pre-service configuration generation without breaking its fingerprint', async () => {
    const { service, store } = serviceFixture();
    const context = { account: { id: 'account-a', ctx_metadata: {} } };
    const input = configuration();
    const { expectedCurrency, expectedSourceTimezone, sourceSettings, ...ledgerInput } = input;

    // Exactly what a pre-service deployment installed straight through the
    // producer: no reserved adapter route key in sourceScope.
    const legacy = await service.producer.installConfiguration({
      ...ledgerInput,
      account: { account_id: 'account-a' },
      sourceScope: { network_id: 'network-account-a' },
      sourceTimezone: 'UTC',
      sourceSettings: { ...sourceSettings, currency: 'USD' },
      contract: structuredClone(redactedReportingSourceOfferingV1.contract),
      constituents: [authorizedConstituent('account-a')],
      mediaBuyIds: ['media-buy-account-a'],
    });
    assert.equal(legacy.sourceScope._adcp_reporting_adapter, undefined);

    const replayed = await service.installConfiguration(configuration(), context);
    assert.equal(replayed.configurationId, legacy.configurationId);
    assert.equal(replayed.semanticFingerprint, legacy.semanticFingerprint);
    assert.deepEqual(replayed.sourceScope, { network_id: 'network-account-a' });
    assert.equal((await store.listConfigurations('account-a')).length, 1);

    // The keyless scope is reused only for that exact predecessor: a changed
    // route still fails immutability, and a new generation carries the key.
    const rerouted = serviceFixture({
      store,
      resolveSource: () => ({ adapterId: 'fixture', sourceScope: { network_id: 'other' }, sourceTimezone: 'UTC' }),
    });
    await assert.rejects(rerouted.service.installConfiguration(configuration(), context), /immutable/i);

    const next = await service.installConfiguration(configuration({ delivery_config_version: 2 }), context);
    assert.deepEqual(next.sourceScope, {
      network_id: 'network-account-a',
      _adcp_reporting_adapter: 'fixture',
    });
  });

  test('warns about scheduler failures nobody was configured to observe', async t => {
    // The scheduler is a durable loop that must not die, so both a roster
    // resolver that throws and a tenant cycle that throws are caught and the
    // loop continues. Without an onError they were then dropped entirely: a
    // deployment could run zero tenants every interval, indefinitely, with
    // nothing in its logs.
    const warnings = [];
    const logger = { warn: message => warnings.push(message) };
    // Bounded: a build that drops the warn must fail an assertion rather than
    // leave the runner waiting on a condition nobody will satisfy.
    const settle = async (predicate, label, ms = 5_000) => {
      const deadline = Date.now() + ms;
      while (!predicate()) {
        if (Date.now() > deadline) return false;
        await new Promise(resolve => setTimeout(resolve, 2));
      }
      return true;
    };

    // 1. Roster resolution failure with no onError.
    const roster = serviceFixture().service;
    let planned = 0;
    roster.producer.planObligations = async () => {
      planned += 1;
      return [];
    };
    roster.producer.runWorker = async () => ({ claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 });
    t.after(() => roster.stop());
    roster.start({
      intervalMilliseconds: 60_000,
      accountIds: () => {
        throw new Error('tenant directory is unreachable');
      },
      logger,
    });
    assert.equal(await settle(() => warnings.length >= 1, 'a roster warning'), true, 'a roster failure must warn');
    await roster.stop();
    assert.equal(planned, 0, 'a failed roster runs no tenants');
    assert.match(warnings[0], /^\[adcp\/reporting\] scheduler could not resolve its account roster/);
    assert.match(warnings[0], /tenant directory is unreachable/);

    // 2. Per-tenant cycle failure with no onError, and the tenants behind it
    //    still run.
    warnings.length = 0;
    const cycle = serviceFixture().service;
    const attempted = [];
    cycle.producer.planObligations = async (_now, options) => {
      attempted.push(options?.account_id);
      if (options?.account_id === 'account-a') throw new Error('account-a upstream is down');
      return [];
    };
    cycle.producer.runWorker = async () => ({ claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 });
    t.after(() => cycle.stop());
    cycle.start({
      intervalMilliseconds: 60_000,
      accountIds: ['account-a', 'account-b', 'account-c'],
      logger,
    });
    assert.equal(await settle(() => attempted.length >= 3, 'three tenant attempts'), true, 'every tenant must run');
    assert.equal(await settle(() => warnings.length >= 1, 'a cycle warning'), true, 'a cycle failure must warn');
    await cycle.stop();
    assert.deepEqual(attempted, ['account-a', 'account-b', 'account-c'], 'isolation is unchanged');
    assert.equal(warnings.length, 1, 'only the failing tenant is warned about');
    assert.match(warnings[0], /^\[adcp\/reporting\] scheduler cycle failed for account account-a/);
    assert.match(warnings[0], /later tenants continue/);
    assert.match(warnings[0], /account-a upstream is down/);
  });

  test('leaves reporting to a configured onError, except when it throws', async t => {
    // A configured observer owns reporting: warning alongside it would
    // duplicate every failure into a log sink the adopter did not choose. An
    // observer that throws is the exception -- it would otherwise take both
    // its own failure and the one it was handed.
    const warnings = [];
    const logger = { warn: message => warnings.push(message) };
    const settle = async (predicate, ms = 5_000) => {
      const deadline = Date.now() + ms;
      while (!predicate()) {
        if (Date.now() > deadline) return false;
        await new Promise(resolve => setTimeout(resolve, 2));
      }
      return true;
    };

    const observed = serviceFixture().service;
    const errors = [];
    const failing = (_now, options) => {
      if (options?.account_id === 'account-a') throw new Error('account-a upstream is down');
      return Promise.resolve([]);
    };
    observed.producer.planObligations = failing;
    observed.producer.runWorker = async () => ({ claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 });
    t.after(() => observed.stop());
    observed.start({
      intervalMilliseconds: 60_000,
      accountIds: ['account-a', 'account-b'],
      onError: error => {
        errors.push(String(error));
      },
      logger,
    });
    assert.equal(await settle(() => errors.length >= 1), true, 'the observer must be called');
    await observed.stop();
    assert.match(errors[0], /account-a upstream is down/);
    assert.deepEqual(warnings, [], 'a configured observer is never duplicated');

    // An observer that throws leaves both failures visible, once.
    const broken = serviceFixture().service;
    broken.producer.planObligations = failing;
    broken.producer.runWorker = async () => ({ claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 });
    t.after(() => broken.stop());
    const seen = [];
    broken.start({
      intervalMilliseconds: 60_000,
      accountIds: ['account-a', 'account-b'],
      onError: error => {
        seen.push(error);
        throw new Error('pager webhook rejected the alert');
      },
      logger,
    });
    assert.equal(await settle(() => warnings.length >= 1), true, 'a throwing observer must not silence the failure');
    await broken.stop();
    assert.equal(seen.length, 1, 'the observer still ran');
    assert.equal(warnings.length, 1, 'and the failure surfaced exactly once');
    assert.match(warnings[0], /account-a upstream is down/);
    assert.match(warnings[0], /the configured onError also threw: pager webhook rejected the alert/);
  });

  test('survives an observer error no string can be built from', async t => {
    // The diagnostic is assembled before the try that guards the logger call,
    // so a throw while describing the error escaped reportSchedulerError,
    // rejected the scheduler loop and surfaced as an unhandled rejection --
    // killing a durable background loop, or the host, over an error object's
    // shape. Every value here is hostile to coercion and property access.
    const rejections = [];
    const onRejection = reason => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    t.after(() => process.off('unhandledRejection', onRejection));

    const throwingCoercion = {
      get message() {
        throw new Error('message getter refuses');
      },
      [Symbol.toPrimitive]() {
        throw new Error('toPrimitive refuses');
      },
      toString() {
        throw new Error('toString refuses');
      },
    };
    const hostile = [
      // `String(...)` on this throws: no prototype, so no toString at all.
      Object.create(null),
      throwingCoercion,
      // Traps the prototype walk `instanceof` performs.
      new Proxy(new Error('proxied'), {
        getPrototypeOf() {
          throw new Error('getPrototypeOf refuses');
        },
        get() {
          throw new Error('get refuses');
        },
      }),
    ];

    for (const [index, observerError] of hostile.entries()) {
      const warnings = [];
      const service = serviceFixture().service;
      let attempted = 0;
      service.producer.planObligations = async () => {
        attempted += 1;
        throw new Error('upstream is down');
      };
      service.producer.runWorker = async () => ({ claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 });
      t.after(() => service.stop());
      service.start({
        intervalMilliseconds: 60_000,
        accountIds: ['account-a', 'account-b'],
        onError: () => {
          throw observerError;
        },
        logger: { warn: message => warnings.push(message) },
      });
      const deadline = Date.now() + 5_000;
      while (warnings.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
      await service.stop();

      // The loop survived: both tenants ran and each produced exactly one
      // warning, with the original failure still named.
      assert.equal(attempted, 2, `case ${index}: later tenants must still run`);
      assert.equal(warnings.length, 2, `case ${index}: exactly one warning per failing tenant`);
      for (const warning of warnings) {
        assert.match(warning, /^\[adcp\/reporting\] scheduler cycle failed for account account-[ab]/);
        assert.match(warning, /upstream is down/, `case ${index}: the original failure stays observable`);
        // Either bounded placeholder is correct: a null-prototype object is
        // described rather than coerced, while a throwing getter or trap is
        // caught outright. Neither ever runs the hostile code's output.
        assert.match(warning, /the configured onError also threw: (<unreportable error>|non-Error scheduler failure)/);
        assert.equal(warning.includes('refuses'), false, `case ${index}: hostile text must not reach the log`);
      }
    }

    // Nothing escaped as an unhandled rejection.
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(rejections, [], 'describing an error must never reject the scheduler loop');
  });

  test('calls a class-based logger on its own receiver', async t => {
    // `const warn = options.logger.warn` drops the receiver, so a pino,
    // winston or class-style logger threw inside `warn` and the warning was
    // swallowed by the guard that exists for a logger's own failures.
    class SchedulerLogger {
      constructor() {
        this.lines = [];
      }
      warn(message) {
        // Reads `this`: an unbound call throws here.
        this.lines.push(message);
      }
    }
    const logger = new SchedulerLogger();
    assert.equal(Object.hasOwn(logger, 'warn'), false, 'warn must live on the prototype');

    const service = serviceFixture().service;
    service.producer.planObligations = async () => {
      throw new Error('account-a upstream is down');
    };
    service.producer.runWorker = async () => ({ claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 });
    t.after(() => service.stop());
    service.start({ intervalMilliseconds: 60_000, accountIds: ['account-a'], logger });
    const deadline = Date.now() + 5_000;
    while (logger.lines.length < 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
    await service.stop();

    assert.equal(logger.lines.length, 1, 'a prototype-method logger must receive the warning');
    assert.match(logger.lines[0], /account-a upstream is down/);
  });

  test('bounds a scheduler warning however long the failure message is', async t => {
    const warnings = [];
    const service = serviceFixture().service;
    service.producer.planObligations = async () => {
      // Short words, so credential redaction has nothing to collapse and the
      // length that reaches the log is the bound's alone.
      throw new Error('upstream said '.concat('nope '.repeat(50_000)));
    };
    service.producer.runWorker = async () => ({ claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 });
    t.after(() => service.stop());
    service.start({
      intervalMilliseconds: 60_000,
      accountIds: ['account-a'],
      logger: { warn: message => warnings.push(message) },
    });
    const deadline = Date.now() + 5_000;
    while (warnings.length < 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
    await service.stop();

    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].length < 1_024, `the warning must stay bounded, saw ${warnings[0].length} chars`);
    assert.match(warnings[0], /scheduler cycle failed for account account-a/);
  });

  test('keeps a scheduler warning free of credentials and stacks', async t => {
    const warnings = [];
    const service = serviceFixture().service;
    service.producer.planObligations = async () => {
      throw new Error('upstream refused Authorization: Bearer abcdef0123456789abcdef0123456789');
    };
    service.producer.runWorker = async () => ({ claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 });
    t.after(() => service.stop());
    service.start({
      intervalMilliseconds: 60_000,
      accountIds: ['account-a'],
      logger: { warn: message => warnings.push(message) },
    });
    const deadline = Date.now() + 5_000;
    while (warnings.length < 1 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
    await service.stop();
    assert.equal(warnings.length, 1, 'the failure must warn');

    assert.equal(warnings[0].includes('abcdef0123456789abcdef0123456789'), false, 'the bearer must be redacted');
    assert.match(warnings[0], /Authorization=<redacted>/);
    assert.equal(warnings[0].includes('\n'), false, 'a stack must never reach the log line');
  });

  test('keeps scheduling later tenants after one account cycle fails', async () => {
    const { service } = serviceFixture();
    const planned = [];
    const errors = [];
    service.producer.planObligations = async (_now, options) => {
      planned.push(options?.account_id);
      if (options?.account_id === 'account-a') throw new Error('account-a upstream is down');
      return [];
    };
    service.producer.runWorker = async () => ({ claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 });

    service.start({
      intervalMilliseconds: 60_000,
      accountIds: ['account-a', 'account-b', 'account-c'],
      onError: error => {
        errors.push(String(error));
      },
    });
    while (planned.length < 3) await new Promise(resolve => setImmediate(resolve));
    await service.stop();

    assert.deepEqual(planned, ['account-a', 'account-b', 'account-c']);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /account-a upstream is down/);
  });

  test('runs explicitly per account and shuts down a deployment-wide scheduler gracefully', async () => {
    const { service } = serviceFixture();
    // The deployment-wide scheduler works off the ledger's account roster, so
    // give it one installed tenant to find.
    await service.installConfiguration(configuration(), { account: { id: 'account-a', ctx_metadata: {} } });
    const seen = [];
    service.producer.planObligations = async (_now, options) => {
      seen.push(['plan', options?.account_id]);
      return [];
    };
    service.producer.runWorker = async options => {
      seen.push(['worker', options?.account_id]);
      return { claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0 };
    };
    await service.runCycle({ accountId: 'account-a' });
    assert.deepEqual(seen, [
      ['plan', 'account-a'],
      ['worker', 'account-a'],
    ]);

    seen.length = 0;
    // A deployment-wide scheduler now enumerates the ledger's roster so each
    // tenant gets its own bounded cycle; `runCycle({ deploymentWide: true })`
    // remains the single unscoped sweep for callers that want it.
    service.start({ intervalMilliseconds: 60_000, deploymentWide: true });
    for (let tick = 0; tick < 200 && seen.length < 2; tick += 1) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await service.stop();
    assert.equal(service.running, false);
    assert.deepEqual(seen, [
      ['plan', 'account-a'],
      ['worker', 'account-a'],
    ]);

    const errors = [];
    service.start({
      intervalMilliseconds: 60_000,
      accountIds: () => undefined,
      onError: error => {
        errors.push(error);
        throw new Error('observer failure');
      },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.running, true);
    await service.stop();
    assert.match(String(errors[0]), /must return an array/);
  });

  test('scheduled lock retries target the contended generation', async t => {
    const { service } = serviceFixture();
    const attempts = [];
    service.producer.planObligations = async () => [];
    service.producer.runWorker = async options => {
      attempts.push(options);
      return {
        claimed: 0,
        revisionsCommitted: 0,
        notReady: 0,
        failed: 0,
        reconcilesDeferred: 0,
        ...(options.retryConfigurationId ? {} : { lockContendedConfigurationIds: ['generation-a'] }),
      };
    };
    t.after(() => service.stop());
    service.start({ intervalMilliseconds: 60_000, accountIds: ['account-a'] });
    const deadline = Date.now() + 5_000;
    while (!attempts.some(value => value.retryConfigurationId === 'generation-a') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await service.stop();
    assert.ok(
      attempts.some(value => value.account_id === 'account-a' && value.retryConfigurationId === 'generation-a')
    );
  });

  test('planning contention retries its generation without delaying another account', async t => {
    const { service } = serviceFixture();
    const planned = [];
    const worked = [];
    service.producer.planObligations = async (_now, options) => {
      planned.push(options);
      if (options.account_id === 'account-a' && !options.configurationId) {
        throw Object.assign(new Error('account publication lock timed out'), {
          name: 'ReportingProducerLockContentionError',
          configurationId: 'generation-a',
        });
      }
      return [];
    };
    service.producer.runWorker = async options => {
      worked.push(options);
      return { claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0, reconcilesDeferred: 0 };
    };
    t.after(() => service.stop());
    service.start({ intervalMilliseconds: 60_000, accountIds: ['account-a', 'account-b'] });
    const deadline = Date.now() + 5_000;
    while (!worked.some(value => value.retryConfigurationId === 'generation-a') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await service.stop();
    assert.ok(worked.some(value => value.account_id === 'account-b'));
    assert.ok(planned.some(value => value.account_id === 'account-a' && value.configurationId === 'generation-a'));
    assert.ok(worked.some(value => value.account_id === 'account-a' && value.retryConfigurationId === 'generation-a'));
  });
});

describe('ReliableReportingService maintenance hook', () => {
  // The SDK does not know what maintenance a store needs; `@adcp/reporting-storage` supplies the
  // PostgreSQL one. These tests pin the contract the service enforces around any factory.
  const run = async () => [{ task: 'fake task', status: 'completed', result: { swept: 0 } }];

  test('takes a factory, built once at construction with the commitments the service advertises', () => {
    const contexts = [];
    const { service, store } = serviceFixture({
      maintenance: context => {
        contexts.push(context);
        return { intervalMilliseconds: 60_000, run };
      },
    });
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0].store, store);
    assert.equal(contexts[0].statusRetentionDays, redactedReportingSourceOfferingV1.retentionDays);
    assert.equal(contexts[0].automatedRecoveryWindowSeconds, 86_400);
    assert.equal(service.setup.component, 'reliable-reporting-core');
  });

  test('fails construction, not the first pass, on a factory that throws or a malformed one', () => {
    assert.throws(
      () =>
        serviceFixture({
          maintenance: () => {
            throw new RangeError('this store cannot be maintained');
          },
        }),
      /this store cannot be maintained/
    );
    assert.throws(() => serviceFixture({ maintenance: { retention: { enabled: true } } }), /must be a factory/);
    assert.throws(() => serviceFixture({ maintenance: () => undefined }), /maintenance factory must return/);
    assert.throws(
      () => serviceFixture({ maintenance: () => ({ intervalMilliseconds: 0, run }) }),
      /maintenance factory must return/
    );
    assert.throws(
      () => serviceFixture({ maintenance: () => ({ intervalMilliseconds: 1_000 }) }),
      /maintenance factory must return/
    );
  });

  test('runMaintenance requires the option and hands the signal to the pass', async () => {
    await assert.rejects(() => serviceFixture().service.runMaintenance(), /requires the maintenance option/);
    const inputs = [];
    const { service } = serviceFixture({
      maintenance: () => ({
        intervalMilliseconds: 60_000,
        run: async input => {
          inputs.push(input);
          return run();
        },
      }),
    });
    const controller = new AbortController();
    const results = await service.runMaintenance({ signal: controller.signal });
    assert.deepEqual(
      results.map(result => result.task),
      ['fake task']
    );
    assert.equal(inputs[0].signal, controller.signal);
    controller.abort();
    await assert.rejects(() => service.runMaintenance({ signal: controller.signal }), { name: 'AbortError' });
  });

  test('the scheduler runs it on the first pass and reports a failed pass to onError without stopping', async () => {
    const calls = [];
    const errors = [];
    const { service } = serviceFixture({
      maintenance: () => ({
        intervalMilliseconds: 3_600_000,
        run: async input => {
          calls.push(input);
          if (calls.length === 1) throw new Error('maintenance pass failed');
          return run();
        },
      }),
    });
    // Every scheduler pass resolves its roster, so the roster calls count the passes without any sleep.
    let rosterCalls = 0;
    service.start({
      accountIds: () => {
        rosterCalls += 1;
        return [];
      },
      intervalMilliseconds: 1,
      onError: error => void errors.push(error),
    });
    const deadline = Date.now() + 5_000;
    while ((errors.length === 0 || rosterCalls < 4) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.ok(rosterCalls >= 4, 'the producer loop kept running after the failed maintenance pass');
    assert.equal(service.running, true);
    await service.stop();
    // The interval is an hour, so the later passes did not run maintenance again.
    assert.equal(calls.length, 1);
    assert.match(String(errors[0]), /maintenance pass failed/);
  });

  test('surfaces the store migrations as setup.migrations', () => {
    const store = new MemoryLedgerStore();
    store.migrations = Object.freeze(['-- create the ledger']);
    assert.deepEqual(serviceFixture({ store }).service.setup.migrations, ['-- create the ledger']);
    assert.deepEqual(serviceFixture().service.setup.migrations, []);
  });
});

describe('Reliable Reporting history ownership (#3453)', () => {
  const account = { id: 'account-a', ctx_metadata: {} };
  const day = 86_400_000;
  const now = Date.parse('2026-11-05T12:00:00Z');
  const iso = daysAgo => new Date(now - daysAgo * day - day / 2).toISOString();
  const historyInput = () =>
    configuration({
      schedule: {
        anchor: iso(1),
        periodMilliseconds: day,
        deliverySlaMilliseconds: 0,
        recoveryWindowMilliseconds: day,
      },
    });
  const clock = t => t.mock.timers.enable({ apis: ['Date'], now });

  test('owns and publishes pre-install periods, including periods before the anchor', async t => {
    clock(t);
    const { service, store } = serviceFixture();
    const input = historyInput();
    const installed = await service.installConfiguration(input, { account, historyStart: iso(4) });
    assert.equal(installed.installedAt, new Date(now).toISOString());
    assert.equal(installed.historyStart, iso(4));
    assert.equal(installed.historyStartOrdinal, -3);
    assert.deepEqual(await service.installConfiguration(input, { account }), installed);
    assert.deepEqual(await service.installConfiguration(input, { account, historyStart: iso(4) }), installed);

    const {
      evaluateReportingLedgerCoverageV1,
      relevantReportingLedgerConfigurations,
    } = require('@adcp/sdk/reporting/ledger');
    const query = { account_id: account.id, view: 'summary', period: { start: iso(4), end: iso(0) } };
    assert.equal(relevantReportingLedgerConfigurations([installed], iso(4), iso(0)).length, 1);
    assert.equal(
      evaluateReportingLedgerCoverageV1(query, [installed], [], new Date(now).toISOString()).complete,
      false
    );
    const result = await service.runCycle({ accountId: account.id });
    assert.equal(result.planned, 4);
    assert.equal(result.revisionsCommitted, 4);
    const obligations = await store.listObligations(account.id);
    assert.ok(obligations.every(value => value.history));
    assert.equal(
      evaluateReportingLedgerCoverageV1(query, [installed], obligations, new Date(now).toISOString()).complete,
      true
    );
    const status = await service.platform.getReportingStatus(
      { account: { account_id: account.id }, view: 'periods', period: query.period },
      { account }
    );
    assert.equal(status.periods.length, 4);
    assert.ok(status.periods.every(value => value.health === 'complete'));
    assert.equal((await service.runCycle({ accountId: account.id })).planned, 0);
    const foreign = await service.platform.getReportingStatus(
      { account: { account_id: 'account-b' }, view: 'periods', period: query.period },
      { account: { id: 'account-b' } }
    );
    assert.equal(foreign.periods.length, 0);
  });

  test('extends ownership without changing the generation, calendar identity, or publications', async t => {
    clock(t);
    const { service, store } = serviceFixture();
    const input = historyInput();
    const installed = await service.installConfiguration(input, { account, historyStart: iso(2) });
    await service.runCycle({ accountId: account.id });
    const before = structuredClone([...store.revisions.values()]);
    const extended = await service.extendConfigurationHistory({
      configurationId: installed.configurationId,
      historyStart: iso(5),
    });
    assert.equal(extended.configurationId, installed.configurationId);
    assert.equal(extended.installedAt, installed.installedAt);
    assert.equal(extended.semanticFingerprint, installed.semanticFingerprint);
    assert.deepEqual(extended.calendarRules, installed.calendarRules);
    assert.deepEqual([...store.revisions.values()], before);
    assert.deepEqual(
      await service.extendConfigurationHistory({ configurationId: installed.configurationId, historyStart: iso(5) }),
      extended
    );
    assert.equal((await service.runCycle({ accountId: account.id })).planned, 3);
    assert.equal(store.revisions.size, 5);
    assert.equal((await service.installConfiguration(input, { account })).historyStart, iso(5));
    assert.deepEqual(await service.installConfiguration(input, { account, historyStart: iso(2) }), extended);
    assert.deepEqual(await service.installConfiguration(input, { account, historyStart: iso(1) }), extended);
    await assert.rejects(
      service.extendConfigurationHistory({ configurationId: installed.configurationId, historyStart: iso(3) }),
      /only move earlier/
    );
    await assert.rejects(
      service.installConfiguration(input, { account, historyStart: iso(6) }),
      /extendConfigurationHistory/
    );
  });

  test('keeps the default ownership boundary and accepts trusted extension after install', async t => {
    clock(t);
    const { service } = serviceFixture();
    const installed = await service.installConfiguration(historyInput(), { account });
    assert.equal(installed.historyStart, undefined);
    assert.equal((await service.runCycle({ accountId: account.id })).planned, 0);
    await service.extendConfigurationHistory({ configurationId: installed.configurationId, historyStart: iso(2) });
    assert.equal((await service.runCycle({ accountId: account.id })).revisionsCommitted, 2);
    await assert.rejects(
      service.installConfiguration({ ...historyInput(), historyStart: iso(2) }, { account }),
      /trusted lineage/
    );
  });

  test('refuses invalid, future and out-of-retention instants before persisting ownership', async t => {
    clock(t);
    const { service, store } = serviceFixture();
    for (const historyStart of [
      '2026-02-30T00:00:00Z',
      '2026-11-01',
      '2026-11-01T00:00:00.0001Z',
      new Date(now + day).toISOString(),
      iso(31),
    ]) {
      await assert.rejects(
        service.installConfiguration(historyInput(), { account, historyStart }),
        /historyStart|retentionDays/
      );
      assert.equal(store.configurations.size, 0);
    }
    // Retention is an exact rolling instant, so snapping must not silently admit an expired request.
    await assert.rejects(
      service.installConfiguration(historyInput(), {
        account,
        historyStart: new Date(now - 30 * day - 1).toISOString(),
      }),
      /retentionDays/
    );
    const installed = await service.installConfiguration(historyInput(), {
      account,
      historyStart: new Date(now - 30 * day).toISOString(),
    });
    assert.equal(installed.historyStart, iso(29));
    await assert.rejects(
      service.extendConfigurationHistory({ configurationId: installed.configurationId, historyStart: iso(31) }),
      /retentionDays/
    );
    await assert.rejects(
      service.extendConfigurationHistory({ configurationId: 'missing', historyStart: iso(1) }),
      /Unknown/
    );
  });

  test('plans and executes live work before an existing history backlog and honors zero budgets', async t => {
    clock(t);
    const { service, store } = serviceFixture();
    await service.installConfiguration(historyInput(), { account, historyStart: iso(8) });
    await service.producer.planObligations(new Date(now).toISOString(), { maxHistoryObligationsPerSource: 8 });
    assert.equal(store.obligations.size, 8);
    t.mock.timers.setTime(now + 2 * day);
    const live = await service.runCycle({
      accountId: account.id,
      maxObligations: 1,
      maxWorkerIterations: 1,
      maxHistorySlicesPerSource: 0,
    });
    assert.equal(live.planned, 1);
    assert.equal(live.revisionsCommitted, 1);
    const published = [...store.revisions.values()][0];
    assert.equal((await store.getObligation(published.reporting_obligation_id)).history, undefined);
    const history = await service.runCycle({
      accountId: account.id,
      maxHistoryObligationsPerSource: 0,
      maxHistorySlicesPerSource: 2,
      maxWorkerIterations: 20,
    });
    assert.equal(history.claimed, 2);
    assert.equal(history.revisionsCommitted, 2);
    assert.equal(
      (
        await service.runCycle({
          accountId: account.id,
          maxHistoryObligationsPerSource: 0,
          maxHistorySlicesPerSource: 0,
        })
      ).claimed,
      0
    );
  });

  test('reports unpublished historical periods against their original public deadlines while execution is paused', async t => {
    clock(t);
    const { service } = serviceFixture();
    await service.installConfiguration(historyInput(), { account, historyStart: iso(3) });
    const result = await service.runCycle({ accountId: account.id, maxHistorySlicesPerSource: 0 });
    assert.equal(result.planned, 3);
    assert.equal(result.claimed, 0);
    const status = await service.platform.getReportingStatus(
      { account: { account_id: account.id }, view: 'periods', period: { start: iso(3), end: iso(0) } },
      { account }
    );
    assert.equal(status.periods.length, 3);
    assert.equal(status.periods.filter(period => period.health === 'action_required').length, 2);
    assert.equal(status.periods.filter(period => period.health === 'delayed').length, 1);
  });

  test('shares a source budget across configurations and resumes bounded planning', async t => {
    clock(t);
    const { service, store } = serviceFixture();
    await service.installConfiguration(historyInput(), { account, historyStart: iso(5) });
    await service.installConfiguration(
      { ...historyInput(), delivery_config_id: 'second' },
      { account, historyStart: iso(5) }
    );
    for (let pass = 0; pass < 5; pass += 1) {
      const result = await service.runCycle({
        accountId: account.id,
        maxHistoryObligationsPerSource: 2,
        maxHistorySlicesPerSource: 1,
      });
      assert.equal(result.planned, 2);
      assert.equal(result.claimed, 1);
    }
    assert.equal(store.obligations.size, 10);
  });

  test('applies history budgets to newly owned periods before a future anchor', async t => {
    clock(t);
    const { service, store } = serviceFixture();
    const input = historyInput();
    input.schedule.anchor = iso(-3);
    const installed = await service.installConfiguration(input, {
      account,
      historyStart: new Date(now).toISOString(),
    });
    assert.equal(installed.historyStart, iso(-1));
    t.mock.timers.setTime(now + 3 * day);
    const paused = await service.producer.planObligations(new Date().toISOString(), {
      account_id: account.id,
      maxHistoryObligationsPerSource: 0,
    });
    assert.deepEqual(paused, []);
    const planned = await service.producer.planObligations(new Date().toISOString(), {
      account_id: account.id,
      maxHistoryObligationsPerSource: 2,
    });
    assert.equal(planned.length, 2);
    assert.ok(planned.every(value => Date.parse(value.period.start) > Date.parse(installed.installedAt)));
    assert.ok(planned.every(value => value.periodOrdinal < 0 && value.history));
    const stopped = await service.producer.runWorker({ account_id: account.id, maxHistorySlicesPerSource: 0 });
    assert.equal(stopped.claimed, 0);
    const bounded = await service.producer.runWorker({ account_id: account.id, maxHistorySlicesPerSource: 1 });
    assert.equal(bounded.claimed, 1);
    assert.equal(bounded.revisionsCommitted, 1);
    assert.equal((await store.listObligations(account.id)).filter(value => value.state === 'pending').length, 1);
  });

  test('preserves the private history retry window when its first durable write fails once', async t => {
    clock(t);
    const calls = [];
    const { service, store } = serviceFixture({ adapters: { fixture: adapter(calls) } });
    await service.installConfiguration(historyInput(), { account, historyStart: iso(5) });
    const [planned] = await service.producer.planObligations(new Date(now).toISOString(), {
      account_id: account.id,
      maxObligations: 1,
    });
    t.mock.timers.setTime(now + 2 * day);
    const update = store.updateObligation.bind(store);
    let updateCalls = 0;
    store.updateObligation = async (...args) => {
      updateCalls += 1;
      if (updateCalls === 1) throw new Error('transient ledger write failure');
      return update(...args);
    };
    const first = await service.producer.runWorker({ account_id: account.id, maxIterations: 1 });
    assert.equal(first.failed, 1);
    assert.equal(updateCalls, 2, 'the recovery write must persist the obligation after the first write fails');
    assert.equal(calls.length, 0, 'the retry deadline must be durable before source execution');
    const recovered = await store.getObligation(planned.reporting_obligation_id);
    assert.equal(recovered.state, 'pending');
    assert.equal(recovered.historyRecoveryDeadlineAt, new Date(now + 3 * day).toISOString());
    assert.equal(recovered.recoveryDeadlineAt, planned.recoveryDeadlineAt, 'the public deadline stays unchanged');
    assert.equal(recovered.nextAttemptAt, new Date(now + 2 * day + 30_000).toISOString());

    t.mock.timers.setTime(now + 2 * day + 60_000);
    const retry = await service.producer.runWorker({ account_id: account.id, maxIterations: 1 });
    assert.equal(retry.revisionsCommitted, 1);
    assert.equal(calls.length, 1);
    const published = await store.getObligation(planned.reporting_obligation_id);
    assert.equal(published.historyRecoveryDeadlineAt, recovered.historyRecoveryDeadlineAt);
    assert.equal(published.state, 'terminal');
  });

  test('marks backfill requests and retries source failures inside a fresh history retry window', async t => {
    clock(t);
    const calls = [];
    const reportingAdapter = adapter();
    const source = createInlineReportingSourceExecutor(reportingAdapter.fetchSlice, reportingAdapter.sourceOffering);
    const executor = {
      capabilities: source.capabilities,
      read: source.read.bind(source),
      execute: async (request, context) => {
        calls.push(structuredClone(request));
        return calls.length === 1
          ? { ok: false, error: { code: 'NOT_READY', retry: 'retryable', message: 'not ready' } }
          : source.execute(request, context);
      },
    };
    delete reportingAdapter.fetchSlice;
    reportingAdapter.executor = executor;
    const { service, store } = serviceFixture({ adapters: { fixture: reportingAdapter } });
    await service.installConfiguration(historyInput(), { account, historyStart: iso(5) });
    await service.producer.planObligations(new Date(now).toISOString(), { account_id: account.id, maxObligations: 1 });
    // A paced backlog may wait longer than the ordinary recovery window before its first attempt.
    t.mock.timers.setTime(now + 2 * day);
    const first = await service.producer.runWorker({ account_id: account.id, maxIterations: 1 });
    assert.equal(first.notReady, 1);
    assert.equal(calls[0].trigger.kind, 'backfill');
    assert.equal([...store.obligations.values()][0].state, 'pending');
    const deadline = [...store.obligations.values()][0].historyRecoveryDeadlineAt;
    t.mock.timers.setTime(now + 2 * day + 60_000);
    const retry = await service.producer.runWorker({ account_id: account.id });
    assert.equal(retry.revisionsCommitted, 1);
    assert.equal(calls[1].trigger.kind, 'retry');
    assert.equal([...store.obligations.values()][0].historyRecoveryDeadlineAt, deadline);
  });

  test('keeps source-local daily boundaries through past DST changes and history extension', async t => {
    clock(t);
    const { service, store } = zonedFixture('America/New_York');
    const input = historyInput();
    input.expectedSourceTimezone = 'America/New_York';
    input.schedule.anchor = '2026-11-04T05:00:00Z';
    const installed = await service.installConfiguration(input, { account, historyStart: '2026-10-30T12:00:00Z' });
    assert.equal(installed.historyStart, '2026-10-31T04:00:00.000Z');
    await service.runCycle({ accountId: account.id });
    const transition = [...store.obligations.values()].find(value => value.period.start === '2026-11-01T04:00:00.000Z');
    assert.equal(transition.period.end, '2026-11-02T05:00:00.000Z');
    await service.extendConfigurationHistory({
      configurationId: installed.configurationId,
      historyStart: '2026-10-28T04:00:00Z',
    });
    const result = await service.runCycle({ accountId: account.id });
    assert.equal(result.planned, 3);
    assert.equal(result.failed, 0);
  });

  test('plans a full year of history using both past DST transitions', async t => {
    clock(t);
    const { service, store } = zonedFixture('America/New_York', { retentionDays: 400 });
    const input = historyInput();
    input.expectedSourceTimezone = 'America/New_York';
    input.schedule.anchor = '2026-11-04T05:00:00Z';
    await service.installConfiguration(input, { account, historyStart: '2025-11-05T05:00:00Z' });
    const planned = await service.producer.planObligations(new Date(now).toISOString(), {
      maxHistoryObligationsPerSource: 400,
    });
    assert.equal(planned.length, 365);
    const durations = new Set(
      [...store.obligations.values()].map(value => Date.parse(value.period.end) - Date.parse(value.period.start))
    );
    assert.deepEqual(
      [...durations].sort(),
      [23, 24, 25].map(hours => hours * 3_600_000)
    );
  });

  test('validates source calendar days backward across the entire history entitlement', async t => {
    clock(t);
    const { service, store } = zonedFixture('Pacific/Apia', { retentionDays: 6_000 });
    const input = historyInput();
    input.expectedSourceTimezone = 'Pacific/Apia';
    input.schedule.anchor = '2026-11-04T11:00:00Z';
    // Apia skipped 2011-12-30. It is outside the ordinary install-time horizon,
    // but falls inside this account's newly requested history.
    await assert.rejects(
      service.installConfiguration(input, { account, historyStart: '2011-12-29T10:00:00Z' }),
      /unrepresentable/
    );
    assert.equal(store.configurations.size, 0);
  });

  test('accepts consumer status for owned history on calendar and fixed schedules only', async t => {
    clock(t);
    const { service } = serviceFixture({ resolveConsumerId: () => 'history-buyer' });
    const installed = await service.installConfiguration(historyInput(), { account, historyStart: iso(4) });
    const {
      configurationId,
      installedAt,
      semanticFingerprint,
      calendarRules,
      historyStart,
      historyStartOrdinal,
      ...ledgerInput
    } = installed;
    const numeric = await service.producer.installConfiguration(
      {
        ...ledgerInput,
        delivery_config_id: 'fixed-history',
        schedule: historyInput().schedule,
      },
      { historyStart: iso(4) }
    );
    for (const configuration of [installed, numeric]) {
      const result = await service.platform.syncReportingStatus(
        {
          account: { account_id: account.id },
          idempotency_key: `history-status-${configuration.delivery_config_id}`,
          statuses: [4, 5].map(daysAgo => ({
            reporting_status_id: `history-status-${configuration.delivery_config_id}-${daysAgo}`,
            delivery_config_id: configuration.delivery_config_id,
            delivery_config_version: configuration.delivery_config_version,
            report_definition_id: configuration.report_definition_id,
            period: { start: iso(daysAgo), end: iso(daysAgo - 1), source_timezone: 'UTC' },
            consumer_status: 'obligation_missing',
            status_as_of: new Date(now).toISOString(),
          })),
        },
        { account }
      );
      assert.equal(result.results[0].result, 'recorded', JSON.stringify(result));
      assert.equal(result.results[1].result, 'failed', 'history must not grant an earlier unowned period');
    }
  });

  test('replays installed history after the source retention window has advanced', async t => {
    clock(t);
    const { service } = serviceFixture();
    const input = historyInput();
    const installed = await service.installConfiguration(input, { account, historyStart: iso(29) });
    t.mock.timers.setTime(now + 10 * day);
    assert.deepEqual(await service.installConfiguration(input, { account, historyStart: iso(29) }), installed);
    assert.deepEqual(
      await service.extendConfigurationHistory({ configurationId: installed.configurationId, historyStart: iso(29) }),
      installed
    );
    await assert.rejects(
      service.extendConfigurationHistory({ configurationId: installed.configurationId, historyStart: iso(30) }),
      /retentionDays/
    );
  });

  test('refuses overlapping history on a successor but allows extending its predecessor', async t => {
    clock(t);
    const { service } = serviceFixture();
    const first = await service.installConfiguration(historyInput(), { account, historyStart: iso(3) });
    const secondInput = { ...historyInput(), delivery_config_version: 2 };
    await assert.rejects(service.installConfiguration(secondInput, { account, historyStart: iso(4) }), /overlaps/);
    const second = await service.installConfiguration(secondInput, { account });
    await assert.rejects(
      service.extendConfigurationHistory({ configurationId: second.configurationId, historyStart: iso(4) }),
      /overlaps/
    );
    assert.equal(
      (await service.extendConfigurationHistory({ configurationId: first.configurationId, historyStart: iso(5) }))
        .historyStart,
      iso(5)
    );
  });
});
