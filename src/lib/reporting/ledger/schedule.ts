import { createHash } from 'node:crypto';

import { canonicalize } from '../../utils/jcs';
import {
  reportingIsoDurationMillisecondsV1,
  reportingUtcOffsetChangesV1,
  reportingUtcOffsetMinutesV1,
  type ReportingSourceOfferingV1,
} from '../source';
import { createReportingPeriodCalendarV1, reportingSubDailyLocalBoundariesV1 } from '../subscriptions/calendar';
import { canonicalReportingInstant } from './instant';
import type { ReportingCalendarRulesV1, ReportingLedgerConfigurationV1 } from './types';

const DAY = 86_400_000;
const HORIZON = 400 * DAY;
type Schedule = ReportingLedgerConfigurationV1['schedule'];
type ConfigurationInput = Omit<
  ReportingLedgerConfigurationV1,
  | 'configurationId'
  | 'installedAt'
  | 'semanticFingerprint'
  | 'calendarRules'
  | 'historyStart'
  | 'historyStartOrdinal'
  | 'planningEnd'
>;

interface PeriodSchedule {
  boundary(ordinal: number): number;
  floor(instant: number): number;
  ceil(instant: number): number;
  period(ordinal: number): { start: number; end: number };
}

/** Only this explicit identity opts into civil days. Numeric schedules stay numeric. */
export function isReportingCalendarDay(schedule: Schedule, sourceTimezone: string): boolean {
  const anchor = Date.parse(schedule.anchor);
  return (
    typeof sourceTimezone === 'string' &&
    sourceTimezone.length > 0 &&
    schedule.periodDuration === 'P1D' &&
    schedule.alignment === 'source_timezone' &&
    schedule.periodTimezone === sourceTimezone &&
    (schedule.deliverySlaDuration === undefined ||
      /^PT/.test(schedule.deliverySlaDuration) ||
      (Number.isFinite(anchor) && reportingUtcOffsetChangesV1(sourceTimezone, anchor - HORIZON, anchor + HORIZON)))
  );
}

const MAX_FORMATTERS = 64;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached) {
    formatters.delete(timeZone);
    formatters.set(timeZone, cached);
    return cached;
  }
  // Construct before caching so aliases and case variants collapse onto the
  // runtime's canonical IANA name rather than becoming attacker-amplified keys.
  if (/^[+-]/.test(timeZone)) throw new TypeError('Reporting calendar days require an IANA timezone');
  const candidate = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    hourCycle: 'h23',
    era: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const canonical = candidate.resolvedOptions().timeZone;
  const canonicalCached = formatters.get(canonical);
  if (canonicalCached) return canonicalCached;
  if (formatters.size >= MAX_FORMATTERS) formatters.delete(formatters.keys().next().value!);
  formatters.set(canonical, candidate);
  return candidate;
}

/**
 * The calendar date, as AdCP's `YYYY-MM-DD`, of a reporting period's start in the
 * period's `source_timezone`. A period starting 2026-10-02T07:00:00Z in
 * `America/Los_Angeles` begins on 2026-10-02 local time, while the same instant
 * in `Asia/Tokyo` is 2026-10-02 and 2026-10-01T16:00:00Z is already 2026-10-02
 * there. The date is the civil date of the start instant: a period that starts
 * on a daylight-saving boundary keeps the local date it begins on.
 *
 * Fails closed: an unparseable instant, a missing, non-IANA or unknown
 * timezone, or a year outside 0001-9999 throws instead of falling back to UTC.
 * The runtime's own default zone is never consulted.
 */
