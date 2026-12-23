/**
 * The reporting-subscription test kit (experimental `media_buy.reporting_subscriptions`, AdCP 3.3):
 * an in-process managed seller on a virtual clock, buyers bound to it, and the levers coverage
 * depends on (grants, account timezone, buys, time), with `assertAgreement` checking that what the
 * seller owes equals what the buyer computes.
 *
 * ```ts
 * import { createReportingTestKit, offerings } from '@adcp/sdk/testing/reporting';
 *
 * const kit = createReportingTestKit({
 *   start: reportingTestStart(30), // the virtual clock never passes the real one
 *   offerings: [offerings.dailyAnalytics()],
 *   accounts: [{ account_id: 'acc_a', timezone: 'America/New_York', grants: ['agency-x'] }],
 *   buys: [{ media_buy_id: 'mb_1', account_id: 'acc_a', confirmed_at: '2026-11-01T15:00:00Z',
 *            start_time: '2026-11-02T00:00:00Z', end_time: '2026-11-30T00:00:00Z' }],
 * });
 * const buyer = kit.buyer('agency-x');
 * await buyer.reporting.subscribe(analyticsDaily);
 * await kit.clock.advance('P3D');      // runs the seller's cycle at every boundary crossed
 * await kit.grants.revoke('agency-x', 'acc_a');
 * await kit.assertAgreement('agency-x');
 * ```
 *
 * Every export is experimental: breaking changes may ship in minor releases.
 *
 * @experimental
 * @packageDocumentation
 */
import { createHash } from 'node:crypto';

import type { TaskResult } from '../../core/ConversationTypes';
import { ReportingClient } from '../../principal/reporting-facade';
import type { ReconcileReport } from '../../principal/reporting-reconcile';
import {
  createReliableReportingService,
  defaultSubscriptionConfiguration,
  type ReliableReportingServiceV1,
} from '../../reporting/service';
import { redactedReportingSourceOfferingV1, redactedReportingSourceRequestV1 } from '../../reporting/source/fixtures';
import { createReportingPeriodCalendarV1 } from '../../reporting/subscriptions/calendar';
import { diffCoverageTraces } from '../../reporting/subscriptions/explain';
import { REPORTING_WIND_DOWN_TASKS } from '../../server/decisioning/account';
import { createAdcpServerFromPlatform } from '../../server/decisioning/runtime/from-platform';
import type { SalesPlatform } from '../../server/decisioning/specialisms/sales';
import type { PersistentNotificationRuntime } from '../../server/notification-subscriptions';
import type { PgQueryable } from '../../server/postgres-task-store';
import type { AdcpStateStore } from '../../server/state-store';
import {
  TestControllerError,
  type ReportingSubscriptionProbeParams,
  type ReportingSubscriptionProbeSimulated,
} from '../../server/test-controller';
import type { ComplyControllerConfig } from '../comply-controller';
import { memoryStorage, type ReportingStorage } from '../../storage';
import type { ReportingDeliveryOffering } from '../../types/tools.generated';

type Json = Record<string, unknown>;

/** A delivery offering the reference seller serves, built by {@link offerings}. */
export type ReportingTestOffering = ReportingDeliveryOffering;

/** One advertiser account in the kit. */
export interface ReportingTestAccount {
  account_id: string;
  /** IANA zone, served on `list_accounts`. */
  timezone: string;
  operator?: string;
  /** Buyers granted reporting on it at the start (`authorized_at` = the kit's start). */
  grants?: readonly string[];
}

/** One media buy in the kit, as `get_media_buys` returns it. */
export interface ReportingTestBuy {
  media_buy_id: string;
  account_id: string;
  /** Null while not confirmed. */
  confirmed_at: string | null;
  start_time: string;
  end_time: string;
  total_budget?: number;
  /**
   * Defaults to one package listing every offering. `added_at` marks a package added after
   * `confirmed_at`; `get_media_buys` serves it, as sellers advertising subscriptions must (adcp#8718).
   */
  packages?: Array<{
    package_id: string;
    budget?: number;
    buyer_ref?: string;
    reporting_delivery_offering_ids?: string[];
    added_at?: string;
  }>;
}

/** Options for {@link createReportingTestKit} and {@link createReferenceReportingSeller}. */
export interface ReportingTestKitOptions {
  /** The virtual clock's start. */
  start: string;
  offerings?: ReportingTestOffering[];
  accounts?: ReportingTestAccount[];
  buys?: ReportingTestBuy[];
  /** The seller's tenant. Defaults to `reference`. */
  tenantId?: string;
  /** `subscriptions.max_accounts`. Defaults to 100. */
  maxAccounts?: number;
  storage?: ReportingStorage;
  notifications?: PersistentNotificationRuntime;
  serverPool?: PgQueryable;
  stateStore?: AdcpStateStore;
  packageReporting?: boolean;
  reportRows?: (input: {
    start: string;
    end: string;
    mediaBuyIds: string[];
    packageBindings: Array<{ mediaBuyId: string; packageId: string }>;
    official: boolean;
  }) => Array<Record<string, string | number>>;
  sourceContract?: typeof redactedReportingSourceOfferingV1.contract;
  agentUrl?: string;
  sales?: Required<Pick<SalesPlatform, 'getProducts' | 'createMediaBuy'>>;
}

