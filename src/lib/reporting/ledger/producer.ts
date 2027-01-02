import { createHash, randomUUID } from 'node:crypto';

import type { ReportingAdjustment, ReportingControlTotal, ReportingRevision } from '../../types';
import { ReportingAdjustmentSchema, ReportingRevisionSchema } from '../../schemas';
import { validReportingMediaBuyDeltas, type ReportingMediaBuyDelta } from '../adjustment-breakdown';
import { canonicalize } from '../../utils/jcs';
import { AdcpError } from '../../server/decisioning/async-outcome';
import { listedReportingSourceProductIdsV1 } from '../source/applicability';
import { requestableReportingMetricNamesV1 } from '../source/metric-support';
import {
  canonicalJsonV1,
  reportingIsoDurationMillisecondsV1,
  reportingCoverageDenominatorFingerprintV1,
  reportingSourceCapabilitiesV1,
  reportingScheduleOriginV1,
  reportingUtcOffsetChangesV1,
  REPORTING_SOURCE_CONTRACT_VERSION_V1,
  ReportingInstantV1Schema,
  validateReportingSourceExecutionV1,
  type ReportingSourceManifestV1,
  type ReportingSourceOfferingV1,
  type ReportingSourceSliceRequestV1,
} from '../source';
import {
  assertReportingLedgerHistoryDoesNotOverlap,
  isReportingLedgerOwedSetV1,
  relevantReportingLedgerConfigurations,
  reportingLedgerConfigurationPlanningEnd,
  reportingLedgerConfigurationPlanningEndFromSuccessor,
  reportingLedgerOwedSetOrdinalV1,
  reportingLedgerSuccessor,
} from './coverage';
import {
  assertReportingCalendarDayPeriod,
  assertReportingCalendarDaySource,
  assertReportingLocalSubdaySchedule,
  assertReportingUtcAlignedSourceTimezone,
  frozenCalendarObligationsCoverOwnership,
  isFrozenCalendarRulesMismatch,
  isReportingCalendarDay,
  isReportingLocalSubday,
  reportingCalendarDayFingerprint,
  reportingCalendarDayRules,
  reportingCalendarDaySchedule,
  reportingDeliveryExpectedAt,
  reportingPeriodSchedule,
} from './schedule';
import {
  reconcileReportingStatusDeadlinesV1,
  reconcileReportingStatusLifecycleV1,
  retryReportingStatusNotificationsV1,
} from './lifecycle';
import { listAdjustmentMetadataFromStore, listRevisionMetadataFromStore } from './revision-metadata';
import {
  ReportingConfigurationGenerationChangedError,
  ReportingConfigurationImmutableError,
  isReportingLedgerErrorNamed,
} from './types';
import type {
  ReportingSubscriptionConfigurationInputV1,
  ReportingSubscriptionLedgerObligationInputV1,
  CreateReportingProducerOptionsV1,
  ReportingLedgerAdjustmentMetadataV1,
  ReportingLedgerAdjustmentV1,
  ReportingFinalityV1,
  ReportingLedgerConfigurationV1,
  ReportingLedgerObligationV1,
  ReportingLedgerRevisionMetadataV1,
  ReportingLedgerRevisionV1,
  ReportingLedgerStore,
  ReportingProducerV1,
} from './types';

const DEFAULT_LEASE_MS = 300_000;
/** Periods the planner will generate before a configuration is revisited. */
const DAY_MILLISECONDS = 86_400_000;
const EXECUTION_DEADLINE_MS = 240_000;
const DEFAULT_SETTLEMENT_GRACE_MS = 10_000;
const MAX_SETTLEMENT_GRACE_MS = 30_000;
const LIVE_CLAIMS_PER_HISTORY_CLAIM = 4;
const MAX_REVISION_OBJECTS = 10_000;
const MAX_REVISION_BYTES = 64 * 1024 * 1024;
const MAX_REVISION_ROWS = 1_000_000;

class ReportingSourceConfigurationError extends Error {}

type ReportingPeriodRunResult = {
  planned: number;
  claimed: number;
  revisionsCommitted: number;
  notReady: number;
  failed: number;
  reconcilesDeferred: number;
  lockContendedConfigurationIds?: string[];
};

type ReportingConfigurationInstallInputV1 = Parameters<ReportingProducerV1['installConfiguration']>[0];
type ReportingConfigurationInstallOptionsV1 = NonNullable<Parameters<ReportingProducerV1['installConfiguration']>[1]>;
type ReportingConfigurationInstallPortV1 = Pick<ReportingLedgerStore, 'listConfigurations' | 'putConfiguration'>;
const REPORTING_CONFIGURATION_INSTALL_PORT = Symbol('reporting-configuration-install-port');
type ReportingProducerWithInstallPortV1 = Omit<ReportingProducerV1, 'installConfiguration'> & {
  installConfiguration(
    input: ReportingConfigurationInstallInputV1,
    options?: ReportingConfigurationInstallOptionsV1,
    port?: ReportingConfigurationInstallPortV1
  ): Promise<ReportingLedgerConfigurationV1>;
  [REPORTING_CONFIGURATION_INSTALL_PORT](
    input: ReportingConfigurationInstallInputV1,
    options: ReportingConfigurationInstallOptionsV1,
    port: ReportingConfigurationInstallPortV1
  ): Promise<ReportingLedgerConfigurationV1>;
};

export function installReportingConfigurationInCallerTransactionV1(
  producer: ReportingProducerV1,
  input: ReportingConfigurationInstallInputV1,
  options: ReportingConfigurationInstallOptionsV1,
  port: ReportingConfigurationInstallPortV1
): Promise<ReportingLedgerConfigurationV1> {
  const install = (producer as Partial<ReportingProducerWithInstallPortV1>)[REPORTING_CONFIGURATION_INSTALL_PORT];
  if (typeof install !== 'function')
    throw new TypeError('Reporting producer does not support caller-owned installation');
  return install(input, options, port);
}

