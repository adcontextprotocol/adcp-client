interface ReportingInstantParts {
  epochSecond: bigint;
  fraction: string;
}

const REPORTING_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})[Tt\s](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([zZ]|([+-])(\d{2})(?::?(\d{2}))?)$/;
const MONTH_START_DAYS = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const EPOCH_DAY = daysBeforeYear(1970);
const FIRST_EPOCH_SECOND = BigInt(daysBeforeYear(0) - EPOCH_DAY) * 86_400n;
const LAST_EPOCH_SECOND = BigInt(daysBeforeYear(10_000) - EPOCH_DAY) * 86_400n;

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysBeforeYear(year: number): number {
  const preceding = year - 1;
  return preceding * 365 + Math.floor(preceding / 4) - Math.floor(preceding / 100) + Math.floor(preceding / 400);
}

function parseReportingInstant(value: string): ReportingInstantParts {
  const match = REPORTING_INSTANT.exec(value);
  if (!match) throw new TypeError('value must be an RFC 3339 instant');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = Number(match[10] ?? 0);
  const offsetMinute = Number(match[11] ?? 0);
  const leapYear = isLeapYear(year);
  const monthLength = MONTH_LENGTHS[month - 1]! + (month === 2 && leapYear ? 1 : 0);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > monthLength ||
    hour > 23 ||
    minute > 59 ||
    second > 60 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    throw new TypeError('value must be an RFC 3339 instant');
  }
  const offsetMinutes = (match[9] === '-' ? -1 : 1) * (offsetHour * 60 + offsetMinute);
  const utcMinute = (((hour * 60 + minute - offsetMinutes) % 1_440) + 1_440) % 1_440;
  if (second === 60 && utcMinute !== 1_439) throw new TypeError('value must be an RFC 3339 instant');
  const dayOfYear = MONTH_START_DAYS[month - 1]! + (month > 2 && leapYear ? 1 : 0) + day - 1;
  const epochDay = daysBeforeYear(year) - EPOCH_DAY + dayOfYear;
  const epochSecond = BigInt(epochDay) * 86_400n + BigInt(hour * 3_600 + minute * 60 + second - offsetMinutes * 60);
  if (epochSecond < FIRST_EPOCH_SECOND || epochSecond >= LAST_EPOCH_SECOND) {
    throw new TypeError('value must be an RFC 3339 instant');
  }
  return { epochSecond, fraction: match[7] ?? '' };
}

function scaledValue(value: ReportingInstantParts, scale: number): bigint {
  const fraction = value.fraction.padEnd(scale, '0');
  return value.epochSecond * 10n ** BigInt(scale) + BigInt(fraction || '0');
}

function difference(left: string, right: string): { units: bigint; scale: number } {
  const leftValue = parseReportingInstant(left);
  const rightValue = parseReportingInstant(right);
  const scale = Math.max(3, leftValue.fraction.length, rightValue.fraction.length);
  return { units: scaledValue(leftValue, scale) - scaledValue(rightValue, scale), scale };
}

function durationUnits(durationMilliseconds: number, scale: number): bigint {
  if (!Number.isSafeInteger(durationMilliseconds) || durationMilliseconds < 0) {
    throw new TypeError('durationMilliseconds must be a non-negative safe integer');
  }
  return BigInt(durationMilliseconds) * 10n ** BigInt(scale - 3);
}

export function compareReportingInstants(left: string, right: string): number {
  const value = difference(left, right).units;
  return value < 0n ? -1 : value > 0n ? 1 : 0;
}

export function canonicalReportingInstant(value: string): string {
  const parsed = parseReportingInstant(value);
  let fractionEnd = parsed.fraction.length;
  while (fractionEnd > 0 && parsed.fraction.charCodeAt(fractionEnd - 1) === 0x30) {
    fractionEnd -= 1;
  }
  const fraction = parsed.fraction.slice(0, fractionEnd);
  const wholeSecond = new Date(Number(parsed.epochSecond) * 1_000).toISOString().replace('.000Z', 'Z');
  return fraction ? wholeSecond.replace('Z', `.${fraction}Z`) : wholeSecond;
}

export function compareReportingInstantToOffset(value: string, base: string, offsetMilliseconds: number): number {
  const delta = difference(value, base);
  const offset = durationUnits(offsetMilliseconds, delta.scale);
  return delta.units < offset ? -1 : delta.units > offset ? 1 : 0;
}

/**
 * `base` plus `offsetMilliseconds`, keeping every fractional digit of `base`. Going through `Date` would floor a
 * sub-millisecond instant and land the result before the exact boundary.
 */
export function addReportingInstantOffset(base: string, offsetMilliseconds: number): string {
  const parsed = parseReportingInstant(base);
  const scale = Math.max(3, parsed.fraction.length);
  const units = scaledValue(parsed, scale) + durationUnits(offsetMilliseconds, scale);
  const unit = 10n ** BigInt(scale);
  const wholeSecond = new Date(Number(units / unit) * 1_000).toISOString().replace('.000Z', '');
  return `${wholeSecond}.${(units % unit).toString().padStart(scale, '0')}Z`;
}

export function reportingInstantHasDuration(start: string, end: string, durationMilliseconds: number): boolean {
  const delta = difference(end, start);
  return delta.units === durationUnits(durationMilliseconds, delta.scale);
}

export function reportingPeriodOrdinal(start: string, anchor: string, durationMilliseconds: number): bigint | null {
  const delta = difference(start, anchor);
  const duration = durationUnits(durationMilliseconds, delta.scale);
  if (delta.units < 0n || delta.units % duration !== 0n) return null;
  return delta.units / duration;
}

export function reportingDurationCeilOrdinal(
  anchor: string,
  effectiveFrom: string,
  durationMilliseconds: number
): bigint {
  const delta = difference(effectiveFrom, anchor);
  const duration = durationUnits(durationMilliseconds, delta.scale);
  if (delta.units <= 0n) return 0n;
  return (delta.units + duration - 1n) / duration;
}