export function reportingPeriodDate(periodStart: string, sourceTimezone: string): string {
  if (typeof periodStart !== 'string') throw new TypeError('Reporting period start must be an RFC 3339 instant');
  if (typeof sourceTimezone !== 'string' || sourceTimezone.length === 0 || sourceTimezone.length > 255) {
    throw new TypeError('Reporting period date requires the period source_timezone');
  }
  // Date.parse rolls impossible dates forward (February 30 becomes March 2, T24:00 the next day), which would
  // render a plausible but wrong date, so check the literal calendar fields first.
  const literal = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):/.exec(periodStart);
  if (
    !literal ||
    Number(literal[2]) < 1 ||
    Number(literal[2]) > 12 ||
    Number(literal[3]) < 1 ||
    Number(literal[3]) > new Date(Date.UTC(2000 + (Number(literal[1]) % 400), Number(literal[2]), 0)).getUTCDate() ||
    Number(literal[4]) > 23
  ) {
    throw new TypeError('Reporting period start must be an RFC 3339 instant');
  }
  const instant = Date.parse(canonicalReportingInstant(periodStart));
  if (!Number.isFinite(instant)) throw new TypeError('Reporting period start must be an RFC 3339 instant');
  const parts = formatterFor(sourceTimezone).formatToParts(instant);
  const field = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value;
  const year = field('year');
  const month = field('month');
  const day = field('day');
  if (field('era') !== 'AD' || !year || !month || !day || !/^\d{1,4}$/.test(year) || !/^\d+$/.test(month + day)) {
    throw new RangeError('Reporting period date is outside the supported civil year range');
  }
  return `${year.padStart(4, '0')}-${month}-${day}`;
}

export function reportingCalendarDayRules(timeZone: string): ReportingCalendarRulesV1 {
  const formatter = formatterFor(timeZone);
  const tzdbVersion = process.versions.tz;
  const icuVersion = process.versions.icu;
  if (!tzdbVersion || !icuVersion) {
    throw new Error('Reporting calendar days require runtime ICU and timezone database version provenance');
  }
  return { canonicalTimezone: formatter.resolvedOptions().timeZone, tzdbVersion, icuVersion };
}

export function isFrozenCalendarRulesMismatch(error: unknown): boolean {
  return error instanceof Error && /calendar timezone rules differ from this stored generation/.test(error.message);
}

/** Prove a sealed ownership range using only facts resolved under its frozen rules. */
export function frozenCalendarObligationsCoverOwnership(
  configuration: ReportingLedgerConfigurationV1,
  ownershipEnd: number,
  obligations: ReadonlyArray<
    Pick<ReportingLedgerConfigurationV1, 'configurationId'> & {
      periodOrdinal: number;
      period: { start: string; end: string };
    }
  >
): boolean {
  const first = configuration.historyStartOrdinal ?? configuration.calendarRules?.firstOwnedOrdinal;
  const firstBoundary = configuration.historyStart ?? configuration.calendarRules?.firstOwnedBoundary;
  const firstBoundaryMs = firstBoundary ? Date.parse(firstBoundary) : Number.NaN;
  if (
    !Number.isSafeInteger(first) ||
    (first! < 0 && configuration.historyStart === undefined) ||
    !Number.isFinite(firstBoundaryMs) ||
    !Number.isFinite(ownershipEnd)
  ) {
    return false;
  }
  const owned = obligations
    .filter(
      value => value.configurationId === configuration.configurationId && Date.parse(value.period.start) < ownershipEnd
    )
    .sort((left, right) => left.periodOrdinal - right.periodOrdinal);
  if (!owned.length) return ownershipEnd <= firstBoundaryMs;
  if (owned[0]!.periodOrdinal !== first || owned[0]!.period.start !== firstBoundary) return false;
  for (let index = 0; index < owned.length; index += 1) {
    const obligation = owned[index]!;
    const start = Date.parse(obligation.period.start);
    const end = Date.parse(obligation.period.end);
    if (
      obligation.periodOrdinal !== first! + index ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      end <= start
    ) {
      return false;
    }
    if (index > 0 && owned[index - 1]!.period.end !== obligation.period.start) return false;
  }
  // A mid-period cutover belongs to the predecessor. Its final frozen
  // obligation therefore ends after the handoff; an absent straddling period
  // cannot be mistaken for a complete prefix.
  return Date.parse(owned.at(-1)!.period.end) >= ownershipEnd;
}