export function createReportingProducer(options: CreateReportingProducerOptionsV1): ReportingProducerV1 {
  const claimPositionByAccount = new Map<string, number>();
  const offeringById = new Map(options.offerings.map(offering => [offering.offeringId, offering]));
  if (offeringById.size !== options.offerings.length) throw new TypeError('Reporting offering IDs must be unique');
  const installedOfferings = new Map<string, ReportingSourceOfferingV1>();
  for (const offering of options.installedOfferings ?? []) {
    const current = requiredOffering(offeringById, offering.offeringId);
    if (canonicalize({ ...offering, contract: current.contract }) !== canonicalize(current)) {
      throw new TypeError('Installed reporting offerings may differ from the current offering only in the contract');
    }
    const key = `${offering.offeringId}\0${canonicalize(offering.contract)}`;
    if (canonicalize(offering.contract) === canonicalize(current.contract) || installedOfferings.has(key)) {
      throw new TypeError('Installed reporting offering contracts must be distinct');
    }
    installedOfferings.set(key, offering);
  }
  const offeringForConfiguration = (configuration: Pick<ReportingLedgerConfigurationV1, 'offeringId' | 'contract'>) => {
    const current = requiredOffering(offeringById, configuration.offeringId);
    if (canonicalize(current.contract) === canonicalize(configuration.contract)) return current;
    const installed = installedOfferings.get(`${configuration.offeringId}\0${canonicalize(configuration.contract)}`);
    if (!installed) throw new ReportingSourceConfigurationError('Frozen reporting contract has no installed offering');
    return installed;
  };
  if (!options.contact.name.trim()) throw new TypeError('Reporting producer contact name is required');
  const subscribersByAccount = new Map<string, number>();
  for (const subscriber of options.subscribers ?? []) {
    const count = (subscribersByAccount.get(subscriber.account_id) ?? 0) + 1;
    if (count > 64) throw new Error('Reporting status subscriber fanout exceeds 64');
    subscribersByAccount.set(subscriber.account_id, count);
  }

  let producer: ReportingProducerWithInstallPortV1;
  const runScheduledSubdayPeriod = async (input: {
    configurationId: string;
    now: Date;
    periodContaining?: Date;
  }): Promise<ReportingPeriodRunResult> => {
    const nowMs = input.now.getTime();
    if (!Number.isFinite(nowMs)) throw new TypeError('now must be a valid Date');
    const periodContainingMs = input.periodContaining?.getTime();
    if (periodContainingMs !== undefined && !Number.isFinite(periodContainingMs)) {
      throw new TypeError('periodContaining must be a valid Date');
    }
    const configurations = await options.store.listConfigurations();
    const configuration = configurations.find(value => value.configurationId === input.configurationId);
    if (!configuration) throw new Error('Unknown reporting configuration');
    if (isReportingLedgerOwedSetV1(configuration)) {
      throw new TypeError('Subscription generations are not scheduled by the sub-day producer');
    }
    if (
      !Number.isSafeInteger(configuration.schedule.periodMilliseconds) ||
      configuration.schedule.periodMilliseconds <= 0 ||
      configuration.schedule.periodMilliseconds >= DAY_MILLISECONDS
    ) {
      throw new TypeError(
        periodContainingMs === undefined
          ? 'Latest-period production requires a sub-day reporting configuration'
          : 'Exact-period production requires a sub-day reporting configuration'
      );
    }
    const schedule = reportingPeriodSchedule(configuration);
    const targetPeriodOrdinal =
      periodContainingMs === undefined ? schedule.floor(nowMs) - 1 : schedule.floor(periodContainingMs);
    const liveFirst = Math.max(0, schedule.ceil(instant(configuration.installedAt, 'installedAt')));
    const empty = {
      planned: 0,
      claimed: 0,
      revisionsCommitted: 0,
      notReady: 0,
      failed: 0,
      reconcilesDeferred: 0,
    };
    const configurationOwnsPeriod = (ordinal: number) => {
      const period = schedule.period(ordinal);
      const planningEnd = reportingLedgerConfigurationPlanningEnd(configuration, configurations);
      if (Number.isFinite(planningEnd) && period.start >= planningEnd) return false;
      return relevantReportingLedgerConfigurations(
        configurations,
        new Date(period.start).toISOString(),
        new Date(period.end).toISOString()
      ).some(value => value.configurationId === configuration.configurationId);
    };
    const ensureObligation = (ordinal: number) =>
      ensureScheduledObligation(options.store, configuration, ordinal, input.now.toISOString());
    const findObligation = async (ordinal: number) =>
      options.store.findObligationByOrdinal
        ? options.store.findObligationByOrdinal({
            account_id: configuration.account.account_id,
            configurationId: configuration.configurationId,
            periodOrdinal: ordinal,
          })
        : ((await options.store.listObligations(configuration.account.account_id)).find(
            value => value.configurationId === configuration.configurationId && value.periodOrdinal === ordinal
          ) ?? null);
    let planned = 0;
    if (periodContainingMs === undefined) {
      const followingPeriodOrdinal = targetPeriodOrdinal + 1;
      if (followingPeriodOrdinal >= liveFirst && configurationOwnsPeriod(followingPeriodOrdinal)) {
        const following = await ensureObligation(followingPeriodOrdinal);
        if (following?.inserted) planned += 1;
      }
    }
    const storedTarget = await findObligation(targetPeriodOrdinal);
    if (!storedTarget && (targetPeriodOrdinal < liveFirst || !configurationOwnsPeriod(targetPeriodOrdinal))) {
      return { ...empty, planned };
    }
    const elapsed = storedTarget
      ? { inserted: false, value: storedTarget }
      : await ensureObligation(targetPeriodOrdinal);
    if (!elapsed) return { ...empty, planned };
    const obligation = elapsed.value;
    if (elapsed.inserted) {
      planned += 1;
      await reconcileReportingStatusLifecycleV1({
        store: options.store,
        reporting_obligation_id: obligation.reporting_obligation_id,
        now: () => new Date(nowMs),
        subscribers: options.subscribers,
      });
    }
    const result = await producer.runWorker({
      now: () => new Date(nowMs),
      maxIterations: 1,
      maxHistorySlicesPerSource: 0,
      account_id: configuration.account.account_id,
      reporting_obligation_id: obligation.reporting_obligation_id,
      initialPublicationOnly: true,
      omitLifecycleSweeps: true,
    });
    return { planned, ...result };
  };

  producer = {
    async installConfiguration(input, installOptions = {}, port = options.store) {
      for (const field of ['configurationId', 'installedAt', 'semanticFingerprint', 'calendarRules']) {
        if (Object.hasOwn(input, field)) {
          throw new TypeError(`Reporting installation must not supply derived field ${field}`);
        }
      }
      if (
        Object.hasOwn(input, 'historyStart') ||
        Object.hasOwn(input, 'historyStartOrdinal') ||
        Object.hasOwn(input, 'planningEnd')
      ) {
        throw new TypeError('Reporting lifecycle metadata must be supplied through trusted operations');
      }
      if (Object.hasOwn(input, 'subscription') || Object.hasOwn(input, 'owedSet')) {
        throw new TypeError('Subscription generations are installed through planSubscriptionObligations');
      }
      const normalizedInput = {
        ...structuredClone(input),
        schedule: {
          ...structuredClone(input.schedule),
          anchor: new Date(instant(input.schedule.anchor, 'schedule.anchor')).toISOString(),
        },
        ...(input.supersededAt
          ? { supersededAt: new Date(instant(input.supersededAt, 'supersededAt')).toISOString() }
          : {}),
      };
      // Resolve stored generations before the offering. An offering can be
      // withdrawn, and an installed generation is immutable — looking the
      // offering up first made reinstalling one throw "Unknown reporting
      // source offering" without ever reading the ledger.
      const existing = (await port.listConfigurations(normalizedInput.account.account_id)).filter(
        value => value.delivery_config_id === normalizedInput.delivery_config_id && !isReportingLedgerOwedSetV1(value)
      );
      const semantic = { ...normalizedInput };
      const semanticFingerprint = prefixedDigest(semantic);
      const predecessorFingerprint = prefixedDigest({ ...input });
      // Resolve an exact replay before validating. A generation is immutable,
      // so reinstalling one that predates a rule we have since added must
      // return the stored generation rather than throw — validating first made
      // an idempotent reinstall of a legacy billing configuration fail, with
      // no way to express the row that already exists.
      const replay = existing.find(value => value.delivery_config_version === normalizedInput.delivery_config_version);
      if (replay) {
        const replayFingerprints = [semanticFingerprint, predecessorFingerprint];
        if (isReportingCalendarDay(normalizedInput.schedule, normalizedInput.sourceTimezone)) {
          replayFingerprints.push(reportingCalendarDayFingerprint(normalizedInput));
          if (replay.calendarRules) {
            replayFingerprints.push(reportingCalendarDayFingerprint(normalizedInput, replay.calendarRules));
          }
        }
        if (!replayFingerprints.includes(replay.semanticFingerprint)) {
          throw new ReportingConfigurationImmutableError({
            accountId: normalizedInput.account.account_id,
            deliveryConfigId: normalizedInput.delivery_config_id,
            deliveryConfigVersion: normalizedInput.delivery_config_version,
          });
        }
        if (installOptions.historyStart !== undefined) {
          const requested = historyInstant(installOptions.historyStart);
          const ownedStart = replay.historyStart !== undefined ? Date.parse(replay.historyStart) : undefined;
          if (ownedStart !== undefined && requested === ownedStart) return replay;
          if (requested > Date.now()) throw new RangeError('Reporting historyStart must not be in the future');
          // A rolling or stale install entitlement cannot reduce existing ownership.
          if (ownedStart !== undefined && requested >= ownedStart) return replay;
          const schedule = reportingPeriodSchedule(replay);
          const start = schedule.boundary(schedule.ceil(requested));
          const previous = ownedStart ?? schedule.boundary(Math.max(0, schedule.ceil(Date.parse(replay.installedAt))));
          if (start < previous) {
            throw new Error('Use extendConfigurationHistory to change an installed history boundary');
          }
        }
        return replay;
      }
      // Only a genuinely new generation is held to current rules, and only a
      // new generation needs a live offering.
      const installedAt = new Date().toISOString();
      validateConfigurationAgainstOffering(
        normalizedInput,
        requiredOffering(offeringById, normalizedInput.offeringId),
        'grid',
        Date.parse(installedAt)
      );
      if (existing.some(value => value.delivery_config_version > normalizedInput.delivery_config_version)) {
        throw new Error('Reporting configuration version cannot regress');
      }
      let calendarRules: ReportingLedgerConfigurationV1['calendarRules'];
      if (isReportingCalendarDay(normalizedInput.schedule, normalizedInput.sourceTimezone)) {
        const schedule = reportingCalendarDaySchedule(normalizedInput.schedule, normalizedInput.sourceTimezone);
        const firstOwnedOrdinal = Math.max(
          0,
          schedule.ceil(Math.max(Date.parse(normalizedInput.schedule.anchor), Date.parse(installedAt)))
        );
        calendarRules = {
          ...reportingCalendarDayRules(normalizedInput.sourceTimezone),
          firstOwnedOrdinal,
          firstOwnedBoundary: new Date(schedule.boundary(firstOwnedOrdinal)).toISOString(),
        };
      }
      const configuration: ReportingLedgerConfigurationV1 = {
        ...normalizedInput,
        sourceTimezone: normalizedInput.sourceTimezone,
        ...(calendarRules ? { calendarRules } : {}),
        configurationId: `rcfg_${digest([
          normalizedInput.account.account_id,
          normalizedInput.delivery_config_id,
          normalizedInput.delivery_config_version,
        ]).slice(0, 32)}`,
        installedAt,
        semanticFingerprint: calendarRules
          ? reportingCalendarDayFingerprint(normalizedInput, calendarRules)
          : semanticFingerprint,
      };
      if (installOptions.historyStart !== undefined) {
        Object.assign(
          configuration,
          normalizeConfigurationHistory(
            configuration,
            installOptions.historyStart,
            requiredOffering(offeringById, configuration.offeringId),
            Date.parse(installedAt)
          )
        );
      }
      assertReportingLedgerHistoryDoesNotOverlap(configuration, existing);
      const stored = (await port.putConfiguration(configuration)).value;
      if (configuration.historyStart !== undefined) {
        const storedSchedule = stored.historyStart === undefined ? reportingPeriodSchedule(stored) : undefined;
        const storedStart =
          stored.historyStart !== undefined
            ? Date.parse(stored.historyStart)
            : storedSchedule!.boundary(Math.max(0, storedSchedule!.ceil(Date.parse(stored.installedAt))));
        if (storedStart > Date.parse(configuration.historyStart)) {
          // Never silently discard history when a competing install wins with a later boundary.
          throw new Error('Use extendConfigurationHistory to change an installed history boundary');
        }
      }
      return stored;
    },

    [REPORTING_CONFIGURATION_INSTALL_PORT](input, installOptions, port) {
      return producer.installConfiguration(input, installOptions, port);
    },

    async extendConfigurationHistory(input) {
      if (!options.store.extendConfigurationHistory) {
        throw new TypeError('Reporting ledger store does not support history extension');
      }
      const configuration = (await options.store.listConfigurations()).find(
        value => value.configurationId === input.configurationId
      );
      if (!configuration) throw new Error('Unknown reporting configuration');
      if (isReportingLedgerOwedSetV1(configuration)) {
        throw new TypeError('Subscription generations own their owed set and have no history to extend');
      }
      if (configuration.historyStart !== undefined) {
        const requested = historyInstant(input.historyStart);
        if (requested === Date.parse(configuration.historyStart)) return configuration;
        const schedule = reportingPeriodSchedule(configuration);
        if (schedule.boundary(schedule.ceil(requested)) === Date.parse(configuration.historyStart)) {
          // A no-op remains replayable after source retention advances or the offering is withdrawn.
          return configuration;
        }
      }
      const history = normalizeConfigurationHistory(
        configuration,
        input.historyStart,
        offeringForConfiguration(configuration),
        Date.now()
      );
      return options.store.extendConfigurationHistory({ configurationId: input.configurationId, ...history });
    },

    async endConfigurationPlanning(input) {
      if (!options.store.endConfigurationPlanning) {
        throw new TypeError('Reporting ledger store does not support planning end updates');
      }
      const configurations = await options.store.listConfigurations(input.account_id);
      const configuration = configurations.find(
        value => value.configurationId === input.configurationId && !isReportingLedgerOwedSetV1(value)
      );
      if (!configuration) {
        throw new ReportingConfigurationGenerationChangedError({
          accountId: input.account_id,
          configurationId: input.configurationId,
        });
      }
      const planningEnd = new Date(ReportingInstantV1Schema.parse(input.planningEnd)).toISOString();
      const newerGeneration = configurations.some(
        value =>
          !isReportingLedgerOwedSetV1(value) &&
          value.configurationId !== configuration.configurationId &&
          value.delivery_config_id === configuration.delivery_config_id &&
          value.delivery_config_version > configuration.delivery_config_version
      );
      if (
        configuration.planningEnd !== undefined ||
        newerGeneration ||
        reportingLedgerConfigurationPlanningEnd(configuration, configurations) < Number.POSITIVE_INFINITY
      ) {
        return options.store.endConfigurationPlanning({ ...input, planningEnd });
      }
      const schedule = reportingPeriodSchedule(configuration);
      const planningEndOrdinal = schedule.ceil(Date.parse(planningEnd));
      if (schedule.boundary(planningEndOrdinal) !== Date.parse(planningEnd)) {
        throw new RangeError('Reporting planningEnd must match a frozen schedule boundary');
      }
      const firstOwnedOrdinal =
        configuration.historyStartOrdinal ??
        Math.max(
          0,
          schedule.ceil(Math.max(Date.parse(configuration.schedule.anchor), Date.parse(configuration.installedAt)))
        );
      if (planningEndOrdinal < firstOwnedOrdinal) {
        throw new RangeError('Reporting planningEnd precedes owned coverage');
      }
      return options.store.endConfigurationPlanning({ ...input, planningEnd });
    },

    async planObligations(now = new Date().toISOString(), planOptions = {}) {
      const nowMs = instant(now, 'now');
      const maxObligations = planOptions.maxObligations ?? 1_000;
      positiveInteger(maxObligations, 'maxObligations');
      const maxHistory = planOptions.maxHistoryObligationsPerSource ?? maxObligations;
      nonnegativeInteger(maxHistory, 'maxHistoryObligationsPerSource');
      const historyBySource = new Map<string, number>();
      const created: ReportingLedgerObligationV1[] = [];
      const openCreated: ReportingLedgerObligationV1[] = [];
      let attempted = 0;
      // Owed-set (subscription) generations own exactly the obligations written into them by
      // planSubscriptionObligations and are never grid-filled here.
      const configurations = (await options.store.listConfigurations(planOptions.account_id))
        .filter(value => !isReportingLedgerOwedSetV1(value))
        .sort(
          (left, right) =>
            instant(left.installedAt, 'installedAt') - instant(right.installedAt, 'installedAt') ||
            left.delivery_config_version - right.delivery_config_version ||
            left.configurationId.localeCompare(right.configurationId)
        );
      const generations = new Map<string, ReportingLedgerConfigurationV1[]>();
      for (const configuration of configurations) {
        const key = JSON.stringify([configuration.account.account_id, configuration.delivery_config_id]);
        const group = generations.get(key) ?? [];
        group.push(configuration);
        generations.set(key, group);
      }
      const successors = new Map<string, ReportingLedgerConfigurationV1>();
      const predecessors = new Map<string, ReportingLedgerConfigurationV1>();
      for (const group of generations.values()) {
        let next: ReportingLedgerConfigurationV1 | undefined;
        for (let index = group.length - 1; index >= 0; index -= 1) {
          const current = group[index]!;
          const following = group[index + 1];
          if (
            following &&
            (Date.parse(following.installedAt) !== Date.parse(current.installedAt) ||
              following.delivery_config_version !== current.delivery_config_version)
          ) {
            next = following;
          }
          if (next) successors.set(current.configurationId, next);
        }
      }
      for (const configuration of configurations) {
        const successor = successors.get(configuration.configurationId);
        if (successor && !predecessors.has(successor.configurationId)) {
          predecessors.set(successor.configurationId, configuration);
        }
      }
      const existingByAccount = new Map<string, Map<string, number[]>>();
      const schedules = new Map<string, ReturnType<typeof reportingPeriodSchedule>>();
      const localSubdaySchedules = new Map<string, ReturnType<typeof reportingPeriodSchedule>>();
      let plannedConfigurations = 0;
      // Reserve open sub-day periods before planning elapsed periods and history.
      for (const planningPass of ['open', 'live', 'history'] as const) {
        const historyPass = planningPass === 'history';
        for (const configuration of configurations) {
          if (planOptions.configurationId && configuration.configurationId !== planOptions.configurationId) continue;
          if (configurations.length >= 32 && ++plannedConfigurations % 8 === 0) {
            await new Promise<void>(resolve => setImmediate(resolve));
          }
          const successor = successors.get(configuration.configurationId);
          const anchor = instant(configuration.schedule.anchor, 'schedule.anchor');
          const effectiveFrom = configuration.historyStart
            ? instant(configuration.historyStart, 'historyStart')
            : Math.max(anchor, instant(configuration.installedAt, 'installedAt'));
          let schedule: ReturnType<typeof reportingPeriodSchedule>;
          try {
            const scheduleKey = isReportingLocalSubday(configuration.schedule, configuration.sourceTimezone)
              ? JSON.stringify([
                  configuration.sourceTimezone,
                  configuration.installedAt,
                  configuration.schedule.anchor,
                  configuration.schedule.periodDuration,
                  configuration.schedule.periodMilliseconds,
                ])
              : undefined;
            schedule =
              schedules.get(configuration.configurationId) ??
              (scheduleKey === undefined ? undefined : localSubdaySchedules.get(scheduleKey)) ??
              reportingPeriodSchedule(configuration);
            schedules.set(configuration.configurationId, schedule);
            if (scheduleKey) localSubdaySchedules.set(scheduleKey, schedule);
          } catch (error) {
            const predecessor = predecessors.get(configuration.configurationId);
            if (
              isFrozenCalendarRulesMismatch(error) &&
              !successor &&
              predecessor &&
              runtimeCanResolveCalendarGeneration(predecessor)
            ) {
              // During a timezone-data rollout an old replica must finish the
              // predecessor's final owned period without trying to author the
              // successor installed by a new-runtime replica.
              continue;
            }
            if (
              !isFrozenCalendarRulesMismatch(error) ||
              !(await supersededCalendarGenerationIsDurablyCovered(options.store, configuration, successor))
            ) {
              throw error;
            }
            // The host can no longer reproduce this generation's calendar, but
            // its contiguous frozen obligations prove every closed period it
            // owned before the successor was installed is durable. Do not let a
            // safely sealed predecessor poison planning for the new generation.
            continue;
          }
          const generationEndValue = reportingLedgerConfigurationPlanningEndFromSuccessor(configuration, successor);
          const generationEnd = Number.isFinite(generationEndValue) ? generationEndValue : undefined;
          const effectiveUntil = Math.min(nowMs, generationEnd ?? nowMs);
          const ownedFirst = configuration.historyStartOrdinal ?? Math.max(0, schedule.ceil(effectiveFrom));
          const liveFirst = Math.max(0, schedule.ceil(instant(configuration.installedAt, 'installedAt')));
          const first = historyPass ? ownedFirst : Math.max(ownedFirst, liveFirst);
          const ownershipLast = generationEnd ? schedule.ceil(effectiveUntil) - 1 : Number.POSITIVE_INFINITY;
          if (ownershipLast < first) continue;
          const latestClosed =
            schedule.floor(
              Number.isFinite(ownershipLast) ? Math.min(nowMs, schedule.boundary(ownershipLast + 1)) : nowMs
            ) - 1;
          const last = Math.min(ownershipLast, latestClosed, historyPass ? liveFirst - 1 : Number.POSITIVE_INFINITY);
          let existingByConfiguration = existingByAccount.get(configuration.account.account_id);
          if (!existingByConfiguration) {
            const accountObligations = await options.store.listObligations(configuration.account.account_id);
            const accountRetired =
              (await options.store.listRetiredObligationOrdinals?.(configuration.account.account_id)) ?? [];
            existingByConfiguration = new Map();
            // Retired periods count as covered: their records were deleted by
            // retention and must never be planned again.
            for (const value of [...accountObligations, ...accountRetired]) {
              const ordinals = existingByConfiguration.get(value.configurationId) ?? [];
              ordinals.push(value.periodOrdinal);
              existingByConfiguration.set(value.configurationId, ordinals);
            }
            existingByAccount.set(configuration.account.account_id, existingByConfiguration);
          }
          const existingOrdinals = existingByConfiguration.get(configuration.configurationId) ?? [];
          const historyRemaining = maxHistory - (historyBySource.get(configuration.offeringId) ?? 0);
          const currentOrdinal = schedule.floor(nowMs);
          const candidates =
            planningPass === 'open'
              ? configuration.schedule.periodMilliseconds < DAY_MILLISECONDS &&
                currentOrdinal >= first &&
                currentOrdinal <= ownershipLast &&
                !existingOrdinals.includes(currentOrdinal)
                ? [currentOrdinal]
                : []
              : missingOrdinals(
                  first,
                  last,
                  existingOrdinals,
                  Math.min(maxObligations - attempted, historyPass ? historyRemaining : maxObligations)
                );
          for (const ordinal of candidates) {
            attempted += 1;
            if (attempted % 8 === 0) await new Promise<void>(resolve => setImmediate(resolve));
            if (historyPass)
              historyBySource.set(configuration.offeringId, (historyBySource.get(configuration.offeringId) ?? 0) + 1);
            const obligation = planObligation(configuration, ordinal, now, schedule);
            let written: Awaited<ReturnType<ReportingLedgerStore['putObligation']>>;
            try {
              written = await options.store.putObligation(obligation);
            } catch (error) {
              if (isReportingLedgerErrorNamed(error, 'ReportingLedgerPlanningEndedError')) {
                attempted -= 1;
                if (historyPass) {
                  historyBySource.set(
                    configuration.offeringId,
                    (historyBySource.get(configuration.offeringId) ?? 1) - 1
                  );
                }
                continue;
              }
              if (isProducerLockContention(error)) {
                (error as Error & { configurationId: string }).configurationId = configuration.configurationId;
              }
              throw error;
            }
            if (written.inserted) {
              if (planningPass === 'open') {
                openCreated.push(written.value);
              } else {
                created.push(written.value);
                await reconcileReportingStatusLifecycleV1({
                  store: options.store,
                  reporting_obligation_id: written.value.reporting_obligation_id,
                  // A fallback clock, never a pinned cutoff. `now` is this host's
                  // instant: a host running fast pinned a cutoff ahead of the
                  // database, the watermark was stamped with it, and every
                  // database-timestamped change inside that skew — a revocation,
                  // a receipt — landed behind the watermark and never made the
                  // obligation due again, so a `complete` transition and its
                  // webhook stood over state that had already contradicted it.
                  now: () => new Date(now),
                  subscribers: options.subscribers,
                });
              }
            }
            if (attempted >= maxObligations) return [...created, ...openCreated];
          }
        }
      }
      return [...created, ...openCreated];
    },

    async runLatestClosedPeriod(input) {
      return runScheduledSubdayPeriod(input);
    },

    async runSubdayPeriod(input) {
      return runScheduledSubdayPeriod(input);
    },

    async planSubscriptionObligations(plan) {
      const store = options.store;
      if (typeof store.recordOwedSetProgress !== 'function') {
        throw new TypeError('Reporting ledger store does not support subscription generations');
      }
      const nowIso = plan.now ?? new Date().toISOString();
      const nowMs = instant(nowIso, 'now');
      const owedThroughMs = instant(plan.owedThrough, 'owedThrough');
      if (owedThroughMs > nowMs) throw new RangeError('owedThrough must not be in the future');
      const owedThrough = new Date(owedThroughMs).toISOString();
      boundedId(plan.account_id, 'account_id');
      boundedId(plan.subscriptionId, 'subscriptionId');
      boundedId(plan.principal?.tenantId, 'principal.tenantId');
      boundedId(plan.principal?.principalId, 'principal.principalId');
      if (!Array.isArray(plan.configurations) || !Array.isArray(plan.obligations)) {
        throw new TypeError('planSubscriptionObligations requires configurations and obligations arrays');
      }
      const ownedBySubscription = (value: ReportingLedgerConfigurationV1) =>
        isReportingLedgerOwedSetV1(value) &&
        value.account.account_id === plan.account_id &&
        value.subscription!.tenantId === plan.principal.tenantId &&
        value.subscription!.principalId === plan.principal.principalId &&
        value.subscription!.subscriptionId === plan.subscriptionId;
      const existing = (await store.listConfigurations(plan.account_id)).filter(ownedBySubscription);
      // Install each (version, offering) generation once, oldest version first.
      const inputs = [...plan.configurations].sort(
        (left, right) =>
          left.delivery_config_version - right.delivery_config_version ||
          (left.offeringId < right.offeringId ? -1 : left.offeringId > right.offeringId ? 1 : 0)
      );
      const generations = new Map<string, ReportingLedgerConfigurationV1>();
      for (const input of inputs) {
        const configuration = subscriptionConfiguration(input, plan, nowIso);
        const key = `${configuration.delivery_config_version}\0${configuration.offeringId}`;
        if (generations.has(key)) {
          throw new TypeError('planSubscriptionObligations names one (version, offering) generation twice');
        }
        const stored = existing.find(value => value.configurationId === configuration.configurationId);
        if (stored) {
          if (stored.semanticFingerprint !== configuration.semanticFingerprint) {
            throw new ReportingConfigurationImmutableError({
              accountId: plan.account_id,
              deliveryConfigId: configuration.delivery_config_id,
              deliveryConfigVersion: configuration.delivery_config_version,
            });
          }
          generations.set(key, stored);
          continue;
        }
        // The obligation retains the contract selected when its generation was installed.
        validateConfigurationAgainstOffering(
          configuration,
          offeringForConfiguration(configuration),
          'owed_set',
          Date.parse(nowIso)
        );
        const written = (await store.putConfiguration(configuration)).value;
        if (
          written.configurationId !== configuration.configurationId ||
          written.semanticFingerprint !== configuration.semanticFingerprint
        ) {
          throw new ReportingConfigurationImmutableError({
            accountId: plan.account_id,
            deliveryConfigId: configuration.delivery_config_id,
            deliveryConfigVersion: configuration.delivery_config_version,
          });
        }
        generations.set(key, written);
      }
      const prepared: Array<{
        configuration: ReportingLedgerConfigurationV1;
        obligation: ReportingLedgerObligationV1;
      }> = [];
      const seen = new Set<string>();
      for (const input of plan.obligations) {
        const configuration = generations.get(`${input?.delivery_config_version}\0${input?.offeringId}`);
        if (!configuration) {
          throw new TypeError('Every subscription obligation must name a generation in configurations');
        }
        const obligation = planOwedSetObligation(
          configuration,
          input,
          offeringForConfiguration(configuration),
          owedThroughMs,
          nowIso
        );
        const identity = `${obligation.configurationId}\0${obligation.periodOrdinal}`;
        if (seen.has(identity)) throw new TypeError('planSubscriptionObligations names one period twice');
        seen.add(identity);
        prepared.push({ configuration, obligation });
      }
      prepared.sort(
        (left, right) =>
          Date.parse(left.obligation.period.start) - Date.parse(right.obligation.period.start) ||
          (left.obligation.configurationId < right.obligation.configurationId ? -1 : 1)
      );
      const retired = new Set(
        ((await store.listRetiredObligationOrdinals?.(plan.account_id)) ?? []).map(
          value => `${value.configurationId}\0${value.periodOrdinal}`
        )
      );
      // A managed binding must exist before a generation's first obligation: bind every generation
      // about to receive one. A generation that has never been widened has no obligation yet.
      if (plan.bindGeneration) {
        for (const configuration of generations.values()) {
          if (configuration.owedSet?.from !== undefined) continue;
          if (!prepared.some(value => value.configuration.configurationId === configuration.configurationId)) continue;
          await plan.bindGeneration(structuredClone(configuration));
        }
      }
      // Widen each generation's scope summary before its obligations land, so a read never sees
      // an obligation its generation does not answer for. Completeness (`through`) moves only
      // after every obligation is durable.
      for (const configuration of generations.values()) {
        const owned = prepared.filter(value => value.configuration.configurationId === configuration.configurationId);
        if (owned.length === 0) continue;
        await store.recordOwedSetProgress({
          configurationId: configuration.configurationId,
          account_id: plan.account_id,
          from: owned[0]!.obligation.period.start,
          until: owned
            .map(value => value.obligation.period.end)
            .sort((left, right) => Date.parse(left) - Date.parse(right))
            .at(-1)!,
          mediaBuyIds: [...new Set(owned.flatMap(value => value.obligation.mediaBuyIds))].sort(),
        });
      }
      const created: ReportingLedgerObligationV1[] = [];
      for (const { obligation } of prepared) {
        if (retired.has(`${obligation.configurationId}\0${obligation.periodOrdinal}`)) continue;
        let written: { inserted: boolean; value: ReportingLedgerObligationV1 };
        try {
          written = await store.putObligation(obligation);
        } catch (error) {
          // Retention retired the period after the engine froze it; it is never re-created.
          if (isReportingLedgerErrorNamed(error, 'ReportingLedgerPeriodRetiredError')) continue;
          throw error;
        }
        if (!written.inserted) continue;
        created.push(written.value);
        await reconcileReportingStatusLifecycleV1({
          store,
          reporting_obligation_id: written.value.reporting_obligation_id,
          // A fallback clock, never a pinned cutoff; see planObligations.
          now: () => new Date(nowIso),
          subscribers: options.subscribers,
        });
      }
      const owned = new Map<string, ReportingLedgerConfigurationV1>();
      for (const value of [...existing, ...generations.values()]) owned.set(value.configurationId, value);
      const configurations: ReportingLedgerConfigurationV1[] = [];
      for (const configuration of owned.values()) {
        configurations.push(
          await store.recordOwedSetProgress({
            configurationId: configuration.configurationId,
            account_id: plan.account_id,
            through: owedThrough,
          })
        );
      }
      return { configurations, created };
    },

    async runWorker(workerOptions = {}) {
      const now = workerOptions.now ?? (() => new Date());
      const maxIterations = workerOptions.maxIterations ?? 25;
      const maxHistory = workerOptions.maxHistorySlicesPerSource ?? 10;
      nonnegativeInteger(maxHistory, 'maxHistorySlicesPerSource');
      const historyBySource = new Map<string, number>();
      const retryDelay = workerOptions.retryDelayMilliseconds ?? 30_000;
      const executionDeadline = workerOptions.executionDeadlineMilliseconds ?? EXECUTION_DEADLINE_MS;
      const settlementGrace = workerOptions.settlementGraceMilliseconds ?? DEFAULT_SETTLEMENT_GRACE_MS;
      positiveInteger(maxIterations, 'maxIterations');
      positiveInteger(retryDelay, 'retryDelayMilliseconds');
      positiveInteger(executionDeadline, 'executionDeadlineMilliseconds');
      positiveInteger(settlementGrace, 'settlementGraceMilliseconds');
      if (executionDeadline > EXECUTION_DEADLINE_MS) {
        throw new RangeError(`executionDeadlineMilliseconds must not exceed ${EXECUTION_DEADLINE_MS}`);
      }
      if (settlementGrace > MAX_SETTLEMENT_GRACE_MS) {
        throw new RangeError(`settlementGraceMilliseconds must not exceed ${MAX_SETTLEMENT_GRACE_MS}`);
      }
      // Persisted generations remain queued even when their offering is withdrawn.
      const historyOfferingIds = new Set([
        ...offeringById.keys(),
        ...(await options.store.listConfigurations(workerOptions.account_id)).map(value => value.offeringId),
      ]);
      const owner = `reporting-worker-${randomUUID()}`;
      const counts = { claimed: 0, revisionsCommitted: 0, notReady: 0, failed: 0, reconcilesDeferred: 0 };
      const lockContendedConfigurationIds = new Set<string>();
      // Publishing a projection is downstream of the durable write, and it
      // must not take the sweep down with it. An obligation whose projection
      // cannot be computed — one that has outgrown a projection bound, a
      // subscriber that throws — aborted every tenant queued behind it, and
      // the recovery path then rethrew the same failure, so the worker could
      // not make progress at all. Containing it leaves the obligation due:
      // this writes no watermark, so the deadline sweep, which isolates per
      // obligation and records a backoff, owns the retry.
      const reconcileQuietly = async (reporting_obligation_id: string, nowAt: Date) => {
        try {
          await reconcileReportingStatusLifecycleV1({
            store: options.store,
            reporting_obligation_id,
            // Fallback clock, not a pin; see planObligations.
            now: () => nowAt,
            subscribers: options.subscribers,
          });
        } catch (error) {
          if (workerOptions.signal?.aborted) workerOptions.signal.throwIfAborted();
          if (isLeaseLost(error)) throw error;
          counts.reconcilesDeferred += 1;
        }
      };
      // No host cutoff. The sweeps resolve the ledger's own instant, which is
      // what lands in each obligation's watermark — a worker host running
      // fast would otherwise permanently bury database-timestamped work
      // committed inside the skew.
      if (!workerOptions.retryConfigurationId && !workerOptions.omitLifecycleSweeps) {
        await retryReportingStatusNotificationsV1({
          store: options.store,
          // A fallback, not a pin: a database-backed store uses its own clock,
          // while a simulated-time driver still gets the instant it is advancing.
          fallbackLedgerAsOf: now().toISOString(),
          ...(workerOptions.account_id ? { account_id: workerOptions.account_id } : {}),
          subscribers: options.subscribers,
        });
        await reconcileReportingStatusDeadlinesV1({
          store: options.store,
          // A fallback, not a pin: a database-backed store uses its own clock,
          // while a simulated-time driver still gets the instant it is advancing.
          fallbackLedgerAsOf: now().toISOString(),
          ...(workerOptions.account_id ? { account_id: workerOptions.account_id } : {}),
          subscribers: options.subscribers,
        });
      }
      for (let iteration = 0; iteration < maxIterations; iteration += 1) {
        workerOptions.signal?.throwIfAborted();
        const nowValue = now();
        const claimScope = workerOptions.account_id ?? '';
        const claimPosition = claimPositionByAccount.get(claimScope) ?? 0;
        claimPositionByAccount.set(claimScope, (claimPosition + 1) % (LIVE_CLAIMS_PER_HISTORY_CLAIM + 1));
        const lease = await options.store.claimObligation({
          owner,
          now: nowValue.toISOString(),
          leaseMilliseconds: DEFAULT_LEASE_MS,
          preferHistory: claimPosition === LIVE_CLAIMS_PER_HISTORY_CLAIM,
          excludeHistoryOfferingIds: [...new Set([...historyOfferingIds, ...historyBySource.keys()])].filter(
            id => (historyBySource.get(id) ?? 0) >= maxHistory
          ),
          excludeConfigurationIds: [...lockContendedConfigurationIds],
          ...(workerOptions.retryConfigurationId ? { configurationId: workerOptions.retryConfigurationId } : {}),
          ...(workerOptions.reporting_obligation_id
            ? { reporting_obligation_id: workerOptions.reporting_obligation_id }
            : {}),
          ...(workerOptions.account_id ? { account_id: workerOptions.account_id } : {}),
        });
        if (!lease) break;
        if (
          workerOptions.reporting_obligation_id &&
          lease.obligation.reporting_obligation_id !== workerOptions.reporting_obligation_id
        ) {
          await options.store.releaseObligationLease(lease);
          throw new TypeError('Reporting ledger store must honor reporting_obligation_id');
        }
        if (lease.obligation.history && (historyBySource.get(lease.obligation.offeringId) ?? 0) >= maxHistory) {
          await options.store.releaseObligationLease(lease);
          throw new TypeError('Reporting ledger store must honor excludeHistoryOfferingIds');
        }
        counts.claimed += 1;
        if (lease.obligation.history) {
          const sourceId = lease.obligation.offeringId;
          historyBySource.set(sourceId, (historyBySource.get(sourceId) ?? 0) + 1);
        }
        let executionDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
        // Public deadlines stay period-based. A paced backlog gets a private
        // retry window starting at first execution, frozen before source I/O.
        let activeRecoveryDeadlineAt =
          lease.obligation.historyRecoveryDeadlineAt ?? lease.obligation.recoveryDeadlineAt;
        try {
          const obligation = lease.obligation;
          if (obligation.history && !obligation.historyRecoveryDeadlineAt) {
            obligation.historyRecoveryDeadlineAt = new Date(
              Math.max(
                Date.parse(obligation.recoveryDeadlineAt),
                nowValue.getTime() + obligation.schedule.recoveryWindowMilliseconds
              )
            ).toISOString();
            activeRecoveryDeadlineAt = obligation.historyRecoveryDeadlineAt;
            await options.store.updateObligation(obligation, lease);
          }
          const offering = offeringForConfiguration(obligation);
          if (isReportingCalendarDay(obligation.schedule, obligation.period.sourceTimezone)) {
            try {
              assertReportingCalendarDayPeriod(
                obligation.schedule,
                obligation.period.sourceTimezone,
                offering,
                instant(obligation.period.start, 'period.start'),
                instant(obligation.period.end, 'period.end')
              );
            } catch (error) {
              throw new ReportingSourceConfigurationError(
                'Frozen reporting period is incompatible with its source offering',
                { cause: error }
              );
            }
          }
          const previous = await listRevisionMetadataFromStore(options.store, obligation.reporting_obligation_id);
          const adjustments = await listAdjustmentMetadataFromStore(options.store, obligation.reporting_obligation_id);
          const publicationCount = previous.length + adjustments.length;
          if (workerOptions.initialPublicationOnly && publicationCount > 0) continue;
          const committedAtLastRead =
            obligation.committedPublicationCountAtLastRead ?? obligation.publicationReadCount ?? publicationCount;
          const recoveredCommittedReads = Math.max(0, publicationCount - committedAtLastRead);
          const completedPublicationReads = Math.max(
            (obligation.publicationReadCount ?? publicationCount) + recoveredCommittedReads,
            publicationCount
          );
          if (publicationCount > 0) {
            const scheduledAt = nextPublicationAt(obligation, completedPublicationReads);
            if (scheduledAt) {
              const recoveryWindow =
                instant(obligation.recoveryDeadlineAt, 'recoveryDeadlineAt') -
                instant(obligation.expectedAt, 'expectedAt');
              activeRecoveryDeadlineAt = new Date(
                Math.max(
                  obligation.history ? Date.parse(activeRecoveryDeadlineAt) : Number.NEGATIVE_INFINITY,
                  instant(scheduledAt, 'nextPublicationAt') + recoveryWindow
                )
              ).toISOString();
            }
          }
          if (publicationCount > 0) {
            const nextExisting = nextPublicationAt(obligation, completedPublicationReads);
            if (!nextExisting || instant(nextExisting, 'nextPublicationAt') > nowValue.getTime()) {
              obligation.state = nextExisting ? 'pending' : 'terminal';
              obligation.nextAttemptAt = nextExisting ?? nowValue.toISOString();
              await options.store.updateObligation(obligation, lease);
              await reconcileQuietly(obligation.reporting_obligation_id, nowValue);
              continue;
            }
          }
          if (isZeroBuyOfficialObligation(obligation)) {
            const readyAt = zeroBuyOfficialReadyAt(obligation);
            if (nowValue.getTime() < readyAt) {
              obligation.state = 'pending';
              obligation.nextAttemptAt = new Date(readyAt).toISOString();
              await options.store.updateObligation(obligation, lease);
              await reconcileQuietly(obligation.reporting_obligation_id, nowValue);
              continue;
            }
            const revision = buildZeroBuyOfficialRevision(obligation, offering, previous, readyAt);
            const committed = await options.store.commitRevision(revision, lease);
            if (committed.inserted) counts.revisionsCommitted += 1;
            obligation.state = 'terminal';
            obligation.nextAttemptAt = nowValue.toISOString();
            obligation.attemptCount += 1;
            await options.store.updateObligation(obligation, lease);
            await options.store.resolveIssue(sourceExecutionIssueId(obligation), nowValue.toISOString());
            await reconcileQuietly(obligation.reporting_obligation_id, nowValue);
            continue;
          }
          const request = sourceRequest(
            obligation,
            offering,
            previous,
            adjustments,
            completedPublicationReads,
            nowValue
          );
          const executionController = new AbortController();
          executionDeadlineTimer = setTimeout(
            () => executionController.abort(new Error('Reporting source execution deadline elapsed')),
            executionDeadline
          );
          const executionSignal = workerOptions.signal
            ? AbortSignal.any([workerOptions.signal, executionController.signal])
            : executionController.signal;
          const result = await settleAfterAbort(
            Promise.resolve().then(() => options.source.execute(request, { signal: executionSignal })),
            executionSignal,
            settlementGrace
          );
          workerOptions.signal?.throwIfAborted();
          if (!result.ok) {
            const retryable =
              (result.error.retry === 'retryable' ||
                (result.error.retry === 'cancelled' && !workerOptions.signal?.aborted)) &&
              nowValue.getTime() < instant(activeRecoveryDeadlineAt, 'activeRecoveryDeadlineAt');
            obligation.attemptCount += 1;
            obligation.nextAttemptAt = new Date(
              retryable
                ? nowValue.getTime() + retryDelay
                : instant(activeRecoveryDeadlineAt, 'activeRecoveryDeadlineAt')
            ).toISOString();
            if (!retryable) obligation.state = 'terminal';
            await options.store.updateObligation(obligation, lease);
            if (result.error.code === 'NOT_READY' || result.error.code === 'PARTIAL_RESULT') counts.notReady += 1;
            else counts.failed += 1;
            await reconcileQuietly(obligation.reporting_obligation_id, nowValue);
            continue;
          }
          const manifest = await validateReportingSourceExecutionV1({
            level: result.response.manifest.level,
            capabilities:
              offering === offeringById.get(offering.offeringId)
                ? options.source.capabilities
                : reportingSourceCapabilitiesV1([offering], 'installed-reporting-offering'),
            request,
            result,
            objectReader: {
              read: input =>
                settleAfterAbort(
                  Promise.resolve().then(() => options.source.read(input)),
                  executionSignal,
                  settlementGrace
                ),
            },
            objectReadLimits: {
              maxObjectBytes: MAX_REVISION_BYTES,
              maxTotalBytes: MAX_REVISION_BYTES,
            },
            signal: executionSignal,
          });
          const latestPublication = adjustments.at(-1) ?? previous.at(-1);
          const latestSuccessfulRead = latestSourceRead(
            obligation.lastSourceRead,
            latestPublication,
            recoveredCommittedReads > 0
          );
          const replaysCommittedPublication = sameSourcePublication(latestPublication, manifest);
          const repeatsSuccessfulRead = sameSourcePublication(latestSuccessfulRead, manifest);
          if (!replaysCommittedPublication && !repeatsSuccessfulRead) {
            assertPublicationProgress(latestSuccessfulRead, manifest);
          }
          const rows = withSubscriptionAccountId(
            obligation,
            await readManifestRows(options.source, obligation, manifest, executionSignal, settlementGrace)
          );
          assertRowsWithinFrozenPackageCoverage(obligation, rows);
          validateManifestFinalityForObligation(obligation, manifest);
          const unchangedProvisionalSnapshot =
            !replaysCommittedPublication &&
            obligation.schedule.periodMilliseconds <= DAY_MILLISECONDS &&
            offering.publicationClass === 'PROVISIONAL_SNAPSHOT' &&
            latestSuccessfulRead?.sourceContentFingerprint !== undefined &&
            latestSuccessfulRead.sourceContentFingerprint === manifest.publication.contentFingerprint;
          let committedPublicationCount = publicationCount;
          if (!replaysCommittedPublication && !unchangedProvisionalSnapshot) {
            if (previous.some(value => value.finality === 'official')) {
              const official = previous.find(value => value.finality === 'official')!;
              const priorRows = adjustments.length
                ? (await options.store.listAdjustments(obligation.reporting_obligation_id)).at(-1)?.rows
                : (await options.store.listRevisions(obligation.reporting_obligation_id)).find(
                    revision => revision.reporting_revision_id === official.reporting_revision_id
                  )?.rows;
              const adjustment = buildAdjustment(
                obligation,
                offering,
                official,
                result.response.manifest,
                manifest,
                rows,
                adjustments,
                priorRows
              );
              const committed = await options.store.commitAdjustment(adjustment, lease);
              if (committed.inserted) counts.revisionsCommitted += 1;
              if (committed.inserted) committedPublicationCount += 1;
            } else {
              const revision = buildRevision(obligation, offering, result.response.manifest, manifest, rows, previous);
              const committed = await options.store.commitRevision(revision, lease);
              if (committed.inserted) counts.revisionsCommitted += 1;
              if (committed.inserted) committedPublicationCount += 1;
            }
          }
          const completedAfterRead = completedPublicationReads + 1;
          const nextAt = nextPublicationAt(obligation, completedAfterRead);
          obligation.state = nextAt ? 'pending' : 'terminal';
          obligation.nextAttemptAt = nextAt ?? nowValue.toISOString();
          if (obligation.publicationOffsets.length > 0) {
            obligation.publicationReadCount = completedAfterRead;
            obligation.committedPublicationCountAtLastRead = committedPublicationCount;
            obligation.lastSourceRead = {
              sourcePublicationId: manifest.publication.publicationId,
              sourceContentFingerprint: manifest.publication.contentFingerprint,
              observedAt: manifest.period.observedAt,
              dataThrough: manifest.period.dataThrough,
              sourceReadCutoffAt: manifest.period.sourceReadCutoffAt,
            };
          }
          obligation.attemptCount += 1;
          await options.store.updateObligation(obligation, lease);
          await options.store.resolveIssue(sourceExecutionIssueId(obligation), nowValue.toISOString());
          await reconcileQuietly(obligation.reporting_obligation_id, nowValue);
        } catch (error) {
          if (workerOptions.signal?.aborted) workerOptions.signal.throwIfAborted();
          if (isLeaseLost(error)) continue;
          if (isProducerLockContention(error)) {
            lockContendedConfigurationIds.add(lease.obligation.configurationId);
            continue;
          }
          counts.failed += 1;
          const obligation = lease.obligation;
          const retryable = nowValue.getTime() < instant(activeRecoveryDeadlineAt, 'activeRecoveryDeadlineAt');
          obligation.attemptCount += 1;
          obligation.state = retryable ? 'pending' : 'terminal';
          obligation.nextAttemptAt = new Date(
            retryable ? nowValue.getTime() + retryDelay : instant(activeRecoveryDeadlineAt, 'activeRecoveryDeadlineAt')
          ).toISOString();
          try {
            await options.store.updateObligation(
              obligation,
              lease,
              sourceExecutionIssue(
                obligation,
                nowValue.toISOString(),
                error instanceof ReportingSourceConfigurationError
              )
            );
            await reconcileQuietly(obligation.reporting_obligation_id, nowValue);
          } catch (recoveryError) {
            if (isProducerLockContention(recoveryError)) {
              lockContendedConfigurationIds.add(lease.obligation.configurationId);
              continue;
            }
            if (!isLeaseLost(recoveryError)) throw recoveryError;
          }
        } finally {
          if (executionDeadlineTimer) clearTimeout(executionDeadlineTimer);
          await options.store.releaseObligationLease(lease);
        }
      }
      if (!workerOptions.retryConfigurationId && !workerOptions.omitLifecycleSweeps) {
        await retryReportingStatusNotificationsV1({
          store: options.store,
          // A fallback, not a pin: a database-backed store uses its own clock,
          // while a simulated-time driver still gets the instant it is advancing.
          fallbackLedgerAsOf: now().toISOString(),
          ...(workerOptions.account_id ? { account_id: workerOptions.account_id } : {}),
          subscribers: options.subscribers,
        });
        await reconcileReportingStatusDeadlinesV1({
          store: options.store,
          // A fallback, not a pin: a database-backed store uses its own clock,
          // while a simulated-time driver still gets the instant it is advancing.
          fallbackLedgerAsOf: now().toISOString(),
          ...(workerOptions.account_id ? { account_id: workerOptions.account_id } : {}),
          subscribers: options.subscribers,
        });
      }
      return {
        ...counts,
        ...(lockContendedConfigurationIds.size
          ? { lockContendedConfigurationIds: [...lockContendedConfigurationIds] }
          : {}),
      };
    },
  };
  return producer;
}