/** A buyer bound to the kit's seller: the task methods `client.reporting` needs, plus `reporting`. */
export interface ReportingTestBuyer {
  readonly id: string;
  readonly reporting: ReportingClient;
  call(task: string, args?: Json): Promise<TaskResult<unknown>>;
  getPrincipal(params?: Json): Promise<TaskResult<unknown>>;
  syncPrincipal(params: Json): Promise<TaskResult<unknown>>;
  listAccounts(params?: Json): Promise<TaskResult<unknown>>;
  getAdcpCapabilities(params?: Json): Promise<TaskResult<unknown>>;
  getMediaBuys(params: Json): Promise<TaskResult<unknown>>;
  getReportingStatus(params: Json): Promise<TaskResult<unknown>>;
  syncReportingReceipts(params: Json): Promise<TaskResult<unknown>>;
  getAgentId(): string;
}

/** The reference seller: a managed Reliable Reporting service over `memoryStorage()`. */
export interface ReferenceReportingSeller {
  readonly service: ReliableReportingServiceV1;
  readonly storage: ReportingStorage;
  readonly tenantId: string;
  /** A fresh MCP server per call, as `serve()` wants. */
  createServer(): ReturnType<typeof createAdcpServerFromPlatform>;
  /** Mutable world state the platform serves. */
  readonly state: {
    accounts: Map<
      string,
      Omit<ReportingTestAccount, 'grants'> & { grants: Map<string, { allowed_tasks: string[] } | null> }
    >;
    buys: Map<string, ReportingTestBuy & { canceled_at?: string; completed_at?: string }>;
  };
  /**
   * The seller's sandbox clock. Setting `now` pins it; `unpin()` (what `reset_state` does, adcp#8717)
   * makes `now` read the wall clock again until the next assignment.
   */
  readonly clock: { now: Date; unpin(): void };
}

const FULL_GRANT = ['get_reporting_status', 'sync_reporting_receipts', 'sync_reporting_status', 'get_media_buys'];

/** Ready-made offerings over the SDK's redacted reference source offering. */
export const offerings = {
  /**
   * A daily analytics feed (`P1D`, snapshot finality, `delivery_sla` `PT0S`) mapped onto the
   * `package` standard dimension. `alignment: 'account_timezone'` makes each account's days follow
   * its own `timezone` (local midnight, or the first instant after a DST gap at midnight); the
   * default is `utc`.
   */
  dailyAnalytics(
    options: { offering_id?: string; dimensions?: string[]; alignment?: 'utc' | 'account_timezone' } = {}
  ): ReportingTestOffering {
    const source = redactedReportingSourceOfferingV1;
    return {
      offering_id: options.offering_id ?? source.offeringId,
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
        primary_keys: ['account_id', 'media_buy_id'],
      },
      schedule: { period_duration: 'P1D', alignment: options.alignment ?? 'utc', delivery_sla: 'PT0S' },
      supported_finality: ['snapshot'],
      reconciliation_mode: 'delivery_only',
      standard_dimensions: options.dimensions ?? ['package'],
    } as ReportingTestOffering;
  },
  dailyOfficial(options: { offering_id?: string } = {}): ReportingTestOffering {
    const snapshot = offerings.dailyAnalytics({ offering_id: options.offering_id ?? 'fixture-daily-official' });
    return {
      ...snapshot,
      schedule: { ...snapshot.schedule, delivery_sla: 'PT1H' },
      supported_finality: ['official'],
    };
  },
};