function wallTime(instant: number, timeZone: string): number {
  const formatter = formatterFor(timeZone);
  const parts = formatter.formatToParts(instant);
  const field = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(part => part.type === type)?.value);
  if (parts.find(part => part.type === 'era')?.value !== 'AD') {
    throw new RangeError('Reporting calendar boundary is outside the supported civil year range');
  }
  const wall = new Date(0);
  wall.setUTCFullYear(field('year'), field('month') - 1, field('day'));
  wall.setUTCHours(field('hour'), field('minute'), field('second'), 0);
  return wall.getTime();
}

/** Direct origin + ordinal resolution; never add elapsed days to a prior boundary. */
function civilBoundary(civilOrdinal: number, timeZone: string, timeOfDay = 0): number {
  const wall = civilOrdinal * DAY + timeOfDay; // Civil date counted from local 1970-01-01.
  if (!Number.isSafeInteger(civilOrdinal) || wall < -62_135_596_800_000 || wall > 253_402_214_400_000) {
    throw new RangeError('Reporting calendar boundary is outside the supported civil year range');
  }
  const before = wallTime(wall - DAY, timeZone) - (wall - DAY);
  const after = wallTime(wall + DAY, timeZone) - (wall + DAY);
  const candidates = [wall - before, wall - after].sort((a, b) => a - b);
  // On a fold choose the earlier instant; on a gap advance by the gap by
  // applying the offset that preceded it (reporting-schedule period_generation).
  const resolved = candidates.find(value => wallTime(value, timeZone) === wall) ?? wall - before;
  // A sub-day gap still has a boundary on the requested date. A whole skipped
  // date does not: advancing it would alias the next ordinal and erase a day.
  // Non-midnight finalization times retain their gap rule, but their date must
  // itself exist too.
  if (timeOfDay !== 0) civilBoundary(civilOrdinal, timeZone);
  else if (Math.floor(wallTime(resolved, timeZone) / DAY) !== civilOrdinal) {
    throw new RangeError('Reporting calendar boundary is unrepresentable on the requested civil date');
  }
  return resolved;
}

export function reportingCalendarDayOrigin(timeZone: string): number {
  return civilBoundary(0, timeZone);
}

/** `period.end + delivery_sla`, preserving calendar days in the schedule timezone. */
export function reportingDeliveryExpectedAt(schedule: Schedule, sourceTimezone: string, periodEnd: number): number {
  const duration = schedule.deliverySlaDuration;
  const calendarDays = duration === undefined ? 0 : Number(/^P(?:(\d+)D)?/.exec(duration)?.[1] ?? 0);
  if (calendarDays === 0 || schedule.alignment === 'utc') {
    return periodEnd + schedule.deliverySlaMilliseconds;
  }
  const timeZone = schedule.periodTimezone ?? sourceTimezone;
  const wall = wallTime(periodEnd, timeZone);
  const localDay = Math.floor(wall / DAY);
  const timeOfDay = ((wall % DAY) + DAY) % DAY;
  const elapsedRemainder = schedule.deliverySlaMilliseconds - calendarDays * DAY;
  return civilBoundary(localDay + calendarDays, timeZone, timeOfDay) + elapsedRemainder;
}

/** Whether delivery_sla includes civil days whose UTC width can vary. */
export function hasReportingCalendarDeliverySla(schedule: Schedule): boolean {
  return (
    schedule.alignment !== 'utc' &&
    schedule.deliverySlaDuration !== undefined &&
    Number(/^P(?:(\d+)D)?/.exec(schedule.deliverySlaDuration)?.[1] ?? 0) > 0
  );
}