function sourceExecutionIssue(
  obligation: ReportingLedgerObligationV1,
  observedAt: string,
  configurationRequired = false
): import('./types').ReportingLedgerIssueV1 {
  return {
    issueId: sourceExecutionIssueId(obligation),
    reporting_obligation_id: obligation.reporting_obligation_id,
    code: configurationRequired ? 'CONFIGURATION_REQUIRED' : 'PRODUCTION_FAILED',
    severity:
      configurationRequired || Date.parse(observedAt) >= Date.parse(obligation.recoveryDeadlineAt)
        ? 'action_required'
        : 'delayed',
    responsibleParty: 'seller',
    recommendedAction:
      configurationRequired || Date.parse(observedAt) >= Date.parse(obligation.recoveryDeadlineAt)
        ? 'contact_seller'
        : 'wait_for_retry',
    openedAt: observedAt,
    observedAt,
  };
}

function sourceExecutionIssueId(obligation: ReportingLedgerObligationV1): string {
  return `rpti_${digest(['source-execution-failed-v1', obligation.reporting_obligation_id]).slice(0, 32)}`;
}

function runtimeCanResolveCalendarGeneration(configuration: ReportingLedgerConfigurationV1): boolean {
  try {
    reportingPeriodSchedule(configuration);
    return true;
  } catch (error) {
    if (isFrozenCalendarRulesMismatch(error)) return false;
    throw error;
  }
}