export function createReferenceReportingSeller(
  options: ReportingTestKitOptions & { complyTest?: ComplyControllerConfig }
): ReferenceReportingSeller {
  let pinned: Date | undefined = new Date(options.start);
  if (!Number.isFinite(pinned.getTime())) throw new TypeError('start must be an RFC 3339 instant');
  const clock = {
    get now(): Date {
      return pinned ?? new Date();
    },
    set now(value: Date) {
      pinned = value;
    },
    unpin(): void {
      pinned = undefined;
    },
  };
  const now = () => clock.now;
  const tenantId = options.tenantId ?? 'reference';
  if (options.packageReporting && !options.reportRows) throw new TypeError('Package reporting needs reportRows');
  const deliveryOfferings = options.offerings ?? [offerings.dailyAnalytics()];
  const fullGrant = options.sales ? [...FULL_GRANT, 'get_products', 'create_media_buy'] : FULL_GRANT;
  const state: ReferenceReportingSeller['state'] = {
    accounts: new Map(
      (options.accounts ?? []).map(account => [
        account.account_id,
        {
          ...account,
          grants: new Map<string, { allowed_tasks: string[] } | null>(
            (account.grants ?? []).map(buyer => [buyer, { allowed_tasks: [...fullGrant] }])
          ),
        },
      ])
    ),
    buys: new Map((options.buys ?? []).map(buy => [buy.media_buy_id, structuredClone(buy)])),
  };
  const storage = options.storage ?? memoryStorage({ now });
  const buyerOf = (ctx: unknown): string | undefined => {
    const context = ctx as { authInfo?: { clientId?: string }; callerMutationScope?: { principal_id?: string } };
    return context?.callerMutationScope?.principal_id ?? context?.authInfo?.clientId;
  };
  const grantOf = (accountId: string, ctx: unknown) => {
    const buyer = buyerOf(ctx);
    return buyer === undefined ? undefined : (state.accounts.get(accountId)?.grants.get(buyer) ?? undefined);
  };
  const toAccount = (account: Omit<ReportingTestAccount, 'grants'>) => ({
    id: account.account_id,
    name: account.account_id,
    status: 'active' as const,
    ...(options.complyTest ? { mode: 'sandbox' as const } : {}),
    timezone: account.timezone,
    ...(account.operator ? { operator: account.operator } : {}),
    ctx_metadata: {},
  });
  const request = redactedReportingSourceRequestV1();
  const [template] = request.coverage.constituents;
  const sourceOffering = structuredClone(redactedReportingSourceOfferingV1) as unknown as Json & { cadence: Json };
  sourceOffering.cadence = {
    ...sourceOffering.cadence,
    expectedAvailabilityLag: 'PT0S',
    worstCaseAvailabilityLag: 'PT0S',
  };

  // An account_timezone source reports in each account's zone, so it pins none.
  const sourceOfferingFor = (offering: ReportingTestOffering): Json => {
    const value = { ...structuredClone(sourceOffering), offeringId: offering.offering_id } as unknown as Json & {
      sourceTimezone: { ianaTimezone?: string };
      applicability: { constituentKinds: string[] };
      dimensions: Array<{ name: string; support: string }>;
      cadence?: Json;
      grain: string;
    };
    if (offering.schedule.alignment === 'account_timezone') delete value.sourceTimezone.ianaTimezone;
    if (options.sourceContract) value.contract = options.sourceContract;
    if (options.packageReporting) {
      value.grain = 'one row per package per media buy per period';
      value.applicability.constituentKinds = ['media_buy', 'package_item'];
      value.dimensions.push({ name: 'package_id', support: 'exact' });
    }
    if (offering.supported_finality.includes('official')) {
      const triggerSupport = value.cadence!.triggerSupport;
      delete value.cadence;
      Object.assign(value, {
        publicationClass: 'AUTHORITATIVE',
        revisionSemantics: 'official_with_declared_correction_policy',
        finalization: {
          schedule: { sourceLocalReadyTime: '00:00', daysAfterPeriodEnd: 0 },
          expectedAvailabilityLag: 'PT0S',
          worstCaseAvailabilityLag: 'PT0S',
          triggerSupport,
          correctionWindow: 'P7D',
          correctionPolicy: 'immutable_correction',
        },
      });
    }
    return value;
  };
  const offeringFor = (offeringId: string | undefined) =>
    deliveryOfferings.find(offering => offering.offering_id === offeringId) ?? deliveryOfferings[0]!;

  const service = createReliableReportingService({
    storage,
    adapters: Object.fromEntries(
      deliveryOfferings.map(offering => [
        offering.offering_id,
        {
          sourceOffering: sourceOfferingFor(offering),
          deliveryOffering: options.packageReporting
            ? {
                ...offering,
                reporting_profile: {
                  ...offering.reporting_profile,
                  grain: 'one row per package per media buy per period',
                  primary_keys: ['media_buy_id', 'package_id'],
                },
              }
            : offering,
          fetchSlice: (slice: {
            start_date: string;
            end_date: string;
            media_buy_ids: string[];
            constituents: Array<{ constituent_id: string; media_buy_id: string; package_id?: string }>;
            requested_metrics: string[];
          }) => ({
            reporting_period: { start: slice.start_date, end: slice.end_date },
            currency: 'USD',
            reporting_rows: options.reportRows
              ? options.reportRows({
                  start: slice.start_date,
                  end: slice.end_date,
                  mediaBuyIds: slice.media_buy_ids,
                  packageBindings: slice.constituents.flatMap(item =>
                    item.package_id ? [{ mediaBuyId: item.media_buy_id, packageId: item.package_id }] : []
                  ),
                  official: offering.supported_finality.includes('official'),
                })
              : slice.media_buy_ids.map(media_buy_id => ({ media_buy_id, impressions: 1, spend: '1.00' })),
            ...(offering.supported_finality.includes('official') ? { is_final: true } : {}),
            ...(options.packageReporting
              ? {
                  availability_evidence: {
                    version: '1.0',
                    cells: slice.constituents.flatMap(constituent =>
                      slice.requested_metrics.map(metric => ({
                        constituent_id: constituent.constituent_id,
                        metric,
                        status: 'present',
                        data_through: slice.end_date,
                      }))
                    ),
                  },
                }
              : {}),
          }),
        },
      ])
    ),
    contact: { name: 'Reporting operations', email: 'reporting@reference-seller.example' },
    automatedRecoveryWindowSeconds: 86_400,
    statusRetentionDays: redactedReportingSourceOfferingV1.retentionDays,
    ...(options.sourceContract
      ? { reportDefinitionVersions: { [options.sourceContract.reportDefinitionSha256]: '1.2' } }
      : {}),
    resolveSource: (account: { id: string }, configuration: { offeringId?: string }) => {
      const offering = offeringFor(configuration?.offeringId);
      const timezone =
        offering.schedule.alignment === 'account_timezone' ? state.accounts.get(account.id)?.timezone : undefined;
      return {
        adapterId: offering.offering_id,
        sourceScope: { network_id: `network-${account.id}` },
        sourceTimezone: timezone ?? 'UTC',
      };
    },
    resolveCurrency: () => 'USD',
    resolveCoverage: (account: { id: string }) => {
      const buys = [...state.buys.values()].filter(buy => buy.account_id === account.id);
      const constituents = buys.map(buy => ({
        ...structuredClone(template!),
        constituentId: `constituent-${buy.media_buy_id}`,
        mediaBuyId: buy.media_buy_id,
        productBinding: {
          ...structuredClone(template!.productBinding),
          mediaBuyId: buy.media_buy_id,
          bindingId: `binding-${buy.media_buy_id}`,
        },
      }));
      const packageItems = options.packageReporting
        ? buys.flatMap(buy =>
            (buy.packages ?? []).map(pkg => {
              const item = { ...structuredClone(template!) } as Record<string, unknown>;
              const binding = { ...structuredClone(template!.productBinding) } as Record<string, unknown>;
              delete item.mediaBuyId;
              delete binding.mediaBuyId;
              return {
                ...item,
                constituentId: `constituent-${buy.media_buy_id}-${pkg.package_id}`,
                constituentKind: 'package_item',
                packageId: pkg.package_id,
                productBinding: {
                  ...binding,
                  bindingKind: 'package_item_product',
                  packageId: pkg.package_id,
                  bindingId: `binding-${buy.media_buy_id}-${pkg.package_id}`,
                },
              };
            })
          )
        : [];
      return {
        constituents: [...constituents, ...packageItems],
        ...(options.packageReporting
          ? {
              packageBindings: buys.flatMap(buy =>
                (buy.packages ?? []).map(pkg => ({
                  constituentId: `constituent-${buy.media_buy_id}-${pkg.package_id}`,
                  mediaBuyId: buy.media_buy_id,
                }))
              ),
            }
          : {}),
      };
    },
    resolveConsumerId: (context: unknown) => buyerOf(context) ?? 'anonymous',
    subscriptions: {
      configure: (generation: Parameters<typeof defaultSubscriptionConfiguration>[0]) => {
        const policy = defaultSubscriptionConfiguration(generation);
        if (generation.subscription.selector.required_finality === 'official') {
          policy.finalityPolicy = {
            policyId: 'reference-source-final',
            basis: 'source_final',
            sourceSignal: 'get_media_buy_delivery.is_final',
          };
        }
        return policy;
      },
      principal: {
        agentUrl: options.agentUrl ?? 'https://reference-seller.example/mcp',
        ...(options.notifications ? { notifications: options.notifications } : {}),
        resolvePrincipal: (ctx: unknown) => {
          const buyer = buyerOf(ctx);
          if (!buyer) throw new Error('authenticated caller required');
          return { tenant_id: tenantId, principal_id: buyer, principal_kind: 'buyer_agent' };
        },
        now,
      },
      maxAccounts: options.maxAccounts ?? 100,
      now,
    },
  } as never) as ReliableReportingServiceV1;

  const platform = service.install({
    capabilities: {
      specialisms: [],
      config: {},
      ...(options.complyTest ? { compliance_testing: {} } : {}),
    },
    accounts: {
      resolution: 'explicit',
      resolve: async (ref: { account_id?: string } | undefined, ctx: unknown) => {
        // With a test controller, the caller's principal is a sandbox principal: the controller is
        // visible to it and acts only on its own grants on the kit's sandbox accounts.
        if (ref === undefined && options.complyTest && buyerOf(ctx) !== undefined) {
          return {
            id: `sandbox-principal:${buyerOf(ctx)}`,
            name: 'Sandbox principal',
            status: 'active' as const,
            mode: 'sandbox' as const,
            ctx_metadata: {},
          };
        }
        const account = ref?.account_id ? state.accounts.get(ref.account_id) : undefined;
        // A revoked account is unknown to every task; a reduced grant carries its allowed_tasks, so a
        // task it leaves out is refused with SCOPE_INSUFFICIENT.
        const grant = account ? grantOf(account.account_id, ctx) : undefined;
        return account && grant
          ? { ...toAccount(account), authorization: { allowed_tasks: [...grant.allowed_tasks] } }
          : null;
      },
      upsert: async () => [],
      list: async (_request: unknown, ctx: unknown) => ({
        items: [...state.accounts.values()].flatMap(account => {
          const grant = grantOf(account.account_id, ctx);
          return grant ? [{ ...toAccount(account), authorization: { allowed_tasks: [...grant.allowed_tasks] } }] : [];
        }),
      }),
    },
    sales: {
      ...options.sales,
      getMediaBuys: async (input: { account?: { account_id?: string } }) => ({
        media_buys: [...state.buys.values()]
          .filter(buy => buy.account_id === input.account?.account_id)
          .map(buy => ({
            media_buy_id: buy.media_buy_id,
            status: buy.canceled_at
              ? 'canceled'
              : buy.completed_at || now() >= new Date(buy.end_time)
                ? 'completed'
                : now() < new Date(buy.start_time)
                  ? 'pending_start'
                  : 'active',
            currency: 'USD',
            total_budget: buy.total_budget ?? 1000,
            revision: 1,
            confirmed_at: buy.confirmed_at,
            start_time: buy.start_time,
            end_time: buy.end_time,
            ...(buy.canceled_at ? { cancellation: { canceled_at: buy.canceled_at, canceled_by: 'buyer' } } : {}),
            ...(buy.completed_at ? { completed_at: buy.completed_at } : {}),
            packages: (buy.packages ?? (options.packageReporting ? [] : [{ package_id: 'pkg-1' }])).map(pkg => ({
              package_id: pkg.package_id,
              ...(pkg.budget !== undefined ? { budget: pkg.budget } : {}),
              ...(pkg.buyer_ref !== undefined ? { buyer_ref: pkg.buyer_ref } : {}),
              reporting_delivery_offering_ids:
                pkg.reporting_delivery_offering_ids ?? deliveryOfferings.map(offering => offering.offering_id),
              ...(pkg.added_at !== undefined ? { added_at: pkg.added_at } : {}),
            })),
          })),
      }),
    },
  } as never);

  return {
    service,
    storage,
    tenantId,
    state,
    clock,
    createServer: () =>
      createAdcpServerFromPlatform(
        platform as never,
        {
          name: 'reporting-reference-seller',
          version: '1.0.0',
          protocol: service.principals!.protocol,
          ...(options.serverPool ? { pool: options.serverPool, taskRegistryNamespace: tenantId } : {}),
          ...(options.stateStore ? { stateStore: options.stateStore } : {}),
          validation: { requests: 'strict', responses: 'strict' },
          ...(options.complyTest ? { complyTest: options.complyTest } : {}),
        } as never
      ),
  };
}