export function reportingCalendarDaySchedule(schedule: Schedule, sourceTimezone: string): PeriodSchedule {
  if (!isReportingCalendarDay(schedule, sourceTimezone) || schedule.periodMilliseconds !== DAY) {
    throw new TypeError('Reporting calendar days require P1D, source_timezone and a nominal one-day period');
  }
  const anchor = Date.parse(schedule.anchor);
  const anchorOrdinal = Math.floor(wallTime(anchor, sourceTimezone) / DAY);
  if (civilBoundary(anchorOrdinal, sourceTimezone) !== anchor) {
    throw new TypeError(
      "Reporting configuration anchor is not on a 'source_timezone' period boundary derived from its protocol calendar origin"
    );
  }
  const boundary = (ordinal: number) => civilBoundary(anchorOrdinal + ordinal, sourceTimezone);
  const floor = (instant: number): number => {
    if (!Number.isFinite(instant)) return instant;
    let ordinal = Math.floor(wallTime(instant, sourceTimezone) / DAY) - anchorOrdinal;
    // This is a point lookup, not proof that the following endpoint exists.
    // Keep the current local date through a midnight gap/fold; never look ahead
    // and silently substitute a successor for a skipped civil ordinal.
    if (boundary(ordinal) > instant) ordinal -= 1;
    boundary(ordinal);
    return ordinal;
  };
  return {
    boundary,
    floor,
    ceil: instant => {
      const ordinal = floor(instant);
      if (!Number.isFinite(instant) || boundary(ordinal) === instant) return ordinal;
      boundary(ordinal + 1); // The next declared endpoint must exist; do not skip it.
      return ordinal + 1;
    },
    period: ordinal => canonicalCalendarPeriod(boundary(ordinal), boundary(ordinal + 1)),
  };
}

function canonicalCalendarPeriod(start: number, end: number) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new TypeError('Reporting calendar day must have positive finite boundaries');
  }
  return { start, end };
}

/**
 * One whole source-local date: `[day start, next day start)`. A day start is local midnight or,
 * where a DST gap swallows midnight (America/Santiago, America/Havana, Africa/Cairo), the instant
 * midnight advances to (`reporting-schedule.json` `period_generation`). The source is asked for
 * that local date, so a 23- or 25-hour day is as lossless as any other.
 */
function sourceCompatibleCalendarPeriod(sourceTimezone: string, start: number, end: number) {
  canonicalCalendarPeriod(start, end);
  const day = Math.floor(wallTime(start, sourceTimezone) / DAY);
  if (civilBoundary(day, sourceTimezone) !== start || civilBoundary(day + 1, sourceTimezone) !== end) {
    throw new TypeError('Reporting calendar day is not one whole source-local date');
  }
  return { start, end };
}

/**
 * A new variable-boundary generation needs a different semantic identity from
 * an old fixed-width generation with otherwise identical optional wire labels.
 * This domain separator uses the existing opaque fingerprint, not a new wire
 * field. Exact replays continue to return the original fingerprint unchanged.
 */
export function reportingCalendarDayFingerprint(input: ConfigurationInput, rules?: ReportingCalendarRulesV1): string {
  return `sha256:${createHash('sha256')
    .update(
      canonicalize(
        rules ? ['reporting-source-calendar-day-v2', input, rules] : ['reporting-source-calendar-day-v1', input]
      )
    )
    .digest('hex')}`;
}

function calendarOrdinals(schedule: Schedule, timezone: string, now: number) {
  const calendar = reportingCalendarDaySchedule(schedule, timezone);
  const start = Math.max(Date.parse(schedule.anchor), now);
  return { calendar, first: calendar.ceil(start), last: calendar.ceil(start + HORIZON) };
}

export function reportingCalendarDayNeedsNewIdentity(input: ConfigurationInput, now: number): boolean {
  if (!isReportingCalendarDay(input.schedule, input.sourceTimezone)) return false;
  const { calendar, first, last } = calendarOrdinals(input.schedule, input.sourceTimezone, now);
  const anchor = Date.parse(input.schedule.anchor);
  for (let ordinal = first; ordinal <= last; ordinal += 1) {
    if (calendar.boundary(ordinal) !== anchor + ordinal * DAY) return true;
  }
  return false;
}

export function isReportingLocalSubday(schedule: Schedule, sourceTimezone: string): boolean {
  return (
    schedule.alignment === 'source_timezone' &&
    schedule.periodTimezone === sourceTimezone &&
    typeof schedule.periodDuration === 'string' &&
    /^PT/.test(schedule.periodDuration) &&
    schedule.periodMilliseconds < DAY
  );
}