/**
 * A changed host may stop resolving a predecessor solely because its frozen
 * tzdb/ICU identity differs. It is safe to seal that predecessor only when the
 * current resolver reproduces every owned, closed ordinal byte-for-byte from
 * durable obligations. The successor then owns all later periods.
 */
async function supersededCalendarGenerationIsDurablyCovered(
  store: ReportingLedgerStore,
  configuration: ReportingLedgerConfigurationV1,
  successor: ReportingLedgerConfigurationV1 | undefined
): Promise<boolean> {
  if (!isReportingCalendarDay(configuration.schedule, configuration.sourceTimezone)) return false;
  const ownershipEnd = reportingLedgerConfigurationPlanningEndFromSuccessor(configuration, successor);
  return frozenCalendarObligationsCoverOwnership(
    configuration,
    ownershipEnd,
    await store.listObligations(configuration.account.account_id)
  );
}

function historyInstant(value: string): number {
  const parsed = ReportingInstantV1Schema.safeParse(value);
  if (!parsed.success) {
    throw new TypeError('historyStart must be a valid RFC 3339 instant with at most millisecond precision');
  }
  return instant(parsed.data, 'historyStart');
}

/** History is mutable host metadata and must never participate in generation fingerprints. */
function normalizeConfigurationHistory(
  configuration: ReportingLedgerConfigurationV1,
  requested: string,
  offering: ReportingSourceOfferingV1,
  now: number
): { historyStart: string; historyStartOrdinal: number } {
  const requestedMs = historyInstant(requested);
  if (requestedMs < now - offering.retentionDays * 86_400_000) {
    throw new RangeError('Reporting historyStart is outside source retentionDays');
  }
  if (requestedMs > now) throw new RangeError('Reporting historyStart must not be in the future');
  const schedule = reportingPeriodSchedule(configuration);
  const ordinal = schedule.ceil(requestedMs);
  const start = schedule.boundary(ordinal);
  const previousStart = configuration.historyStart
    ? Date.parse(configuration.historyStart)
    : schedule.boundary(
        Math.max(
          0,
          schedule.ceil(Math.max(Date.parse(configuration.schedule.anchor), Date.parse(configuration.installedAt)))
        )
      );
  if (requestedMs > previousStart || start > previousStart) {
    throw new RangeError('Reporting historyStart may only move earlier');
  }
  if (isReportingCalendarDay(configuration.schedule, configuration.sourceTimezone)) {
    assertReportingCalendarDaySource(configuration.schedule, configuration.sourceTimezone, offering, now, start);
    // Legacy generations retain fixed-width boundaries. Prove the whole newly
    // owned span under this generation's resolver before changing ownership;
    // matching offsets at the two endpoints do not rule out an interior DST change.
    const previousFirst = configuration.historyStartOrdinal ?? Math.max(0, schedule.ceil(previousStart));
    for (let selected = ordinal; selected < previousFirst; selected += 1) schedule.period(selected);
  } else if (
    configuration.schedule.alignment &&
    configuration.schedule.alignment !== 'billing_cycle' &&
    !isElapsedSubdaySchedule(configuration.schedule)
  ) {
    // A fixed-width generation may have passed today's offset check but differ in the newly owned past.
    if (reportingUtcOffsetChangesV1(configuration.sourceTimezone, start, Math.max(now, start))) {
      throw new Error('Reporting history crosses a timezone offset change; install a calendar-day generation');
    }
  }
  return { historyStart: new Date(start).toISOString(), historyStartOrdinal: ordinal };
}

async function ensureScheduledObligation(
  store: ReportingLedgerStore,
  configuration: ReportingLedgerConfigurationV1,
  ordinal: number,
  now: string
) {
  const accountId = configuration.account.account_id;
  const existing = store.findObligationByOrdinal
    ? await store.findObligationByOrdinal({
        account_id: accountId,
        configurationId: configuration.configurationId,
        periodOrdinal: ordinal,
      })
    : await store.getObligation(planObligation(configuration, ordinal, now).reporting_obligation_id, accountId);
  if (existing) return { inserted: false, value: existing };
  try {
    return await store.putObligation(planObligation(configuration, ordinal, now));
  } catch (error) {
    if (
      isReportingLedgerErrorNamed(error, 'ReportingLedgerPeriodRetiredError') ||
      isReportingLedgerErrorNamed(error, 'ReportingLedgerPlanningEndedError')
    )
      return undefined;
    throw error;
  }
}

export async function reserveReportingBoundaries(
  store: ReportingLedgerStore,
  accountId: string,
  since: number,
  signal: AbortSignal,
  subscribers: CreateReportingProducerOptionsV1['subscribers'],
  limit = 1_000
) {
  positiveInteger(limit, 'maxObligations');
  const configurations = (await store.listConfigurations(accountId)).filter(
    value => !isReportingLedgerOwedSetV1(value)
  );
  const now = new Date();
  let inserted = 0;
  for (const open of [true, false]) {
    for (const configuration of configurations) {
      if (signal.aborted || inserted >= limit) return;
      if (open && configuration.schedule.periodMilliseconds >= DAY_MILLISECONDS) continue;
      const successor = reportingLedgerSuccessor(configuration, configurations);
      const until = reportingLedgerConfigurationPlanningEndFromSuccessor(configuration, successor);
      if (until <= since) continue;
      const schedule = reportingPeriodSchedule(configuration);
      const ordinal = schedule.floor(now.getTime()) - (open ? 0 : 1);
      const liveFirst = Math.max(0, schedule.ceil(instant(configuration.installedAt, 'installedAt')));
      if (ordinal < Math.max(liveFirst, configuration.historyStartOrdinal ?? 0)) continue;
      const { start, end } = schedule.period(ordinal);
      if (start >= until || end <= since) continue;
      const result = await ensureScheduledObligation(store, configuration, ordinal, now.toISOString());
      if (!result?.inserted) continue;
      inserted++;
      if (!open) {
        await reconcileReportingStatusLifecycleV1({
          store,
          reporting_obligation_id: result.value.reporting_obligation_id,
          now: () => now,
          subscribers,
        });
      }
    }
  }
}

function planObligation(
  configuration: ReportingLedgerConfigurationV1,
  periodOrdinal: number,
  createdAt: string,
  periodSchedule = reportingPeriodSchedule(configuration)
): ReportingLedgerObligationV1 {
  const { start, end } = periodSchedule.period(periodOrdinal);
  // `reporting-schedule.json` defines expected_at uniformly as period.end +
  // delivery_sla. `officialAfterMilliseconds` is a private source-finality
  // boundary and must not move the public obligation due time.
  const expectedOffset = configuration.schedule.deliverySlaMilliseconds;
  const expectedAt = reportingDeliveryExpectedAt(configuration.schedule, configuration.sourceTimezone, end);
  const recoveryDeadlineAt = expectedAt + configuration.schedule.recoveryWindowMilliseconds;
  const semantic = {
    configurationId: configuration.configurationId,
    periodOrdinal,
    period: { start: new Date(start).toISOString(), end: new Date(end).toISOString() },
    constituents: configuration.constituents,
    ...(configuration.packageBindings?.length ? { packageBindings: configuration.packageBindings } : {}),
    coverageRequirement: 'full',
  };
  const semanticFingerprint = prefixedDigest(semantic);
  return {
    reporting_obligation_id: `robl_${digest(semantic).slice(0, 32)}`,
    configurationId: configuration.configurationId,
    account: structuredClone(configuration.account),
    sourceScope: structuredClone(configuration.sourceScope),
    delivery_config_id: configuration.delivery_config_id,
    delivery_config_version: configuration.delivery_config_version,
    offeringId: configuration.offeringId,
    report_definition_id: configuration.report_definition_id,
    feedPurpose: configuration.feedPurpose,
    requiredFinality: configuration.requiredFinality,
    ...(configuration.finalityPolicy ? { finalityPolicy: structuredClone(configuration.finalityPolicy) } : {}),
    ...(configuration.canonicalization ? { canonicalization: structuredClone(configuration.canonicalization) } : {}),
    periodOrdinal,
    ...(configuration.historyStart !== undefined &&
    periodOrdinal < Math.max(0, periodSchedule.ceil(Date.parse(configuration.installedAt)))
      ? { history: true as const }
      : {}),
    period: {
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      sourceTimezone: configuration.sourceTimezone,
    },
    schedule: structuredClone(configuration.schedule),
    scopeResolvedAt: new Date(end).toISOString(),
    coverage: {
      status: 'full',
      evaluatedAt: new Date(end).toISOString(),
      mediaBuyIds: [...configuration.mediaBuyIds].sort(),
      fullyCoveredMediaBuyIds: [...configuration.mediaBuyIds].sort(),
      partiallyCoveredMediaBuyIds: [],
      unsupportedMediaBuyIds: [],
      unknownMediaBuyIds: [],
      ...(configuration.packageBindings?.length
        ? {
            packageIds: [
              ...new Set(configuration.constituents.flatMap(value => (value.packageId ? [value.packageId] : []))),
            ].sort(),
            coveredPackageIds: [
              ...new Set(configuration.constituents.flatMap(value => (value.packageId ? [value.packageId] : []))),
            ].sort(),
            unsupportedPackageIds: [],
            unknownPackageIds: [],
          }
        : {}),
    },
    requestedMetrics: [...configuration.requestedMetrics],
    requestedDimensions: [...configuration.requestedDimensions],
    constituents: structuredClone(configuration.constituents),
    mediaBuyIds: [...configuration.mediaBuyIds].sort(),
    ...(configuration.packageBindings?.length
      ? { packageBindings: structuredClone(configuration.packageBindings) }
      : {}),
    sourceSettings: structuredClone(configuration.sourceSettings),
    contract: structuredClone(configuration.contract),
    expectedAt: new Date(expectedAt).toISOString(),
    recoveryDeadlineAt: new Date(recoveryDeadlineAt).toISOString(),
    publicationOffsets: [...new Set(configuration.schedule.restatementMilliseconds ?? [])]
      .filter(value => Number.isSafeInteger(value) && value > expectedOffset)
      .sort((left, right) => left - right),
    nextAttemptAt: new Date(expectedAt).toISOString(),
    attemptCount: 0,
    state: 'pending',
    semanticFingerprint,
    createdAt,
  };
}

/** Identity, fingerprint and validation of one subscription generation. */
function subscriptionConfiguration(
  input: ReportingSubscriptionConfigurationInputV1,
  plan: { account_id: string; principal: { tenantId: string; principalId: string }; subscriptionId: string },
  installedAt: string
): ReportingLedgerConfigurationV1 {
  if (!input || typeof input !== 'object') throw new TypeError('Subscription configuration input must be an object');
  for (const field of [
    'configurationId',
    'installedAt',
    'semanticFingerprint',
    'calendarRules',
    'historyStart',
    'historyStartOrdinal',
    'planningEnd',
    'owedSet',
    'constituents',
    'mediaBuyIds',
    'packageBindings',
  ]) {
    if (Object.hasOwn(input, field)) {
      throw new TypeError(`Subscription configuration input must not supply ${field}`);
    }
  }
  const subscription = input.subscription;
  if (
    !subscription ||
    subscription.ownership !== 'owed_set' ||
    subscription.tenantId !== plan.principal.tenantId ||
    subscription.principalId !== plan.principal.principalId ||
    subscription.subscriptionId !== plan.subscriptionId ||
    subscription.subscriptionId !== input.delivery_config_id ||
    subscription.offeringId !== input.offeringId ||
    input.account?.account_id !== plan.account_id
  ) {
    throw new TypeError(
      'Subscription configuration must name the planned account, owner and subscription, with ' +
        'delivery_config_id equal to subscription_id and offeringId equal to the resolved offering'
    );
  }
  if (input.supersededAt !== undefined) {
    throw new TypeError('Subscription generations own an owed set and are never superseded by time');
  }
  const normalized: Omit<ReportingLedgerConfigurationV1, 'configurationId' | 'installedAt' | 'semanticFingerprint'> = {
    ...structuredClone(input),
    subscription: {
      tenantId: subscription.tenantId,
      principalId: subscription.principalId,
      subscriptionId: subscription.subscriptionId,
      offeringId: subscription.offeringId,
      ownership: 'owed_set',
    },
    schedule: {
      ...structuredClone(input.schedule),
      anchor: new Date(instant(input.schedule.anchor, 'schedule.anchor')).toISOString(),
    },
    // Each obligation freezes its own denominator at its scope_resolved_at; the generation
    // carries none, so nothing can read a stale install-time scope from it.
    constituents: [],
    mediaBuyIds: [],
  };
  return {
    ...normalized,
    // Owner and offering join the identity: subscription ids are unique per principal, and one
    // version owns one generation per resolved offering. Account generations keep their digest.
    configurationId: `rcfg_${digest([
      normalized.account.account_id,
      normalized.delivery_config_id,
      normalized.delivery_config_version,
      'subscription-v1',
      subscription.tenantId,
      subscription.principalId,
      subscription.offeringId,
    ]).slice(0, 32)}`,
    installedAt,
    semanticFingerprint: prefixedDigest(normalized),
  };
}