/**
 * A kit start `daysAgo` days before now, at UTC midnight. The virtual clock may also run past the real
 * one: under `NODE_ENV=test` the reporting source stamps acquisitions at the kit's clock.
 *
 * @experimental
 */
export function reportingTestStart(daysAgo = 30): string {
  return new Date((Math.floor(Date.now() / 86_400_000) - daysAgo) * 86_400_000).toISOString();
}

/** The kit. See the module documentation. */
export interface ReportingTestKit {
  readonly seller: ReferenceReportingSeller;
  readonly service: ReliableReportingServiceV1;
  readonly clock: {
    now(): Date;
    /** Move forward by an ISO 8601 duration (`PT6H`, `P3D`), running the seller's cycle at every boundary crossed. */
    advance(duration: string): Promise<void>;
    advanceTo(instant: string | Date): Promise<void>;
  };
  /** A buyer authenticated as `id`. */
  buyer(id: string): ReportingTestBuyer;
  readonly grants: {
    revoke(buyer: string, accountId: string): Promise<void>;
    regrant(buyer: string, accountId: string): Promise<void>;
    /** The reconciliation-only grant: coverage continues, buying stops. */
    windDown(buyer: string, accountId: string): Promise<void>;
    reduce(buyer: string, accountId: string, allowedTasks: readonly string[]): Promise<void>;
  };
  readonly accounts: {
    add(account: ReportingTestAccount): void;
    setTimezone(accountId: string, timezone: string): void;
  };
  readonly buys: {
    add(buy: ReportingTestBuy): void;
    /**
     * Add a package to a buy now. On a confirmed buy the package carries `added_at` (the kit's
     * clock), so it is owed from the period containing it and adding it is not a cutover (adcp#8718).
     */
    addPackage(mediaBuyId: string, pkg: { package_id: string; reporting_delivery_offering_ids?: string[] }): void;
    cancel(mediaBuyId: string): void;
    complete(mediaBuyId: string): void;
  };
  /** Run one seller cycle now. */
  runCycle(): Promise<void>;
  /**
   * The seller's frozen owed set for the buyer equals the periods the buyer's
   * `client.reporting.reconcile()` computes from the wire, over every period the seller has frozen.
   * Throws with the differing periods and the first differing rule of each.
   */
  assertAgreement(buyer: string): Promise<void>;
}