export function assertReportingLocalSubdaySchedule(schedule: Schedule, sourceTimezone: string): void {
  if (!isReportingLocalSubday(schedule, sourceTimezone)) return;
  createReportingPeriodCalendarV1({
    period_duration: schedule.periodDuration!,
    alignment: 'source_timezone',
    timezone: sourceTimezone,
  });
}

export function assertReportingUtcAlignedSourceTimezone(sourceTimezone: string, now: number): void {
  if (
    reportingUtcOffsetMinutesV1(sourceTimezone, now) !== 0 ||
    reportingUtcOffsetChangesV1(sourceTimezone, now - HORIZON, now + HORIZON)
  ) {
    throw new TypeError(
      'UTC-aligned reporting requires a source timezone whose UTC offset is zero throughout the operational horizon'
    );
  }
}

function reportingLocalSubdaySchedule(configuration: ReportingLedgerConfigurationV1): PeriodSchedule {
  const { schedule, sourceTimezone } = configuration;
  const calendar = createReportingPeriodCalendarV1({
    period_duration: schedule.periodDuration!,
    alignment: 'source_timezone',
    timezone: sourceTimezone,
  });
  const anchor = Date.parse(schedule.anchor);
  const installedAt = Date.parse(configuration.installedAt);
  const base = calendar.floor(Math.max(anchor, installedAt));
  const operationalStart = installedAt - HORIZON;
  const operationalEnd = installedAt + HORIZON;
  const baselineOffset = reportingUtcOffsetMinutesV1(sourceTimezone, operationalStart) * 60_000;
  let elapsedPhaseIsStable = true;
  for (let instant = operationalStart; instant <= operationalEnd; instant += 10 * DAY) {
    const difference = reportingUtcOffsetMinutesV1(sourceTimezone, instant) * 60_000 - baselineOffset;
    if (
      ((difference % schedule.periodMilliseconds) + schedule.periodMilliseconds) % schedule.periodMilliseconds !==
      0
    ) {
      elapsedPhaseIsStable = false;
      break;
    }
  }
  const endDifference = reportingUtcOffsetMinutesV1(sourceTimezone, operationalEnd) * 60_000 - baselineOffset;
  if (
    elapsedPhaseIsStable &&
    ((endDifference % schedule.periodMilliseconds) + schedule.periodMilliseconds) % schedule.periodMilliseconds === 0
  ) {
    const duration = schedule.periodMilliseconds;
    return {
      boundary: ordinal => base + ordinal * duration,
      floor: instant => Math.floor((instant - base) / duration),
      ceil: instant => Math.ceil((instant - base) / duration),
      period: ordinal => ({ start: base + ordinal * duration, end: base + (ordinal + 1) * duration }),
    };
  }
  const baseDay = Math.floor(wallTime(base, sourceTimezone) / DAY);
  const dayBoundaries = new Map<number, number[]>();
  const boundariesForDay = (day: number): number[] => {
    let boundaries = dayBoundaries.get(day);
    if (!boundaries) {
      boundaries = reportingSubDailyLocalBoundariesV1(sourceTimezone, day, schedule.periodMilliseconds);
      dayBoundaries.set(day, boundaries);
    }
    return boundaries;
  };
  const baseIndex = boundariesForDay(baseDay).indexOf(base);
  if (baseIndex < 0) throw new RangeError('Reporting schedule base is not a source-local period boundary');
  const regularDayCount = DAY / schedule.periodMilliseconds;
  const civilDayBoundaries = new Map<number, number>();
  const civilDayBoundary = (day: number): number => {
    let boundary = civilDayBoundaries.get(day);
    if (boundary === undefined) {
      boundary = civilBoundary(day, sourceTimezone);
      civilDayBoundaries.set(day, boundary);
    }
    return boundary;
  };
  const dayCounts = new Map<number, number>();
  const countForDay = (day: number): number => {
    let count = dayCounts.get(day);
    if (count === undefined) {
      try {
        count =
          civilDayBoundary(day + 1) - civilDayBoundary(day) === DAY ? regularDayCount : boundariesForDay(day).length;
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        count = boundariesForDay(day).length;
      }
      dayCounts.set(day, count);
    }
    return count;
  };
  const irregularDayCounts = new Map<number, number>();
  let firstInspectedDay = baseDay;
  let lastInspectedDay = baseDay;
  const inspectDay = (day: number): void => {
    const count = countForDay(day);
    if (count !== regularDayCount) irregularDayCounts.set(day, count);
  };
  const offsetForDay = (day: number): number => {
    if (day < firstInspectedDay) {
      for (let current = day; current < firstInspectedDay; current += 1) inspectDay(current);
      firstInspectedDay = day;
    }
    if (day > lastInspectedDay) {
      for (let current = lastInspectedDay; current < day; current += 1) inspectDay(current);
      lastInspectedDay = day;
    }
    let offset = (day - baseDay) * regularDayCount - baseIndex;
    for (const [changedDay, count] of irregularDayCounts) {
      if (day > baseDay && changedDay >= baseDay && changedDay < day) offset += count - regularDayCount;
      if (day < baseDay && changedDay >= day && changedDay < baseDay) offset -= count - regularDayCount;
    }
    return offset;
  };
  const dayForOrdinal = (ordinal: number): number => {
    let day = baseDay + Math.floor((ordinal + baseIndex) / regularDayCount);
    while (ordinal < offsetForDay(day)) day -= 1;
    while (ordinal >= offsetForDay(day) + countForDay(day)) day += 1;
    return day;
  };
  const boundary = (ordinal: number): number => {
    if (!Number.isSafeInteger(ordinal)) throw new TypeError('Reporting period ordinal must be a safe integer');
    const day = dayForOrdinal(ordinal);
    return boundariesForDay(day)[ordinal - offsetForDay(day)]!;
  };
  const ordinalForBoundary = (target: number): number => {
    const day = Math.floor(wallTime(target, sourceTimezone) / DAY);
    const index = boundariesForDay(day).indexOf(target);
    if (index < 0) throw new RangeError('Reporting instant is not on a period boundary');
    return offsetForDay(day) + index;
  };
  return {
    boundary,
    floor: instant => ordinalForBoundary(calendar.floor(instant)),
    ceil: instant => ordinalForBoundary(calendar.ceil(instant)),
    period: ordinal => canonicalCalendarPeriod(boundary(ordinal), boundary(ordinal + 1)),
  };
}