/** One owed obligation with its own period, frozen media buys and constituents. */
function planOwedSetObligation(
  configuration: ReportingLedgerConfigurationV1,
  input: ReportingSubscriptionLedgerObligationInputV1,
  offering: ReportingSourceOfferingV1,
  owedThroughMs: number,
  createdAt: string
): ReportingLedgerObligationV1 {
  const start = instant(input.period?.start, 'period.start');
  const end = instant(input.period?.end, 'period.end');
  if (end <= start) throw new RangeError('Subscription obligation period must be a non-empty interval');
  if (start % 1_000 !== 0 || end % 1_000 !== 0) {
    throw new RangeError('Subscription obligation periods must fall on whole seconds');
  }
  if (end > owedThroughMs) throw new RangeError('Subscription obligations must end at or before owedThrough');
  if (
    !Array.isArray(input.mediaBuyIds) ||
    input.mediaBuyIds.length === 0 ||
    input.mediaBuyIds.some(value => typeof value !== 'string' || value.length === 0)
  ) {
    throw new TypeError('Subscription obligations freeze at least one media buy');
  }
  const mediaBuyIds = [...new Set(input.mediaBuyIds)].sort();
  if (mediaBuyIds.length !== input.mediaBuyIds.length) {
    throw new TypeError('Subscription obligation media buys must be unique');
  }
  const constituents = structuredClone(input.constituents);
  if (!Array.isArray(constituents) || constituents.length === 0) {
    throw new TypeError('Subscription obligations require their authorized constituents');
  }
  if (
    !sameMembers(mediaBuyIds, [...new Set(constituents.map(value => value.mediaBuyId).filter(Boolean) as string[])])
  ) {
    throw new Error('Subscription obligation media buys must equal its constituent denominator');
  }
  const packageBindings = structuredClone(input.packageBindings ?? []);
  const packageConstituentIds = new Set(
    constituents.filter(value => value.constituentKind === 'package_item').map(value => value.constituentId)
  );
  if (
    packageBindings.length !== packageConstituentIds.size ||
    new Set(packageBindings.map(value => value.constituentId)).size !== packageBindings.length ||
    packageBindings.some(
      value => !packageConstituentIds.has(value.constituentId) || !mediaBuyIds.includes(value.mediaBuyId)
    )
  ) {
    throw new TypeError('Subscription obligation package bindings must match its authorized constituents');
  }
  const listedProducts = listedReportingSourceProductIdsV1(offering.applicability);
  if (listedProducts !== undefined && constituents.some(value => !listedProducts.includes(value.productId))) {
    throw new Error('Reporting constituent product is outside its offering applicability');
  }
  if (constituents.some(value => !offering.applicability.constituentKinds.includes(value.constituentKind))) {
    throw new Error('Reporting constituent kind is outside its offering applicability');
  }
  const periodStart = new Date(start).toISOString();
  const periodEnd = new Date(end).toISOString();
  const periodOrdinal = reportingLedgerOwedSetOrdinalV1(periodStart);
  // `reporting-schedule.json`: expected_at is period.end + delivery_sla, and the offering is
  // authoritative for timing.
  const expectedOffset = configuration.schedule.deliverySlaMilliseconds;
  const expectedAt = reportingDeliveryExpectedAt(configuration.schedule, configuration.sourceTimezone, end);
  const recoveryDeadlineAt = expectedAt + configuration.schedule.recoveryWindowMilliseconds;
  const semantic = {
    configurationId: configuration.configurationId,
    periodOrdinal,
    period: { start: periodStart, end: periodEnd },
    constituents,
    mediaBuyIds,
    ...(packageBindings.length ? { packageBindings } : {}),
    coverageRequirement: 'full',
  };
  return {
    ...(input.stub === true ? { stub: true as const } : {}),
    reporting_obligation_id: `robl_${digest(semantic).slice(0, 32)}`,
    configurationId: configuration.configurationId,
    account: structuredClone(configuration.account),
    sourceScope: structuredClone(configuration.sourceScope),
    delivery_config_id: configuration.delivery_config_id,
    delivery_config_version: configuration.delivery_config_version,
    offeringId: configuration.offeringId,
    report_definition_id: configuration.report_definition_id,
    feedPurpose: configuration.feedPurpose,
    requiredFinality: configuration.requiredFinality,
    ...(configuration.finalityPolicy ? { finalityPolicy: structuredClone(configuration.finalityPolicy) } : {}),
    ...(configuration.canonicalization ? { canonicalization: structuredClone(configuration.canonicalization) } : {}),
    periodOrdinal,
    period: { start: periodStart, end: periodEnd, sourceTimezone: configuration.sourceTimezone },
    schedule: structuredClone(configuration.schedule),
    // Each obligation freezes media_buy_ids at its own scope_resolved_at, its period end.
    scopeResolvedAt: periodEnd,
    coverage: {
      status: 'full',
      evaluatedAt: periodEnd,
      mediaBuyIds: [...mediaBuyIds],
      fullyCoveredMediaBuyIds: [...mediaBuyIds],
      partiallyCoveredMediaBuyIds: [],
      unsupportedMediaBuyIds: [],
      unknownMediaBuyIds: [],
      ...(packageBindings.length
        ? {
            packageIds: [...new Set(constituents.flatMap(value => (value.packageId ? [value.packageId] : [])))].sort(),
            coveredPackageIds: [
              ...new Set(constituents.flatMap(value => (value.packageId ? [value.packageId] : []))),
            ].sort(),
            unsupportedPackageIds: [],
            unknownPackageIds: [],
          }
        : {}),
    },
    requestedMetrics: [...configuration.requestedMetrics],
    requestedDimensions: [...configuration.requestedDimensions],
    constituents,
    mediaBuyIds,
    ...(packageBindings.length ? { packageBindings } : {}),
    sourceSettings: structuredClone(configuration.sourceSettings),
    contract: structuredClone(configuration.contract),
    expectedAt: new Date(expectedAt).toISOString(),
    recoveryDeadlineAt: new Date(recoveryDeadlineAt).toISOString(),
    publicationOffsets: [...new Set(configuration.schedule.restatementMilliseconds ?? [])]
      .filter(value => Number.isSafeInteger(value) && value > expectedOffset)
      .sort((left, right) => left - right),
    nextAttemptAt: new Date(expectedAt).toISOString(),
    attemptCount: 0,
    state: 'pending',
    semanticFingerprint: prefixedDigest(semantic),
    createdAt,
    subscription: structuredClone(configuration.subscription!),
  };
}

/**
 * `core/reporting-subscription.json`: every delivered row of a subscription carries `account_id`,
 * because one destination may receive several accounts. It is stamped before the revision is
 * bound, so the committed digest covers it; a row naming another account is refused. Account
 * obligations' rows are returned unchanged.
 */
function withSubscriptionAccountId(
  obligation: ReportingLedgerObligationV1,
  rows: Record<string, unknown>[]
): Record<string, unknown>[] {
  if (!obligation.subscription) return rows;
  const accountId = obligation.account.account_id;
  return rows.map(row => {
    if (row.account_id === undefined) return { account_id: accountId, ...row };
    if (row.account_id !== accountId) {
      throw new ReportingSourceConfigurationError('Reporting source row names a different account_id');
    }
    return row;
  });
}

function assertRowsWithinFrozenPackageCoverage(
  obligation: ReportingLedgerObligationV1,
  rows: readonly Record<string, unknown>[]
): void {
  const coveredPackageIds = new Set(obligation.coverage.coveredPackageIds ?? []);
  const packageBindings = obligation.packageBindings ?? [];
  if (coveredPackageIds.size === 0 && packageBindings.length === 0) {
    if (rows.some(row => row.package_id !== undefined)) {
      throw new ReportingSourceConfigurationError('Reporting source row is outside frozen package coverage');
    }
    return;
  }
  const packagesByConstituent = new Map(
    obligation.constituents
      .filter(constituent => constituent.constituentKind === 'package_item')
      .map(constituent => [constituent.constituentId, constituent.packageId] as const)
  );
  const coveredPairs = new Set(
    packageBindings.map(binding =>
      JSON.stringify([binding.mediaBuyId, packagesByConstituent.get(binding.constituentId)])
    )
  );
  for (const row of rows) {
    if (
      typeof row.media_buy_id !== 'string' ||
      typeof row.package_id !== 'string' ||
      !coveredPackageIds.has(row.package_id) ||
      !coveredPairs.has(JSON.stringify([row.media_buy_id, row.package_id]))
    ) {
      throw new ReportingSourceConfigurationError('Reporting source row is outside frozen package coverage');
    }
  }
}

function boundedId(value: unknown, field: string): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) {
    throw new TypeError(`${field} must be a bounded non-empty string`);
  }
}

function sourceRequest(
  obligation: ReportingLedgerObligationV1,
  offering: ReportingSourceOfferingV1,
  previous: readonly ReportingLedgerRevisionMetadataV1[],
  adjustments: readonly ReportingLedgerAdjustmentMetadataV1[],
  completedPublicationReads: number,
  now: Date
): ReportingSourceSliceRequestV1 {
  const latest = adjustments.at(-1) ?? previous.at(-1);
  const scheduledReadAt =
    completedPublicationReads === 0 ? obligation.expectedAt : nextPublicationAt(obligation, completedPublicationReads);
  const retriesPublicationRead = scheduledReadAt !== undefined && obligation.nextAttemptAt !== scheduledReadAt;
  const revisionKind =
    offering.publicationClass === 'AUTHORITATIVE' ? (latest ? 'correction' : 'authoritative') : 'snapshot';
  const periodEnd = instant(obligation.period.end, 'period.end');
  const cutoff = new Date(Math.min(now.getTime(), periodEnd)).toISOString();
  const productIds = [...new Set(obligation.constituents.map(value => value.productId))].sort();
  const packageIds = [
    ...new Set(obligation.constituents.flatMap(value => (value.packageId ? [value.packageId] : []))),
  ].sort();
  return {
    contractVersion: REPORTING_SOURCE_CONTRACT_VERSION_V1,
    identity: {
      sourceExecutionKey: `execute:${obligation.reporting_obligation_id}:${completedPublicationReads + 1}`,
      logicalSliceFingerprint: obligation.semanticFingerprint,
    },
    sourceScope: structuredClone(obligation.sourceScope),
    account: structuredClone(obligation.account),
    delivery_config_id: obligation.delivery_config_id,
    delivery_config_version: obligation.delivery_config_version,
    report_definition_id: obligation.report_definition_id,
    reporting_obligation_id: obligation.reporting_obligation_id,
    adapterBuild: structuredClone(offering.adapterBuild),
    offeringId: offering.offeringId,
    publicationNamespace: offering.publicationNamespace,
    publicationClass: offering.publicationClass,
    contract: structuredClone(obligation.contract),
    period: {
      periodKey: `period-${obligation.periodOrdinal}`,
      sourceLocalDate: sourceLocalDate(obligation.period.start, obligation.period.sourceTimezone),
      start: obligation.period.start,
      end: obligation.period.end,
      sourceTimezone: obligation.period.sourceTimezone,
      sourceReadCutoffAt: cutoff,
      grain: offering.grain,
      windowing: structuredClone(offering.windowing),
    },
    finality:
      revisionKind === 'correction'
        ? { revisionKind, supersedesPublicationId: latest!.sourcePublicationId }
        : { revisionKind },
    trigger: {
      kind: retriesPublicationRead ? 'retry' : obligation.history ? 'backfill' : 'scheduled_poll',
      id: `trigger-${obligation.attemptCount}`,
    },
    sourceRequest: { groupIds: [] },
    coverage: {
      expected: 'full',
      constituents: structuredClone(obligation.constituents),
      productIds,
      mediaBuyIds: [...obligation.mediaBuyIds],
      packageIds,
      ...(obligation.packageBindings?.length ? { packageBindings: structuredClone(obligation.packageBindings) } : {}),
      denominatorFingerprint: reportingCoverageDenominatorFingerprintV1(obligation.constituents),
    },
    requestedMetrics: [...obligation.requestedMetrics],
    requestedDimensions: [...obligation.requestedDimensions],
    sourceSettings: structuredClone(obligation.sourceSettings),
    deadline: {
      // Scheduling clocks may be simulated or replayed. The execution deadline
      // is a real cancellation boundary and must remain in the caller's future.
      deadlineAt: new Date(Date.now() + EXECUTION_DEADLINE_MS).toISOString(),
      cancellationIdentity: `cancel-${obligation.reporting_obligation_id}-${obligation.attemptCount}`,
    },
  };
}

async function readManifestRows(
  source: CreateReportingProducerOptionsV1['source'],
  obligation: ReportingLedgerObligationV1,
  manifest: ReportingSourceManifestV1,
  signal = new AbortController().signal,
  settlementGraceMilliseconds = DEFAULT_SETTLEMENT_GRACE_MS
): Promise<Record<string, unknown>[]> {
  if (manifest.objects.length > MAX_REVISION_OBJECTS) {
    throw new Error('Reporting source revision exceeds the object limit');
  }
  if (manifest.rowCount > MAX_REVISION_ROWS) throw new Error('Reporting source revision exceeds the row limit');
  const declaredBytes = manifest.objects.reduce((sum, object) => sum + object.byteCount, 0);
  if (!Number.isSafeInteger(declaredBytes) || declaredBytes > MAX_REVISION_BYTES) {
    throw new Error('Reporting source revision exceeds the byte limit');
  }
  const rows: Record<string, unknown>[] = [];
  for (const object of manifest.objects) {
    if (object.compression !== 'none') throw new Error('Reporting producer supports uncompressed source objects');
    const bytes = await settleAfterAbort(
      Promise.resolve().then(() =>
        source.read({
          objectRef: object.objectRef,
          objectGeneration: object.objectGeneration,
          sourceScope: structuredClone(obligation.sourceScope),
          account: structuredClone(obligation.account),
          delivery_config_id: obligation.delivery_config_id,
          delivery_config_version: obligation.delivery_config_version,
          report_definition_id: obligation.report_definition_id,
          reporting_obligation_id: obligation.reporting_obligation_id,
          maxBytes: object.byteCount,
          signal,
        })
      ),
      signal,
      settlementGraceMilliseconds
    );
    if (bytes.byteLength !== object.byteCount || createHash('sha256').update(bytes).digest('hex') !== object.sha256) {
      throw new Error('Reporting source object does not match its manifest binding');
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed =
      object.mediaType === 'application/json'
        ? JSON.parse(text)
        : object.mediaType === 'application/x-ndjson'
          ? text
              .split('\n')
              .filter(Boolean)
              .map(line => JSON.parse(line))
          : (() => {
              throw new Error(`Unsupported reporting object media type: ${object.mediaType}`);
            })();
    if (
      !Array.isArray(parsed) ||
      parsed.some(value => typeof value !== 'object' || value === null || Array.isArray(value))
    ) {
      throw new Error('Reporting source object must contain an array or NDJSON sequence of rows');
    }
    for (const row of parsed as Record<string, unknown>[]) rows.push(row);
  }
  if (rows.length !== manifest.rowCount) throw new Error('Reporting source row count does not match its manifest');
  return rows;
}

function settleAfterAbort<T>(operation: Promise<T>, signal: AbortSignal, graceMilliseconds: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
    };
    const onAbort = () => {
      if (timer) return;
      timer = setTimeout(() => {
        cleanup();
        reject(new Error('Reporting source did not settle after cancellation'));
      }, graceMilliseconds);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    operation.then(
      value => {
        cleanup();
        resolve(value);
      },
      error => {
        cleanup();
        reject(error);
      }
    );
  });
}

interface RevisionPublication {
  manifest: ReportingLedgerRevisionV1['manifest'];
  coverageManifest?: ReportingSourceManifestV1;
  namespace: string;
  publicationId: string;
  sourceContentFingerprint?: string;
  finality: ReportingFinalityV1;
  finalityBasis?: 'source_final' | 'contractual_cutoff';
  finalizedAt?: string;
  observedAt: string;
  dataThrough: string | null;
  dataThroughPrecision?: ReportingLedgerRevisionV1['dataThroughPrecision'];
  sourceReadCutoffAt: string;
}