function durationMs(value: string): number {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value);
  if (!match || value === 'P' || value === 'PT')
    throw new TypeError(`${value} is not a fixed-length ISO 8601 duration`);
  const [, days, hours, minutes, seconds] = match.map(part => Number(part ?? 0)) as number[];
  return (((days! * 24 + hours!) * 60 + minutes!) * 60 + seconds!) * 1_000;
}

/**
 * Create the kit: a reference seller over `memoryStorage()` on a virtual clock. Set
 * `NODE_ENV=test` (or `development`): process-local storage is refused elsewhere.
 *
 * @experimental
 */
export function createReportingTestKit(options: ReportingTestKitOptions): ReportingTestKit {
  // comply_test_controller reporting_subscription_probe, bound below once the levers exist.
  const bound: {
    probe?: (params: ReportingSubscriptionProbeParams, buyerId: string) => Promise<ReportingSubscriptionProbeSimulated>;
    reset?: (buyerId: string) => Promise<void>;
  } = {};
  const callerOf = (ctx: { authInfo?: unknown }) => {
    const caller = (ctx.authInfo as { clientId?: string } | undefined)?.clientId;
    if (!caller)
      throw new TestControllerError('INVALID_STATE', 'The probe acts on the caller’s own grant; authenticate.');
    return caller;
  };
  const seller = createReferenceReportingSeller({
    ...options,
    complyTest: {
      sandboxGate: () => true,
      reportingSubscriptionProbe: async (params, ctx) => ({
        success: true,
        simulated: await bound.probe!(params, callerOf(ctx)),
      }),
      // adcp#8717: a seller listing reporting_subscription_probe lists reset_state.
      resetState: async ctx => bound.reset!(callerOf(ctx)),
    },
  });
  const { service, state, clock } = seller;
  const server = seller.createServer();
  const buyers = new Map<string, ReportingTestBuyer>();
  let keys = 0;

  const runCycle = async () => {
    await service.runCycle({ now: clock.now, deploymentWide: true } as never);
  };
  const principalOf = (buyer: string) => ({ tenantId: seller.tenantId, principalId: buyer });
  const account = (accountId: string) => {
    const found = state.accounts.get(accountId);
    if (!found) throw new TypeError(`No account ${JSON.stringify(accountId)} in the kit`);
    return found;
  };
  const changeGrant = async (buyer: string, accountId: string, tasks: readonly string[] | null) => {
    account(accountId).grants.set(buyer, tasks === null ? null : { allowed_tasks: [...tasks] });
    await service.grants!.changed({
      principal: principalOf(buyer),
      accountId,
      at: clock.now.toISOString(),
      authorized: tasks !== null,
      ...(tasks !== null ? { allowedTasks: [...tasks] } : {}),
    });
    await runCycle();
  };
  const boundaries = (from: number, to: number): number[] => {
    const result = new Set<number>();
    for (const offering of service.capabilities.offerings ?? []) {
      const schedule = offering.schedule as { period_duration: string; alignment: string };
      const zones =
        schedule.alignment === 'account_timezone' ? [...state.accounts.values()].map(item => item.timezone) : ['UTC'];
      for (const timezone of zones) {
        try {
          const calendar = createReportingPeriodCalendarV1({
            period_duration: schedule.period_duration,
            alignment: schedule.alignment === 'account_timezone' ? 'account_timezone' : 'utc',
            ...(schedule.alignment === 'account_timezone' ? { timezone } : {}),
          });
          for (let at = calendar.next(from); at <= to && result.size < 2_000; at = calendar.next(at)) result.add(at);
        } catch {
          // A schedule this calendar cannot evaluate is advanced in one step.
        }
      }
    }
    return [...result].sort((left, right) => left - right);
  };
  const advanceTo = async (target: number) => {
    if (!(target > clock.now.getTime())) throw new RangeError('The clock only moves forward');
    for (const at of boundaries(clock.now.getTime(), target)) {
      clock.now = new Date(at);
      await runCycle();
    }
    clock.now = new Date(target);
    await runCycle();
  };

  // What each caller's probe changed, with the value before its first change and the engine's account
  // record then, so reset_state can discard the changes with the coverage history they recorded
  // (adcp#8717). The kit keeps the accounts, with the changes undone.
  type Baseline = {
    grant?: readonly string[] | null;
    timezone?: string;
    engine: { value: Record<string, unknown> } | null;
  };
  const probeChanges = new Map<string, Map<string, Baseline>>();
  const remember = async (caller: string, accountId: string, what: 'grant' | 'timezone') => {
    let accounts = probeChanges.get(caller);
    if (!accounts) probeChanges.set(caller, (accounts = new Map()));
    let baseline = accounts.get(accountId);
    if (!baseline) {
      const record = await seller.storage.subscriptions.get(principalOf(caller), `account:${accountId}`);
      baseline = { engine: record ? { value: structuredClone(record.value) } : null };
      accounts.set(accountId, baseline);
    }
    const found = account(accountId);
    if (what === 'grant' && !('grant' in baseline)) {
      const grant = found.grants.get(caller);
      baseline.grant = grant ? [...grant.allowed_tasks] : null;
    }
    if (what === 'timezone' && baseline.timezone === undefined) baseline.timezone = found.timezone;
  };
  const rememberGrant = (caller: string, accountId: string) => remember(caller, accountId, 'grant');

  bound.reset = async caller => {
    // reset_state unpins the sandbox clock: simulated_now reads the wall clock until the next
    // advance_time. The kit has one clock for its seller, so this unpins it for every caller.
    clock.unpin();
    const accounts = probeChanges.get(caller);
    probeChanges.delete(caller);
    for (const [accountId, baseline] of accounts ?? []) {
      const found = account(accountId);
      if (baseline.timezone !== undefined) found.timezone = baseline.timezone;
      if ('grant' in baseline) {
        found.grants.set(caller, baseline.grant ? { allowed_tasks: [...baseline.grant] } : null);
      }
      // Put the engine's account record (grant journal, gaps, cutovers, frozen periods) back to what it
      // was before the probe's first change, so the history the changes recorded is discarded.
      const store = seller.storage.subscriptions;
      const principal = principalOf(caller);
      const key = `account:${accountId}`;
      if (baseline.engine) {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const current = await store.get(principal, key);
          const result = await store.put(
            principal,
            key,
            structuredClone(baseline.engine.value),
            current?.revision ?? null
          );
          if (result.outcome === 'applied') break;
        }
      }
      // Mark the principal due, with the restored grant, so the next cycle reconciles it.
      const grant = found.grants.get(caller);
      await service.grants!.changed({
        principal,
        accountId,
        at: clock.now.toISOString(),
        authorized: grant !== null && grant !== undefined,
        ...(grant ? { allowedTasks: [...grant.allowed_tasks] } : {}),
      });
    }
    await runCycle();
  };

  bound.probe = async (params, caller) => {
    const at = () => clock.now.toISOString();
    if (params.operation === 'advance_time') {
      const target = Date.parse(params.target_time);
      if (!(target > clock.now.getTime())) {
        throw new TestControllerError('INVALID_PARAMS', `target_time must be after simulated_now ${at()}`);
      }
      await advanceTo(target);
      return { simulated_now: at() };
    }
    const accountId = params.account_id;
    const found = state.accounts.get(accountId);
    if (!found) throw new TestControllerError('NOT_FOUND', `No sandbox account ${JSON.stringify(accountId)}`);
    switch (params.operation) {
      case 'revoke_grant':
        await rememberGrant(caller, accountId);
        await changeGrant(caller, accountId, null);
        return { simulated_now: at(), account_id: accountId, unauthorized_at: at() };
      case 'regrant': {
        await rememberGrant(caller, accountId);
        await changeGrant(caller, accountId, FULL_GRANT);
        const listed = await buyer(caller).call('list_accounts', {});
        const item = ((listed.data as { accounts?: Json[] } | undefined)?.accounts ?? []).find(
          entry => entry.account_id === accountId
        );
        const authorization = (item?.authorization ?? {}) as { authorized_at?: string; regranted_at?: string };
        const continued =
          authorization.regranted_at !== undefined && Date.parse(authorization.regranted_at) === clock.now.getTime();
        return {
          simulated_now: at(),
          account_id: accountId,
          ...(authorization.authorized_at ? { authorized_at: authorization.authorized_at } : {}),
          chain: continued ? 'continued' : 'new',
          ...(continued ? { regranted_at: authorization.regranted_at } : {}),
        };
      }
      case 'reduce_grant':
        // A reduction without get_reporting_status is a loss of reporting authority (adcp#8718).
        await rememberGrant(caller, accountId);
        await changeGrant(caller, accountId, params.allowed_tasks);
        return { simulated_now: at(), account_id: accountId, allowed_tasks: [...params.allowed_tasks] };
      case 'set_account_timezone': {
        // SetAccountTimezoneResult (adcp#8717).
        const previous = found.timezone;
        if (previous === params.timezone) {
          return {
            simulated_now: at(),
            account_id: accountId,
            previous_timezone: previous,
            timezone: previous,
            timezone_cutovers: [],
          };
        }
        await remember(caller, accountId, 'timezone');
        found.timezone = params.timezone;
        // Account-timezone periods cut over at the first old-timezone boundary at or after the change.
        const cutovers = (service.capabilities.offerings ?? []).flatMap(offering => {
          const schedule = offering.schedule as { period_duration: string; alignment: string };
          if (schedule.alignment !== 'account_timezone') return [];
          try {
            const calendar = createReportingPeriodCalendarV1({
              period_duration: schedule.period_duration,
              alignment: 'account_timezone',
              timezone: previous,
            });
            return [
              {
                offering_id: offering.offering_id,
                previous_timezone: previous,
                timezone: params.timezone,
                effective_at: new Date(calendar.next(clock.now.getTime() - 1)).toISOString(),
              },
            ];
          } catch {
            return [];
          }
        });
        await runCycle();
        return {
          simulated_now: at(),
          account_id: accountId,
          previous_timezone: previous,
          timezone: params.timezone,
          changed_at: at(),
          timezone_cutovers: cutovers,
        };
      }
    }
  };

  const buyer = (id: string): ReportingTestBuyer => {
    const existing = buyers.get(id);
    if (existing) return existing;
    const call = async (task: string, args: Json = {}): Promise<TaskResult<unknown>> => {
      const response = (await server.dispatchTestRequest(
        { method: 'tools/call', params: { name: task, arguments: args } },
        { authInfo: { clientId: id } } as never
      )) as { isError?: boolean; structuredContent?: unknown };
      return (
        response.isError
          ? { success: false, status: 'failed', error: JSON.stringify(response.structuredContent), data: undefined }
          : { success: true, status: 'completed', data: response.structuredContent }
      ) as TaskResult<unknown>;
    };
    const client = {
      id,
      call,
      getPrincipal: (params: Json = {}) => call('get_principal', params),
      syncPrincipal: (params: Json) => call('sync_principal', params),
      listAccounts: (params: Json = {}) => call('list_accounts', params),
      getAdcpCapabilities: (params: Json = {}) => call('get_adcp_capabilities', params),
      getMediaBuys: (params: Json) => call('get_media_buys', params),
      getReportingStatus: (params: Json) => call('get_reporting_status', params),
      syncReportingReceipts: (params: Json) => call('sync_reporting_receipts', params),
      getAgentId: () => 'reference-seller',
    } as unknown as ReportingTestBuyer;
    Object.defineProperty(client, 'reporting', {
      value: new ReportingClient(client as never, {
        createIdempotencyKey: () =>
          `kit-${createHash('sha256').update(`${id}:${++keys}:${Math.random()}`).digest('hex').slice(0, 24)}`,
      }),
    });
    buyers.set(id, client);
    return client;
  };

  async function assertAgreement(buyerId: string): Promise<void> {
    const principal = principalOf(buyerId);
    const engine = service.subscriptionWiring!.engine as unknown as {
      frozenOwedSets(principal: unknown): Promise<
        Array<{
          account_id: string;
          subscription_id: string;
          through: string;
          obligations: Array<{
            subscription_version: number;
            offering_id: string;
            period_start: string;
            period_end: string;
            media_buy_ids: string[];
          }>;
        }>
      >;
    };
    const frozen = await engine.frozenOwedSets(principal);
    const through = new Map(frozen.map(set => [`${set.account_id}\n${set.subscription_id}`, Date.parse(set.through)]));
    const key = (
      accountId: string,
      subscriptionId: string,
      version: number,
      offering: string,
      start: string,
      end: string,
      buys: readonly string[]
    ) =>
      JSON.stringify([
        accountId,
        subscriptionId,
        version,
        offering,
        Date.parse(start),
        Date.parse(end),
        [...buys].sort(),
      ]);
    const sellerKeys = new Set(
      frozen.flatMap(set =>
        set.obligations.map(item =>
          key(
            set.account_id,
            set.subscription_id,
            item.subscription_version,
            item.offering_id,
            item.period_start,
            item.period_end,
            item.media_buy_ids
          )
        )
      )
    );
    const report: ReconcileReport = await buyer(buyerId).reporting.reconcile({
      now: clock.now,
      since: '1970-01-01T00:00:00Z',
    });
    if (!report.definitive) {
      throw new Error(
        `The buyer's reconcile was not definitive: ${JSON.stringify(report.accounts.filter(item => item.status === 'failed'))}`
      );
    }
    const buyerLines = report.periods.filter(line => {
      if (line.status === 'not_owed') return false;
      const horizon = through.get(`${line.account_id}\n${line.subscription_id}`);
      return horizon !== undefined && Date.parse(line.period.end) <= horizon;
    });
    const buyerKeys = new Set(
      buyerLines.map(line =>
        key(
          line.account_id,
          line.subscription_id,
          line.subscription_version,
          line.offering_id,
          line.period.start,
          line.period.end,
          line.media_buy_ids
        )
      )
    );
    const missing = [...sellerKeys].filter(item => !buyerKeys.has(item));
    const extra = [...buyerKeys].filter(item => !sellerKeys.has(item));
    if (missing.length === 0 && extra.length === 0) return;
    const details: string[] = [];
    for (const item of [...missing, ...extra].slice(0, 3)) {
      const [accountId, subscriptionId, , offeringId, start] = JSON.parse(item) as [
        string,
        string,
        number,
        string,
        number,
      ];
      const period = new Date(start).toISOString();
      const [sellerTrace] =
        (await service.explainCoverage!({ principal, accountId, subscriptionId, offeringId, period })) ?? [];
      const [buyerTrace] = await buyer(buyerId).reporting.explain({
        accountId,
        subscriptionId,
        offeringId,
        period,
        now: clock.now,
      });
      const difference = sellerTrace && buyerTrace ? diffCoverageTraces(buyerTrace, sellerTrace) : null;
      details.push(
        `${item}: ${difference ? difference.description : 'the traces agree; the owed sets differ in grouping'}`
      );
    }
    throw new Error(
      `The seller and the buyer disagree on what ${buyerId} is owed. Only the seller owes: ${missing.length}; only the buyer computes: ${extra.length}.\n${details.join('\n')}`
    );
  }

  return {
    seller,
    service,
    clock: {
      now: () => new Date(clock.now),
      advance: duration => advanceTo(clock.now.getTime() + durationMs(duration)),
      advanceTo: instant => advanceTo(instant instanceof Date ? instant.getTime() : Date.parse(instant)),
    },
    buyer,
    grants: {
      revoke: (buyerId, accountId) => changeGrant(buyerId, accountId, null),
      regrant: (buyerId, accountId) => changeGrant(buyerId, accountId, FULL_GRANT),
      windDown: (buyerId, accountId) => changeGrant(buyerId, accountId, REPORTING_WIND_DOWN_TASKS),
      reduce: (buyerId, accountId, tasks) => changeGrant(buyerId, accountId, tasks),
    },
    accounts: {
      add(item) {
        state.accounts.set(item.account_id, {
          ...item,
          grants: new Map<string, { allowed_tasks: string[] } | null>(
            (item.grants ?? []).map(id => [id, { allowed_tasks: [...FULL_GRANT] }])
          ),
        });
      },
      setTimezone(accountId, timezone) {
        account(accountId).timezone = timezone;
      },
    },
    buys: {
      add(item) {
        state.buys.set(item.media_buy_id, structuredClone(item));
      },
      addPackage(mediaBuyId, pkg) {
        const found = state.buys.get(mediaBuyId);
        if (!found) throw new TypeError(`No buy ${JSON.stringify(mediaBuyId)} in the kit`);
        const packages = found.packages ?? [{ package_id: 'pkg-1' }];
        if (packages.some(item => item.package_id === pkg.package_id)) {
          throw new TypeError(
            `Buy ${JSON.stringify(mediaBuyId)} already has package ${JSON.stringify(pkg.package_id)}`
          );
        }
        found.packages = [
          ...packages,
          { ...structuredClone(pkg), ...(found.confirmed_at !== null ? { added_at: clock.now.toISOString() } : {}) },
        ];
      },
      cancel(mediaBuyId) {
        const found = state.buys.get(mediaBuyId);
        if (!found) throw new TypeError(`No buy ${JSON.stringify(mediaBuyId)} in the kit`);
        found.canceled_at = clock.now.toISOString();
      },
      complete(mediaBuyId) {
        const found = state.buys.get(mediaBuyId);
        if (!found) throw new TypeError(`No buy ${JSON.stringify(mediaBuyId)} in the kit`);
        found.completed_at = clock.now.toISOString();
      },
    },
    runCycle,
    assertAgreement,
  };
}

/**
 * Run `fn` with a fresh kit, for `node:test` or vitest.
 *
 * @experimental
 */
export async function withReportingTestKit<T>(
  options: ReportingTestKitOptions,
  fn: (kit: ReportingTestKit) => Promise<T> | T
): Promise<T> {
  return fn(createReportingTestKit(options));
}

export {
  runReportingDoctor,
  type ReportingDoctorCheck,
  type ReportingDoctorClient,
  type ReportingDoctorReport,
} from './doctor';