/** Shared by planning, coverage, projections and consumer status eligibility. */
export function reportingPeriodSchedule(configuration: ReportingLedgerConfigurationV1): PeriodSchedule {
  const { schedule, sourceTimezone } = configuration;
  const anchor = Date.parse(schedule.anchor);
  const duration = schedule.periodMilliseconds;
  if (isReportingLocalSubday(schedule, sourceTimezone)) return reportingLocalSubdaySchedule(configuration);
  if (!isReportingCalendarDay(schedule, sourceTimezone)) {
    return {
      boundary: ordinal => anchor + ordinal * duration,
      floor: instant => Math.floor((instant - anchor) / duration),
      ceil: instant => Math.ceil((instant - anchor) / duration),
      period: ordinal => ({ start: anchor + ordinal * duration, end: anchor + (ordinal + 1) * duration }),
    };
  }
  const calendar = reportingCalendarDaySchedule(schedule, sourceTimezone);
  const {
    configurationId: _id,
    installedAt: _installedAt,
    historyStart: _historyStart,
    historyStartOrdinal: _historyStartOrdinal,
    planningEnd: _planningEnd,
    semanticFingerprint,
    calendarRules,
    ...input
  } = configuration;
  if (calendarRules && semanticFingerprint === reportingCalendarDayFingerprint(input, calendarRules)) {
    const runtimeRules = reportingCalendarDayRules(sourceTimezone);
    if (
      runtimeRules.canonicalTimezone !== calendarRules.canonicalTimezone ||
      runtimeRules.tzdbVersion !== calendarRules.tzdbVersion ||
      runtimeRules.icuVersion !== calendarRules.icuVersion
    ) {
      throw new Error(
        'Reporting calendar timezone rules differ from this stored generation; install a new configuration generation'
      );
    }
    return calendar;
  }
  // Legacy P1D labels are safe only where civil and stored numeric arithmetic
  // agree. Never reinterpret an existing generation across an offset change,
  // including one introduced by a later timezone database update.
  const requireNewGeneration = (): never => {
    throw new Error(
      'Reporting calendar boundaries differ from this stored fixed-period generation; install a new configuration generation'
    );
  };
  const assertUnchanged = (ordinal: number): number => {
    const value = calendar.boundary(ordinal);
    if (value !== anchor + ordinal * duration) requireNewGeneration();
    return value;
  };
  const guard = (instant: number, ordinal: number, numericOrdinal: number): number => {
    if (!Number.isFinite(instant)) return instant;
    if (ordinal !== numericOrdinal) requireNewGeneration();
    // Finite historical lookups have the same immutable meaning as current
    // ones. Checking only the returned boundary misses a divergent floor/ceil
    // ordinal at an offset transition, or a changed enclosing period.
    const first = Math.floor((instant - anchor) / duration);
    assertUnchanged(first);
    assertUnchanged(first + 1);
    return ordinal;
  };
  return {
    boundary: assertUnchanged,
    floor: instant => guard(instant, calendar.floor(instant), Math.floor((instant - anchor) / duration)),
    ceil: instant => guard(instant, calendar.ceil(instant), Math.ceil((instant - anchor) / duration)),
    period: ordinal => canonicalCalendarPeriod(assertUnchanged(ordinal), assertUnchanged(ordinal + 1)),
  };
}