function isZeroBuyOfficialObligation(obligation: ReportingLedgerObligationV1): boolean {
  return (
    obligation.requiredFinality === 'official' &&
    obligation.mediaBuyIds.length === 0 &&
    obligation.constituents.length === 0 &&
    obligation.coverage.status === 'full' &&
    obligation.coverage.mediaBuyIds.length === 0
  );
}

function zeroBuyOfficialReadyAt(obligation: ReportingLedgerObligationV1): number {
  const policy = obligation.finalityPolicy;
  if (!policy) throw new Error('Official reporting requires a pinned finality policy');
  const periodEnd = instant(obligation.period.end, 'period.end');
  if (policy.basis === 'source_final') return periodEnd;
  if (policy.basis === 'contractual_cutoff') return periodEnd + policy.durationAfterPeriodEndMilliseconds;
  throw new Error('The reporting producer supports only source_final and contractual_cutoff finality policies');
}

function buildZeroBuyOfficialRevision(
  obligation: ReportingLedgerObligationV1,
  offering: ReportingSourceOfferingV1,
  previous: readonly ReportingLedgerRevisionMetadataV1[],
  readyAt: number
): ReportingLedgerRevisionV1 {
  const policy = obligation.finalityPolicy!;
  const finalizedAt = new Date(readyAt).toISOString();
  const publicationId = `ledger-zero-buy-${digest([
    'zero-buy-official-v1',
    obligation.reporting_obligation_id,
    policy,
    finalizedAt,
  ]).slice(0, 40)}`;
  const manifestBytes = Buffer.from(
    canonicalize({
      contractVersion: REPORTING_SOURCE_CONTRACT_VERSION_V1,
      kind: 'ledger_zero_buy_official_v1',
      reportingObligationId: obligation.reporting_obligation_id,
      finalityPolicy: policy,
      finalizedAt,
    }),
    'utf8'
  );
  return buildLedgerRevision(
    obligation,
    offering,
    {
      manifest: {
        stagedCommitRef: publicationId,
        manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
        byteCount: manifestBytes.byteLength,
        encoding: 'canonical_json_utf8_v1',
        level: 'basic',
      },
      namespace: offering.publicationNamespace,
      publicationId,
      finality: 'official',
      finalityBasis: policy.basis,
      finalizedAt,
      observedAt: finalizedAt,
      dataThrough: obligation.period.end,
      dataThroughPrecision: 'exact',
      sourceReadCutoffAt: obligation.period.end,
    },
    [],
    previous
  );
}

function buildRevision(
  obligation: ReportingLedgerObligationV1,
  offering: ReportingSourceOfferingV1,
  manifestReference: ReportingLedgerRevisionV1['manifest'],
  manifest: ReportingSourceManifestV1,
  rows: Record<string, unknown>[],
  previous: readonly ReportingLedgerRevisionMetadataV1[]
): ReportingLedgerRevisionV1 {
  const finality = manifest.publication.publicationClass === 'AUTHORITATIVE' ? 'official' : 'snapshot';
  return buildLedgerRevision(
    obligation,
    offering,
    {
      manifest: manifestReference,
      coverageManifest: manifest,
      namespace: manifest.publication.namespace,
      publicationId: manifest.publication.publicationId,
      sourceContentFingerprint: manifest.publication.contentFingerprint,
      finality,
      finalityBasis: finalityBasisForManifest(manifest),
      ...(finality === 'official' ? { finalizedAt: manifest.finality.evidence.observedAt } : {}),
      observedAt: manifest.period.observedAt,
      dataThrough: manifest.period.dataThrough,
      ...(manifest.period.dataThroughPrecision === undefined
        ? {}
        : { dataThroughPrecision: manifest.period.dataThroughPrecision }),
      sourceReadCutoffAt: manifest.period.sourceReadCutoffAt,
    },
    rows,
    previous
  );
}

function buildLedgerRevision(
  obligation: ReportingLedgerObligationV1,
  offering: ReportingSourceOfferingV1,
  publication: RevisionPublication,
  rows: Record<string, unknown>[],
  previous: readonly ReportingLedgerRevisionMetadataV1[]
): ReportingLedgerRevisionV1 {
  const revisionNumber = previous.length + 1;
  const revisionId = `rrev_${digest([
    obligation.reporting_obligation_id,
    publication.namespace,
    publication.publicationId,
  ]).slice(0, 32)}`;
  const coverage = wireRevisionCoverage(obligation, publication.coverageManifest);
  const excludedBuys = new Set(coverage.not_owed_media_buy_ids);
  const excludedPackages = new Set(coverage.not_owed_package_ids);
  if (rows.some(row => excludedBuys.has(String(row.media_buy_id)) || excludedPackages.has(String(row.package_id)))) {
    throw new ReportingSourceConfigurationError('Not-owed constituents cannot have reporting rows');
  }
  const allExcluded = excludedBuys.size > 0 && excludedBuys.size === obligation.mediaBuyIds.length;
  const controlTotals = allExcluded
    ? []
    : reportingControlTotals(rows, obligation.requestedMetrics, offering.metrics, obligation.sourceSettings.currency);
  const contentBytes = Buffer.from(
    canonicalize({
      reporting_revision_id: revisionId,
      row_count: rows.length,
      control_totals: controlTotals,
      reporting_rows: rows,
    }),
    'utf8'
  );
  const sha256 = createHash('sha256').update(contentBytes).digest('hex');
  const createdAt = new Date().toISOString();
  const finality = publication.finality;
  const kind = finality;
  const wireRevision = ReportingRevisionSchema.parse({
    reporting_revision_id: revisionId,
    revision_content_sha256: sha256,
    report_definition_id: obligation.report_definition_id,
    report_definition_uri: obligation.contract.reportDefinitionUri,
    report_definition_sha256: obligation.contract.reportDefinitionSha256,
    reporting_profile: obligation.contract.reportingProfile,
    schema_version: obligation.contract.schemaVersion,
    schema_uri: obligation.contract.schemaUri,
    schema_sha256: obligation.contract.schemaSha256,
    schema_dialect: obligation.contract.schemaDialect,
    schema_ref_policy: obligation.contract.schemaRefPolicy,
    account_id: obligation.account.account_id,
    media_buy_ids: obligation.mediaBuyIds,
    coverage,
    period: {
      start: obligation.period.start,
      end: obligation.period.end,
      source_timezone: obligation.period.sourceTimezone,
    },
    finality,
    ...(finality === 'official'
      ? {
          finality_basis: publication.finalityBasis,
          finality_policy_id: obligation.finalityPolicy!.policyId,
          finalized_at: publication.finalizedAt,
        }
      : {}),
    observed_at: publication.observedAt,
    data_through: publication.dataThrough,
    data_through_precision: publication.dataThroughPrecision ?? 'exact',
    ...(previous.at(-1) ? { supersedes_reporting_revision_id: previous.at(-1)!.reporting_revision_id } : {}),
    row_count: rows.length,
    control_totals: controlTotals,
    ...(obligation.canonicalization
      ? {
          canonical_content_digest: {
            algorithm: 'sha256',
            value: canonicalRowsSha256(rows, obligation.canonicalization!.primaryKeys),
            canonicalization_id: obligation.canonicalization!.id,
            canonicalization_uri: obligation.canonicalization!.uri,
            canonicalization_sha256: obligation.canonicalization!.sha256,
          },
        }
      : {}),
    created_at: createdAt,
  }) as ReportingRevision;
  return {
    reporting_revision_id: revisionId,
    reporting_obligation_id: obligation.reporting_obligation_id,
    revisionNumber,
    finality,
    kind,
    ...(previous.at(-1) ? { supersedes_reporting_revision_id: previous.at(-1)!.reporting_revision_id } : {}),
    manifest: structuredClone(publication.manifest),
    sourcePublicationId: publication.publicationId,
    ...(publication.sourceContentFingerprint === undefined
      ? {}
      : { sourceContentFingerprint: publication.sourceContentFingerprint }),
    binding: {
      algorithm: 'rfc8785_jcs_v1',
      sha256,
      byteCount: contentBytes.byteLength,
      rowCount: rows.length,
    },
    rows: structuredClone(rows),
    observedAt: publication.observedAt,
    dataThrough: publication.dataThrough,
    ...(publication.dataThroughPrecision === undefined
      ? {}
      : { dataThroughPrecision: publication.dataThroughPrecision }),
    sourceReadCutoffAt: publication.sourceReadCutoffAt,
    createdAt: (wireRevision as unknown as { created_at: string }).created_at,
    wireRevision,
  };
}

function finalityBasisForManifest(manifest: ReportingSourceManifestV1): 'source_final' | 'contractual_cutoff' {
  return manifest.finality.evidence.basis === 'elapsed_settlement_window' ? 'contractual_cutoff' : 'source_final';
}

function validateManifestFinalityForObligation(
  obligation: ReportingLedgerObligationV1,
  manifest: ReportingSourceManifestV1
): void {
  if (manifest.publication.publicationClass !== 'AUTHORITATIVE') return;
  const finalityBasis = finalityBasisForManifest(manifest);
  if (obligation.finalityPolicy?.basis !== finalityBasis) {
    throw new Error('Authoritative source evidence does not match the pinned finality policy');
  }
  if (
    obligation.finalityPolicy.basis === 'source_final' &&
    manifest.finality.evidence.evidenceRef !== obligation.finalityPolicy.sourceSignal
  ) {
    throw new Error('Source-final evidence does not match the pinned source signal');
  }
  const finalizedAt = Date.parse(manifest.finality.evidence.observedAt);
  if (finalizedAt > Date.now()) throw new Error('Authoritative source evidence is future-dated');
  if (finalityBasis === 'source_final' && finalizedAt < Date.parse(obligation.period.end)) {
    throw new Error('Source-final evidence predates the reporting period close');
  }
  if (
    obligation.finalityPolicy.basis === 'contractual_cutoff' &&
    finalizedAt < Date.parse(obligation.period.end) + obligation.finalityPolicy.durationAfterPeriodEndMilliseconds
  ) {
    throw new Error('Authoritative source evidence predates the pinned contractual cutoff');
  }
}

/**
 * SHA-256 of the RFC 8785 JCS serialization of an adjustment with
 * `canonical_adjustment_sha256` omitted, per RC3 `core/reporting-adjustment`.
 *
 * Exported so the durable store can recognise a pre-upgrade adjustment row that
 * predates the digest and replay it without a false immutability conflict.
 */
export function reportingCanonicalAdjustmentSha256V1(wireAdjustmentWithoutDigest: unknown): string {
  return createHash('sha256').update(canonicalize(wireAdjustmentWithoutDigest), 'utf8').digest('hex');
}

function buildMediaBuyDeltas(
  obligation: ReportingLedgerObligationV1,
  official: ReportingLedgerRevisionMetadataV1,
  priorRows: readonly Record<string, unknown>[],
  correctedRows: readonly Record<string, unknown>[],
  aggregateDeltas: readonly ReportingControlTotal[]
): ReportingMediaBuyDelta[] {
  const packageQualified = obligation.requestedDimensions.includes('package_id');
  const allowedBuys = new Set(official.wireRevision.media_buy_ids);
  const groups = (rows: readonly Record<string, unknown>[]) => {
    const grouped = new Map<string, { mediaBuyId: string; packageId?: string; rows: Record<string, unknown>[] }>();
    for (const row of rows) {
      const mediaBuyId = row.media_buy_id;
      const packageId = packageQualified ? row.package_id : undefined;
      if (
        typeof mediaBuyId !== 'string' ||
        !allowedBuys.has(mediaBuyId) ||
        (packageQualified && typeof packageId !== 'string')
      ) {
        throw new Error('Reporting correction row is outside the official media-buy scope');
      }
      const key = JSON.stringify([mediaBuyId, packageId ?? null]);
      const group = grouped.get(key) ?? {
        mediaBuyId,
        ...(typeof packageId === 'string' ? { packageId } : {}),
        rows: [],
      };
      group.rows.push(row);
      grouped.set(key, group);
    }
    return grouped;
  };
  const before = groups(priorRows);
  const after = groups(correctedRows);
  const deltas: ReportingMediaBuyDelta[] = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const earlier = before.get(key);
    const later = after.get(key);
    const earlierRows = earlier?.rows ?? [];
    const laterRows = later?.rows ?? [];
    const earlierTotals = new Map(
      reportingControlTotals(earlierRows, obligation.requestedMetrics).map(total => [total.name, total])
    );
    const laterTotals = new Map(
      reportingControlTotals(laterRows, obligation.requestedMetrics).map(total => [total.name, total])
    );
    const controlTotalDeltas = aggregateDeltas
      .map(total => {
        const prior =
          total.name === 'row_count' ? String(earlierRows.length) : (earlierTotals.get(total.name)?.value ?? '0');
        const current =
          total.name === 'row_count' ? String(laterRows.length) : (laterTotals.get(total.name)?.value ?? '0');
        return { ...total, value: subtractDecimal(current, prior) };
      })
      .filter(total => parseDecimal(total.value).coefficient !== 0n);
    if (controlTotalDeltas.length === 0) continue;
    const group = later ?? earlier!;
    deltas.push({
      media_buy_id: group.mediaBuyId,
      ...(group.packageId === undefined ? {} : { package_id: group.packageId }),
      control_total_deltas: controlTotalDeltas,
    });
  }
  return deltas.sort(
    (left, right) =>
      left.media_buy_id.localeCompare(right.media_buy_id) ||
      (left.package_id ?? '').localeCompare(right.package_id ?? '')
  );
}

function canonicalRowsSha256(rows: readonly Record<string, unknown>[], primaryKeys: readonly string[]): string {
  const encoded = rows.map(row => {
    const keyValues = primaryKeys.map(key => {
      const value = row[key];
      if (
        value === undefined ||
        value === null ||
        (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean')
      ) {
        throw new Error(`Reporting row primary key ${key} must be a present scalar`);
      }
      return value;
    });
    return { key: Buffer.from(canonicalize(keyValues)), row: canonicalize(row) };
  });
  encoded.sort((left, right) => Buffer.compare(left.key, right.key));
  for (let index = 1; index < encoded.length; index += 1) {
    if (Buffer.compare(encoded[index - 1]!.key, encoded[index]!.key) === 0) {
      throw new Error('Reporting rows contain duplicate primary-key tuples');
    }
  }
  const bytes = Buffer.from(`[${encoded.map(item => item.row).join(',')}]`, 'utf8');
  return createHash('sha256').update(bytes).digest('hex');
}

function buildAdjustment(
  obligation: ReportingLedgerObligationV1,
  offering: ReportingSourceOfferingV1,
  official: ReportingLedgerRevisionMetadataV1,
  manifestReference: ReportingLedgerAdjustmentV1['manifest'],
  manifest: ReportingSourceManifestV1,
  rows: Record<string, unknown>[],
  previous: readonly ReportingLedgerAdjustmentMetadataV1[],
  priorRows: readonly Record<string, unknown>[] | undefined
): ReportingLedgerAdjustmentV1 {
  if (obligation.feedPurpose === 'billing') {
    canonicalRowsSha256(rows, obligation.canonicalization!.primaryKeys);
  }
  const adjustmentNumber = previous.length + 1;
  const adjustmentId = `radj_${digest([
    obligation.reporting_obligation_id,
    adjustmentNumber,
    manifest.publication.contentFingerprint,
  ]).slice(0, 32)}`;
  const bytes = Buffer.from(canonicalize(rows), 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const officialFinalizedAt = instant(official.wireRevision.finalized_at!, 'official.finalized_at');
  const correctionObservedAt = instant(manifest.period.observedAt, 'manifest.period.observedAt');
  if (correctionObservedAt < officialFinalizedAt) {
    throw new Error('Reporting correction observation predates the official finalization');
  }
  const createdAtValue = new Date();
  if (createdAtValue.getTime() < correctionObservedAt) {
    throw new Error('Reporting correction creation predates its source observation');
  }
  const createdAt = createdAtValue.toISOString();
  const correctedTotals = reportingControlTotals(
    rows,
    obligation.requestedMetrics,
    offering.metrics,
    obligation.sourceSettings.currency
  );
  const effectiveTotals = effectiveControlTotals(official, previous);
  const controlTotalDeltas: ReportingControlTotal[] = correctedTotals.flatMap((total): ReportingControlTotal[] => {
    if (total.name === 'row_count') return [];
    const prior = effectiveTotals.get(total.name);
    return prior
      ? [
          {
            name: total.name,
            value: subtractDecimal(total.value, prior.value),
            value_type: total.value_type === 'decimal' || prior.value_type === 'decimal' ? 'decimal' : 'integer',
            ...(prior.unit !== undefined ? { unit: prior.unit } : {}),
          },
        ]
      : [];
  });
  const aggregateDeltas: ReportingControlTotal[] = [
    {
      name: 'row_count',
      value: String(rows.length - effectiveRowCount(official.binding.rowCount, previous)),
      value_type: 'integer',
    },
    ...controlTotalDeltas,
  ];
  const mediaBuyDeltas = priorRows
    ? buildMediaBuyDeltas(obligation, official, priorRows, rows, aggregateDeltas)
    : undefined;
  const wireAdjustmentWithoutDigest = {
    reporting_adjustment_id: adjustmentId,
    adjusts_reporting_revision_id: official.reporting_revision_id,
    reason_code: 'source_correction' as const,
    accounting_period: { start: obligation.period.start, end: obligation.period.end },
    control_total_deltas: aggregateDeltas,
    ...(mediaBuyDeltas?.length ? { media_buy_deltas: mediaBuyDeltas } : {}),
    correction_observed_at: manifest.period.observedAt,
    created_at: createdAt,
  };
  if (!validReportingMediaBuyDeltas(wireAdjustmentWithoutDigest as ReportingAdjustment, official.wireRevision)) {
    throw new Error('Reporting correction media-buy deltas do not match the aggregate');
  }
  return {
    reporting_adjustment_id: adjustmentId,
    reporting_obligation_id: obligation.reporting_obligation_id,
    adjusts_reporting_revision_id: official.reporting_revision_id,
    adjustmentNumber,
    manifest: structuredClone(manifestReference),
    sourcePublicationId: manifest.publication.publicationId,
    sourceContentFingerprint: manifest.publication.contentFingerprint,
    binding: { algorithm: 'rfc8785_jcs_v1', sha256, byteCount: bytes.byteLength, rowCount: rows.length },
    rows: structuredClone(rows),
    observedAt: manifest.period.observedAt,
    dataThrough: manifest.period.dataThrough,
    sourceReadCutoffAt: manifest.period.sourceReadCutoffAt,
    createdAt,
    // `canonical_adjustment_sha256` is optional in RC3 and exists so Reconciled
    // Billing consumers can recompute the digest before accepting or rejecting
    // an adjustment. Emitting it unconditionally changed the wire content — and
    // therefore `adjustmentIdentityFingerprint` — for every Core adopter,
    // including delivery-only feeds that never read it. Gate it on the same
    // pinned canonicalization contract that gates the revision's
    // `canonical_content_digest`, so obligations without one keep byte-identical
    // output across the upgrade.
    wireAdjustment: ReportingAdjustmentSchema.parse({
      ...wireAdjustmentWithoutDigest,
      ...(obligation.canonicalization
        ? { canonical_adjustment_sha256: reportingCanonicalAdjustmentSha256V1(wireAdjustmentWithoutDigest) }
        : {}),
    }) as unknown as ReportingAdjustment,
  };
}

type Decimal = { coefficient: bigint; scale: number };

function reportingControlTotals(
  rows: readonly Record<string, unknown>[],
  metrics: readonly string[],
  declarations: ReportingSourceOfferingV1['metrics'],
  currency: string
): ReportingControlTotal[] {
  const metricUnits = new Map(declarations.map(metric => [metric.name, metric.unit]));
  return [...new Set(metrics)].sort().flatMap(name => {
    let sum: Decimal = { coefficient: 0n, scale: 0 };
    let valueType: 'integer' | 'decimal' = 'integer';
    for (const row of rows) {
      const totals = isRecord(row.totals) ? row.totals : undefined;
      const raw = row[name] ?? totals?.[name];
      if ((typeof raw !== 'string' && typeof raw !== 'number') || !isCanonicalDecimal(raw)) return [];
      const parsed = parseDecimal(raw);
      if (parsed.scale > 0) valueType = 'decimal';
      sum = addDecimal(sum, parsed);
    }
    return [
      {
        name,
        value: formatDecimal(sum),
        value_type: valueType,
        ...(metricUnits.get(name) === 'currency' || metricUnits.get(name) === currency ? { unit: currency } : {}),
      } as ReportingControlTotal,
    ];
  });
}

function isCanonicalDecimal(value: string | number): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  return /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value);
}

function parseDecimal(value: string | number): Decimal {
  const text = typeof value === 'number' ? numberToDecimalString(value) : value;
  const negative = text.startsWith('-');
  const unsigned = negative ? text.slice(1) : text;
  const [integer, fraction = ''] = unsigned.split('.');
  const coefficient = BigInt(`${integer}${fraction}` || '0') * (negative ? -1n : 1n);
  return { coefficient, scale: fraction.length };
}

function numberToDecimalString(value: number): string {
  if (!Number.isFinite(value)) throw new TypeError('Reporting metric must be finite');
  if (Object.is(value, -0)) return '0';
  const rendered = String(value);
  if (!/[eE]/.test(rendered)) return rendered;
  const negative = rendered.startsWith('-');
  const unsigned = negative ? rendered.slice(1) : rendered;
  const [mantissa, exponentText] = unsigned.toLowerCase().split('e');
  const exponent = Number(exponentText);
  const [integer, fraction = ''] = mantissa!.split('.');
  const digits = `${integer}${fraction}`;
  const decimalPosition = integer!.length + exponent;
  const expanded =
    decimalPosition <= 0
      ? `0.${'0'.repeat(-decimalPosition)}${digits}`
      : decimalPosition >= digits.length
        ? `${digits}${'0'.repeat(decimalPosition - digits.length)}`
        : `${digits.slice(0, decimalPosition)}.${digits.slice(decimalPosition)}`;
  return `${negative ? '-' : ''}${expanded}`;
}

function addDecimal(left: Decimal, right: Decimal): Decimal {
  const scale = Math.max(left.scale, right.scale);
  return {
    coefficient:
      left.coefficient * 10n ** BigInt(scale - left.scale) + right.coefficient * 10n ** BigInt(scale - right.scale),
    scale,
  };
}

function formatDecimal(value: Decimal): string {
  const negative = value.coefficient < 0n;
  const digits = (negative ? -value.coefficient : value.coefficient).toString().padStart(value.scale + 1, '0');
  const integer = value.scale ? digits.slice(0, -value.scale) : digits;
  const untrimmedFraction = value.scale ? digits.slice(-value.scale) : '';
  let fractionEnd = untrimmedFraction.length;
  while (fractionEnd > 0 && untrimmedFraction.charCodeAt(fractionEnd - 1) === 0x30) {
    fractionEnd -= 1;
  }
  const fraction = untrimmedFraction.slice(0, fractionEnd);
  const rendered = fraction ? `${integer}.${fraction}` : integer;
  return `${negative && rendered !== '0' ? '-' : ''}${rendered}`;
}

function subtractDecimal(left: string, right: string): string {
  const parsedRight = parseDecimal(right);
  return formatDecimal(addDecimal(parseDecimal(left), { ...parsedRight, coefficient: -parsedRight.coefficient }));
}

function effectiveControlTotals(
  official: ReportingLedgerRevisionMetadataV1,
  adjustments: readonly ReportingLedgerAdjustmentMetadataV1[]
): Map<string, ReportingControlTotal> {
  const totals = new Map(official.wireRevision.control_totals.map(value => [value.name, { ...value }]));
  for (const adjustment of adjustments) {
    for (const delta of adjustment.wireAdjustment.control_total_deltas) {
      if (delta.name === 'row_count') continue;
      const prior = totals.get(delta.name);
      if (!prior) continue;
      totals.set(delta.name, {
        ...prior,
        value: formatDecimal(addDecimal(parseDecimal(prior.value), parseDecimal(delta.value))),
        value_type: prior.value_type === 'decimal' || delta.value_type === 'decimal' ? 'decimal' : 'integer',
      });
    }
  }
  return totals;
}

function effectiveRowCount(
  officialRowCount: number,
  adjustments: readonly ReportingLedgerAdjustmentMetadataV1[]
): number {
  return adjustments.reduce((count, adjustment) => {
    const delta = adjustment.wireAdjustment.control_total_deltas.find(value => value.name === 'row_count');
    return count + (delta ? Number(delta.value) : 0);
  }, officialRowCount);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertPublicationProgress(
  previous:
    | Pick<
        ReportingLedgerRevisionMetadataV1,
        'sourcePublicationId' | 'observedAt' | 'dataThrough' | 'sourceReadCutoffAt'
      >
    | undefined,
  manifest: ReportingSourceManifestV1
): void {
  if (!previous) return;
  if (previous.sourcePublicationId === manifest.publication.publicationId) {
    throw new Error('Reporting source replay cannot be committed as a new publication');
  }
  if (Date.parse(manifest.period.observedAt) < Date.parse(previous.observedAt)) {
    throw new Error('Reporting source observedAt cannot regress');
  }
  if (
    previous.dataThrough !== null &&
    (manifest.period.dataThrough === null || Date.parse(manifest.period.dataThrough) < Date.parse(previous.dataThrough))
  ) {
    throw new Error('Reporting source dataThrough cannot regress');
  }
  if (Date.parse(manifest.period.sourceReadCutoffAt) < Date.parse(previous.sourceReadCutoffAt)) {
    throw new Error('Reporting source read cutoff cannot regress');
  }
}

function sameSourcePublication(
  previous: Pick<ReportingLedgerRevisionMetadataV1, 'sourcePublicationId' | 'sourceContentFingerprint'> | undefined,
  manifest: ReportingSourceManifestV1
): boolean {
  if (previous?.sourcePublicationId !== manifest.publication.publicationId) return false;
  if (
    previous.sourceContentFingerprint !== undefined &&
    previous.sourceContentFingerprint !== manifest.publication.contentFingerprint
  ) {
    throw new Error('Reporting source publication identity changed content');
  }
  return true;
}

function latestSourceRead(
  recorded: ReportingLedgerObligationV1['lastSourceRead'],
  committed: ReportingLedgerRevisionMetadataV1 | ReportingLedgerAdjustmentMetadataV1 | undefined,
  recoveredCommittedRead: boolean
):
  | ReportingLedgerObligationV1['lastSourceRead']
  | ReportingLedgerRevisionMetadataV1
  | ReportingLedgerAdjustmentMetadataV1
  | undefined {
  if (!recorded) return committed;
  if (!committed) return recorded;
  if (recoveredCommittedRead) return committed;
  const observedDifference =
    instant(committed.observedAt, 'committed.observedAt') - instant(recorded.observedAt, 'recorded.observedAt');
  if (observedDifference !== 0) return observedDifference > 0 ? committed : recorded;
  return instant(committed.sourceReadCutoffAt, 'committed.sourceReadCutoffAt') >
    instant(recorded.sourceReadCutoffAt, 'recorded.sourceReadCutoffAt')
    ? committed
    : recorded;
}

function nextPublicationAt(obligation: ReportingLedgerObligationV1, completed: number): string | undefined {
  // The first publication occurs at expectedAt. Subsequent declared offsets
  // are relative to period end and remain immutable with the obligation.
  const base = instant(obligation.period.end, 'period.end');
  const next = obligation.publicationOffsets[completed - 1];
  return next === undefined ? undefined : new Date(base + next).toISOString();
}

function wireCoverage(obligation: ReportingLedgerObligationV1) {
  return {
    status: obligation.coverage.status,
    evaluated_at: obligation.coverage.evaluatedAt,
    media_buy_ids: obligation.coverage.mediaBuyIds,
    fully_covered_media_buy_ids: obligation.coverage.fullyCoveredMediaBuyIds,
    partially_covered_media_buy_ids: obligation.coverage.partiallyCoveredMediaBuyIds,
    unsupported_media_buy_ids: obligation.coverage.unsupportedMediaBuyIds,
    unknown_media_buy_ids: obligation.coverage.unknownMediaBuyIds,
    package_ids: obligation.coverage.packageIds ?? [],
    covered_package_ids: obligation.coverage.coveredPackageIds ?? [],
    unsupported_package_ids: obligation.coverage.unsupportedPackageIds ?? [],
    unknown_package_ids: obligation.coverage.unknownPackageIds ?? [],
    limitations: [],
  };
}

function wireRevisionCoverage(
  obligation: ReportingLedgerObligationV1,
  manifest: ReportingSourceManifestV1 | undefined
): ReturnType<typeof wireCoverage> & { not_owed_media_buy_ids?: string[]; not_owed_package_ids?: string[] } {
  const frozen = wireCoverage(obligation);
  if (!manifest) return frozen;
  const statusByConstituent = new Map(manifest.coverage.constituents.map(item => [item.constituentId, item.status]));
  const mediaBuyByPackageConstituent = new Map(
    (obligation.packageBindings ?? []).map(item => [item.constituentId, item.mediaBuyId])
  );
  const mediaBuyFor = (constituent: ReportingLedgerObligationV1['constituents'][number]) =>
    constituent.mediaBuyId ?? mediaBuyByPackageConstituent.get(constituent.constituentId);
  const notOwedBuys = obligation.mediaBuyIds.filter(mediaBuyId => {
    const constituents = obligation.constituents.filter(item => mediaBuyFor(item) === mediaBuyId);
    return (
      constituents.length > 0 && constituents.every(item => statusByConstituent.get(item.constituentId) === 'not_owed')
    );
  });
  const notOwedPackages = (obligation.coverage.packageIds ?? []).filter(packageId => {
    const constituents = obligation.constituents.filter(item => item.packageId === packageId);
    return (
      constituents.length > 0 && constituents.every(item => statusByConstituent.get(item.constituentId) === 'not_owed')
    );
  });
  if (notOwedBuys.length === 0 && notOwedPackages.length === 0) return frozen;
  if (notOwedPackages.length && !obligation.requestedDimensions.includes('package_id')) {
    throw new ReportingSourceConfigurationError('Not-owed packages require package_id in the report dimensions');
  }
  if (
    obligation.constituents.some(
      item =>
        item.packageId && notOwedBuys.includes(mediaBuyFor(item) ?? '') && !notOwedPackages.includes(item.packageId)
    )
  ) {
    throw new ReportingSourceConfigurationError('All frozen packages of a not-owed buy must be not owed');
  }
  return {
    ...frozen,
    evaluated_at: manifest.period.observedAt,
    fully_covered_media_buy_ids: frozen.fully_covered_media_buy_ids.filter(id => !notOwedBuys.includes(id)),
    covered_package_ids: frozen.covered_package_ids.filter(id => !notOwedPackages.includes(id)),
    ...(notOwedBuys.length > 0 ? { not_owed_media_buy_ids: notOwedBuys } : {}),
    ...(notOwedPackages.length > 0 ? { not_owed_package_ids: notOwedPackages } : {}),
  };
}

function requiredOffering(
  offerings: ReadonlyMap<string, ReportingSourceOfferingV1>,
  offeringId: string
): ReportingSourceOfferingV1 {
  const offering = offerings.get(offeringId);
  if (!offering) throw new ReportingSourceConfigurationError(`Unknown reporting source offering: ${offeringId}`);
  return offering;
}

/**
 * A configuration named a reserved capability this seller does not implement.
 *
 * Extends `AdcpError` deliberately. `createAdcpServer` dispatches on
 * `instanceof AdcpError` and projects every other throw to
 * `SERVICE_UNAVAILABLE`, whose recovery is `transient` — so a plain `Error`
 * subclass carrying an ad-hoc `code` would tell the buyer to **retry the same
 * unsupported request**, which is the opposite of what this refusal means and
 * exactly the outcome the reservation exists to prevent.
 */
export class UnsupportedReportingFeatureError extends AdcpError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('UNSUPPORTED_FEATURE', {
      recovery: 'terminal',
      message,
      field: 'reporting_delivery_configs',
      suggestion:
        'Remove authoritative_party or set it to "seller". No AdCP 3.2 seller implements a buyer-deposited billing revision task.',
      ...(details ? { details } : {}),
    });
  }
}

/**
 * Reject a reserved `authoritative_party` before a configuration generation can
 * become ready.
 *
 * `authoritative_party: 'consumer'` is reserved for a buyer-deposited billing
 * revision task that no released AdCP version defines. The wire schema keeps
 * the value parseable precisely so a seller can answer `UNSUPPORTED_FEATURE`
 * instead of a parse error — which means the refusal has to live in seller
 * code. Coercing to `'seller'` would silently install a different contract than
 * the buyer asked for, and relaxing the billing implication for that value
 * would let a buyer-authoritative billing feed through with no consumer receipt
 * and no delivery method.
 *
 * Call this from a `sync_accounts` handler on each requested
 * `reporting_delivery_configs[].configuration` as well; `installConfiguration`
 * applies it to the SDK's own install path.
 *
 * @see https://github.com/adcontextprotocol/adcp/issues/7440
 */
export function assertSupportedReportingAuthoritativeParty(configuration: {
  delivery_config_id?: string;
  authoritative_party?: unknown;
  authoritativeParty?: unknown;
}): void {
  // Reject a wrong-shaped argument rather than passing. Every field here is
  // optional, so the realistic mistakes — handing over the enclosing
  // `reporting_delivery_configs[i]` instead of its `.configuration`, or the
  // whole array — would otherwise no-op, and a gate that cannot distinguish
  // "checked and fine" from "checked nothing" is not a gate.
  if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)) {
    throw new TypeError(
      'assertSupportedReportingAuthoritativeParty expects one reporting delivery configuration object'
    );
  }
  // `null` is not absence: an explicit null must not coerce to seller.
  const requested =
    'authoritative_party' in configuration ? configuration.authoritative_party : configuration.authoritativeParty;
  if (requested === undefined || requested === 'seller') return;
  throw new UnsupportedReportingFeatureError(
    'Reporting delivery configuration requests an authoritative_party this seller does not implement. ' +
      'See https://github.com/adcontextprotocol/adcp/issues/7440.',
    {
      // Structured and bounded rather than interpolated: both values are
      // buyer-supplied, so a raw splice into the message would let a caller
      // forge log records with newlines or blow up a log line with a 1 MB value.
      requested_authoritative_party: boundedDiagnostic(requested),
      ...(typeof configuration.delivery_config_id === 'string'
        ? { delivery_config_id: boundedDiagnostic(configuration.delivery_config_id) }
        : {}),
    }
  );
}

/** Bound and flatten a buyer-supplied value before it reaches a log or a wire detail. */
function boundedDiagnostic(value: unknown): string {
  return String(value)
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 64);
}