/** Refuse a day the declared source cannot produce losslessly before accepting it. */
export function assertReportingCalendarDaySource(
  schedule: Schedule,
  sourceTimezone: string,
  source: ReportingSourceOfferingV1,
  now: number,
  historyStart?: number
): void {
  const { calendar, first: liveFirst, last } = calendarOrdinals(schedule, sourceTimezone, now);
  const first = historyStart === undefined ? liveFirst : Math.min(liveFirst, calendar.ceil(historyStart));
  for (let ordinal = first; ordinal < last; ordinal += 1) {
    assertReportingCalendarDayPeriod(
      schedule,
      sourceTimezone,
      source,
      calendar.boundary(ordinal),
      calendar.boundary(ordinal + 1)
    );
  }
}

/** Recheck the actual period before writing, including periods beyond the install horizon. */
export function assertReportingCalendarDayPeriod(
  schedule: Schedule,
  sourceTimezone: string,
  source: ReportingSourceOfferingV1,
  start: number,
  end: number
): void {
  sourceCompatibleCalendarPeriod(sourceTimezone, start, end);
  const minimum = reportingIsoDurationMillisecondsV1(source.windowing.minimumWindow);
  const maximum = reportingIsoDurationMillisecondsV1(source.windowing.maximumWindow);
  const hasDays = (duration: string) => Number(/^P(?:(\d+)D)?/.exec(duration)?.[1] ?? 0) > 0;
  const localEnd = wallTime(end, sourceTimezone);
  if (
    (hasDays(source.windowing.minimumWindow) ? DAY : end - start) < minimum ||
    (hasDays(source.windowing.maximumWindow) ? DAY : end - start) > maximum ||
    source.sourceExecution.maximumWindowDaysPerRequest < 1
  ) {
    throw new TypeError('Reporting calendar day is outside its source window bounds');
  }
  if (source.publicationClass === 'AUTHORITATIVE') {
    const { schedule: finalization, worstCaseAvailabilityLag } = source.finalization;
    const [hour, minute, second = 0] = finalization.sourceLocalReadyTime.split(':').map(Number);
    const ready = civilBoundary(
      Math.floor(localEnd / DAY) + finalization.daysAfterPeriodEnd,
      sourceTimezone,
      (hour! * 3_600 + minute! * 60 + second) * 1_000
    );
    if (
      ready + reportingIsoDurationMillisecondsV1(worstCaseAvailabilityLag) >
      reportingDeliveryExpectedAt(schedule, sourceTimezone, end)
    ) {
      throw new TypeError(
        'Official reporting delivery SLA is shorter than the source calendar finalization and availability lag'
      );
    }
  }
}