const OFFSET_HORIZON_MILLISECONDS = 400 * DAY_MILLISECONDS;
/** Bounds the probe; a century of 10-day samples is a few milliseconds. */
const MAX_OFFSET_SCAN_MILLISECONDS = 100 * 365 * DAY_MILLISECONDS;

/** Unparseable is simply "does not describe": a calendar duration such as P1M
 * has no fixed millisecond width, so it can never match these boundaries. */
function identityDurationMilliseconds(value: string): number | undefined {
  try {
    return reportingIsoDurationMillisecondsV1(value);
  } catch {
    return undefined;
  }
}

/**
 * The echoed schedule identity is a public producer input, and the status
 * projection emits it verbatim as the installed schedule. Unvalidated, a
 * caller could install `periodDuration: 'P1M'` over daily millisecond
 * boundaries and have the ledger advertise a monthly schedule it never runs.
 */
function assertScheduleIdentityMatchesBoundaries(
  schedule: ReportingLedgerConfigurationV1['schedule'],
  sourceTimezone: string,
  now: number
): void {
  if (schedule.periodDuration !== undefined) {
    if (identityDurationMilliseconds(schedule.periodDuration) !== schedule.periodMilliseconds) {
      throw new Error('Reporting periodDuration does not describe the configured period boundaries');
    }
  }
  if (schedule.deliverySlaDuration !== undefined) {
    // `expected_at` is period end plus this duration for every finality.
    if (identityDurationMilliseconds(schedule.deliverySlaDuration) !== schedule.deliverySlaMilliseconds) {
      throw new Error('Reporting deliverySlaDuration does not describe the offset its obligations expect');
    }
  }
  if (schedule.alignment === undefined) {
    if (schedule.periodTimezone !== undefined) {
      throw new Error('Reporting periodTimezone requires an explicit schedule alignment');
    }
    return;
  }
  if (!['utc', 'account_timezone', 'source_timezone', 'billing_cycle'].includes(schedule.alignment)) {
    throw new Error('Reporting schedule alignment is not a recognized value');
  }
  // reporting-schedule.json: billing_cycle and source_timezone carry a period
  // timezone; utc and account_timezone forbid one.
  const carriesTimezone = schedule.alignment === 'billing_cycle' || schedule.alignment === 'source_timezone';
  if (!carriesTimezone && schedule.periodTimezone !== undefined) {
    throw new Error(`Reporting ${schedule.alignment} alignment must not declare a period timezone`);
  }
  if (carriesTimezone && schedule.periodTimezone !== undefined && schedule.periodTimezone !== sourceTimezone) {
    throw new Error('Reporting periodTimezone does not match the configured source timezone');
  }
  // Only billing_cycle carries its anchor on the wire. Every other alignment
  // has consumers derive boundaries from the normative origin in
  // reporting-schedule.json, so an anchor off that grid makes the producer run
  // one set of periods while buyers compute another — a daily 06:00 anchor is
  // published as a plain `utc` schedule and read as 00:00 boundaries.
  if (schedule.alignment === 'billing_cycle') return;
  if (schedule.alignment === 'account_timezone') {
    throw new Error('Reporting account_timezone alignment is not schedulable by this ledger');
  }
  if (isReportingCalendarDay(schedule, sourceTimezone)) {
    reportingCalendarDaySchedule(schedule, sourceTimezone);
    return;
  }
  const anchorMs = instant(schedule.anchor, 'schedule.anchor');
  if (isReportingLocalSubday(schedule, sourceTimezone)) {
    assertReportingLocalSubdaySchedule(schedule, sourceTimezone);
    return;
  }
  if (schedule.alignment === 'utc' && isElapsedSubdaySchedule(schedule)) {
    assertReportingUtcAlignedSourceTimezone(sourceTimezone, now);
  }
  const originMs = reportingScheduleOriginV1(schedule.alignment, sourceTimezone);
  const offset = anchorMs - originMs;
  const phase = ((offset % schedule.periodMilliseconds) + schedule.periodMilliseconds) % schedule.periodMilliseconds;
  if (phase !== 0) {
    throw new Error(
      `Reporting ${schedule.alignment} anchor is not on a period boundary derived from its protocol origin`
    );
  }
  if (isElapsedSubdaySchedule(schedule)) return;
  // Boundaries here advance by fixed milliseconds, while the spec advances
  // calendar durations through local civil time. They agree only while the
  // zone holds one offset: a P1D America/New_York generation anchored at
  // 05:00Z keeps computing 05:00Z after the spring transition, where civil
  // time says 04:00Z.
  // Span both today and the anchor, whichever comes first, through the horizon
  // beyond the later of them. Starting at the anchor collapsed the scan to a
  // zero-width window for any anchor past `now + horizon`, so a future-dated
  // DST generation was accepted without ever being probed.
  // Default ownership begins at `max(anchor, installedAt)`; explicit history
  // is validated separately. Earlier unowned history must not refuse a configuration. A
  // scan starting at the anchor rejected the protocol's own 1970 origin for
  // any zone that ran DST decades ago — Asia/Shanghai, Asia/Seoul — while the
  // identical schedule at a recent anchor was accepted. Scan the operational
  // window instead, anchored forward for a future-dated generation so it is
  // still probed.
  const scanStartMs = Math.max(Math.min(anchorMs, now), now - OFFSET_HORIZON_MILLISECONDS);
  const scanEndMs = Math.max(anchorMs, now) + OFFSET_HORIZON_MILLISECONDS;
  if (scanEndMs - scanStartMs > MAX_OFFSET_SCAN_MILLISECONDS) {
    throw new Error('Reporting configuration anchor is too far from the operational horizon to verify its timezone');
  }
  if (reportingUtcOffsetChangesV1(sourceTimezone, scanStartMs, scanEndMs)) {
    throw new Error('Reporting source timezone changes its UTC offset; fixed-length periods cannot express its days');
  }
}

function isElapsedSubdaySchedule(schedule: ReportingLedgerConfigurationV1['schedule']): boolean {
  return (
    schedule.periodMilliseconds < DAY_MILLISECONDS &&
    (schedule.periodDuration === undefined || /^PT/.test(schedule.periodDuration))
  );
}

function validateConfigurationAgainstOffering(
  configuration: Omit<ReportingLedgerConfigurationV1, 'configurationId' | 'installedAt' | 'semanticFingerprint'>,
  offering: ReportingSourceOfferingV1,
  ownership: 'grid' | 'owed_set' = 'grid',
  now = Date.now()
): void {
  // Refuse the reserved capability before any other validation so the buyer
  // gets UNSUPPORTED_FEATURE rather than an incidental complaint about a
  // field it would have had to change anyway.
  assertSupportedReportingAuthoritativeParty(configuration);
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: configuration.sourceTimezone }).format();
  } catch {
    throw new Error('Reporting configuration requires a valid IANA source timezone');
  }
  if (offering.sourceTimezone.ianaTimezone && offering.sourceTimezone.ianaTimezone !== configuration.sourceTimezone) {
    throw new Error('Reporting configuration source timezone does not match its offering');
  }
  if (canonicalize(configuration.contract) !== canonicalize(offering.contract)) {
    throw new Error('Reporting configuration contract does not match its offering');
  }
  if (configuration.requiredFinality === 'official' && offering.publicationClass !== 'AUTHORITATIVE') {
    throw new Error('Official reporting requires an authoritative offering');
  }
  if (offering.publicationClass === 'AUTHORITATIVE' && configuration.requiredFinality !== 'official') {
    throw new Error('Authoritative source offerings require official ledger finality');
  }
  if (ownership === 'owed_set') {
    // An owed set takes every period from the engine, so its schedule is the offering's
    // published identity (echoed on the wire), never a grid this ledger generates. Calendar
    // periods (P1M, account_timezone, billing_cycle) are representable here.
    nonnegativeInteger(configuration.schedule.periodMilliseconds, 'periodMilliseconds');
    if (
      typeof configuration.schedule.periodDuration !== 'string' ||
      configuration.schedule.alignment === undefined ||
      !['utc', 'account_timezone', 'source_timezone', 'billing_cycle'].includes(configuration.schedule.alignment)
    ) {
      throw new Error('Subscription generations require the offering schedule identity');
    }
  } else {
    positiveInteger(configuration.schedule.periodMilliseconds, 'periodMilliseconds');
    if (configuration.schedule.periodMilliseconds % 1_000 !== 0) {
      throw new Error('Reporting period must be representable as whole ISO 8601 seconds');
    }
    const minimumWindow = reportingIsoDurationMillisecondsV1(offering.windowing.minimumWindow);
    const maximumWindow = reportingIsoDurationMillisecondsV1(offering.windowing.maximumWindow);
    if (
      configuration.schedule.periodMilliseconds < minimumWindow ||
      configuration.schedule.periodMilliseconds > maximumWindow
    ) {
      throw new Error('Reporting period is outside its offering window bounds');
    }
  }
  nonnegativeInteger(configuration.schedule.deliverySlaMilliseconds, 'deliverySlaMilliseconds');
  if (configuration.schedule.deliverySlaMilliseconds % 1_000 !== 0) {
    throw new Error('Reporting delivery SLA must be representable as whole ISO 8601 seconds');
  }
  positiveInteger(configuration.schedule.recoveryWindowMilliseconds, 'recoveryWindowMilliseconds');
  if (configuration.schedule.officialAfterMilliseconds !== undefined) {
    nonnegativeInteger(configuration.schedule.officialAfterMilliseconds, 'officialAfterMilliseconds');
    if (configuration.schedule.officialAfterMilliseconds % 1_000 !== 0) {
      throw new Error('Reporting official deadline must be representable as whole ISO 8601 seconds');
    }
  }
  for (const offset of configuration.schedule.restatementMilliseconds ?? []) {
    nonnegativeInteger(offset, 'restatementMilliseconds');
  }
  if (ownership === 'owed_set') {
    if (
      configuration.schedule.deliverySlaDuration !== undefined &&
      identityDurationMilliseconds(configuration.schedule.deliverySlaDuration) !==
        configuration.schedule.deliverySlaMilliseconds
    ) {
      throw new Error('Reporting deliverySlaDuration does not describe the offset its obligations expect');
    }
    instant(configuration.schedule.anchor, 'schedule.anchor');
  } else {
    assertScheduleIdentityMatchesBoundaries(configuration.schedule, configuration.sourceTimezone, now);
    if (isReportingCalendarDay(configuration.schedule, configuration.sourceTimezone)) {
      assertReportingCalendarDaySource(configuration.schedule, configuration.sourceTimezone, offering, now);
    }
    const anchor = instant(configuration.schedule.anchor, 'schedule.anchor');
    if (configuration.supersededAt && instant(configuration.supersededAt, 'supersededAt') <= anchor) {
      throw new Error('Reporting configuration supersession must follow its schedule anchor');
    }
  }
  if (configuration.requiredFinality === 'official') {
    if (!configuration.finalityPolicy || !/^[A-Za-z0-9_.:-]{1,255}$/.test(configuration.finalityPolicy.policyId)) {
      throw new Error('Official reporting requires a pinned finality policy');
    }
    if (
      configuration.finalityPolicy.basis !== 'source_final' &&
      configuration.finalityPolicy.basis !== 'contractual_cutoff'
    ) {
      throw new Error('The reporting producer supports only source_final and contractual_cutoff finality policies');
    }
    if (
      configuration.finalityPolicy.basis === 'source_final' &&
      (!configuration.finalityPolicy.sourceSignal.trim() || configuration.finalityPolicy.sourceSignal.length > 512)
    ) {
      throw new Error('Source-final reporting requires a named source signal');
    }
    if (configuration.finalityPolicy.basis === 'contractual_cutoff') {
      nonnegativeInteger(
        configuration.finalityPolicy.durationAfterPeriodEndMilliseconds,
        'durationAfterPeriodEndMilliseconds'
      );
      const officialOffset =
        configuration.schedule.officialAfterMilliseconds ?? configuration.schedule.deliverySlaMilliseconds;
      if (configuration.finalityPolicy.durationAfterPeriodEndMilliseconds !== officialOffset) {
        throw new Error('Contractual cutoff must equal the official reporting deadline');
      }
    }
  } else if (configuration.finalityPolicy) {
    throw new Error('Snapshot reporting cannot declare an official finality policy');
  }
  positiveInteger(configuration.delivery_config_version, 'delivery_config_version');
  if (configuration.feedPurpose === 'billing') {
    // RC3 states this unconditionally in `core/reporting-delivery-config`:
    // "feed_purpose billing still requires required_finality official". It was
    // never enforced here, and until the receipt store stopped hard-coding
    // official finality nothing else enforced it either. Without it a billing
    // configuration can accept a terminal accepted receipt against a
    // provisional snapshot revision that a later revision supersedes, and an
    // accepted leaf cannot be repaired.
    if (configuration.requiredFinality !== 'official') {
      throw new Error('Billing reporting requires official ledger finality');
    }
    if (
      !configuration.canonicalization ||
      !/^[A-Za-z0-9_.:-]{1,128}$/.test(configuration.canonicalization.id) ||
      !/^https:\/\//.test(configuration.canonicalization.uri) ||
      !/^[a-f0-9]{64}$/i.test(configuration.canonicalization.sha256) ||
      !configuration.canonicalization.primaryKeys.length
    ) {
      throw new Error('Billing reporting requires a pinned canonicalization contract');
    }
  }
  // A `partial` metric is requestable: each slice reports per cell where it does not apply.
  const metricNames = requestableReportingMetricNamesV1(offering.metrics);
  const dimensionNames = new Set(
    offering.dimensions.filter(value => value.support === 'exact').map(value => value.name)
  );
  if (configuration.requestedMetrics.some(value => !metricNames.has(value)))
    throw new Error('Unsupported reporting metric');
  if (configuration.requestedDimensions.some(value => !dimensionNames.has(value)))
    throw new Error('Unsupported reporting dimension');
  const listedProducts = listedReportingSourceProductIdsV1(offering.applicability);
  const applicableProducts = listedProducts === undefined ? undefined : new Set(listedProducts);
  const applicableKinds = new Set(offering.applicability.constituentKinds);
  if (
    applicableProducts !== undefined &&
    configuration.constituents.some(value => !applicableProducts.has(value.productId))
  ) {
    throw new Error('Reporting constituent product is outside its offering applicability');
  }
  if (configuration.constituents.some(value => !applicableKinds.has(value.constituentKind))) {
    throw new Error('Reporting constituent kind is outside its offering applicability');
  }
  if (!offering.sourceSettings.attributionModels.includes(configuration.sourceSettings.attributionModel)) {
    throw new Error('Reporting attribution model is outside its offering source settings');
  }
  if (!offering.sourceSettings.attributionWindows.includes(configuration.sourceSettings.attributionWindow)) {
    throw new Error('Reporting attribution window is outside its offering source settings');
  }
  if (
    !sameMembers(configuration.mediaBuyIds, [
      ...new Set(configuration.constituents.map(value => value.mediaBuyId).filter(Boolean) as string[]),
    ])
  ) {
    throw new Error('Reporting configuration media-buy scope must equal its constituent denominator');
  }
  const packageConstituents = configuration.constituents.filter(value => value.constituentKind === 'package_item');
  const packageConstituentIds = new Set(packageConstituents.map(value => value.constituentId));
  const packageBindings = configuration.packageBindings ?? [];
  const mediaBuyIds = new Set(configuration.mediaBuyIds);
  if (
    !Array.isArray(packageBindings) ||
    packageConstituentIds.size !== packageConstituents.length ||
    packageBindings.length !== packageConstituents.length ||
    packageBindings.some(
      value =>
        !value ||
        typeof value.constituentId !== 'string' ||
        typeof value.mediaBuyId !== 'string' ||
        !packageConstituentIds.has(value.constituentId) ||
        !mediaBuyIds.has(value.mediaBuyId)
    ) ||
    new Set(packageBindings.map(value => value.constituentId)).size !== packageBindings.length
  ) {
    throw new TypeError('Reporting configuration package bindings must match its authorized constituents');
  }
}

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  return canonicalJsonV1([...left].sort()) === canonicalJsonV1([...right].sort());
}

function missingOrdinals(first: number, last: number, existing: readonly number[], limit: number): number[] {
  if (last < first || limit <= 0) return [];
  const result: number[] = [];
  let candidate = first;
  for (const ordinal of [...new Set(existing)].sort((left, right) => left - right)) {
    if (ordinal < candidate) continue;
    while (candidate < ordinal && candidate <= last && result.length < limit) {
      result.push(candidate);
      candidate += 1;
    }
    if (result.length >= limit || candidate > last) return result;
    candidate = ordinal + 1;
  }
  while (candidate <= last && result.length < limit) {
    result.push(candidate);
    candidate += 1;
  }
  return result;
}

function instant(value: string, name: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new TypeError(`${name} must be an RFC 3339 instant`);
  return parsed;
}

function sourceLocalDate(value: string, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(value));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(valuePart => valuePart.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJsonV1(value)).digest('hex');
}

function prefixedDigest(value: unknown): string {
  return `sha256:${digest(value)}`;
}

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
}

function nonnegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a nonnegative safe integer`);
}

function isLeaseLost(value: unknown): boolean {
  return value instanceof Error && value.name === 'ReportingLedgerLeaseLostError';
}

function isProducerLockContention(value: unknown): boolean {
  return value instanceof Error && value.name === 'ReportingProducerLockContentionError';
}
