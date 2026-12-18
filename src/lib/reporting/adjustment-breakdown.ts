import type { ReportingAdjustment, ReportingControlTotal, ReportingRevision } from '../types';
import { isReportingControlTotals } from './evidence';

/** Optional per-buy accounting evidence carried by a reporting adjustment. */
export interface ReportingMediaBuyDelta {
  media_buy_id: string;
  package_id?: string;
  control_total_deltas: ReportingControlTotal[];
}

export type ReportingAdjustmentWithMediaBuyDeltas = ReportingAdjustment & {
  media_buy_deltas?: ReportingMediaBuyDelta[];
};

type Decimal = { coefficient: bigint; scale: number };

function decimal(value: string): Decimal {
  const negative = value.startsWith('-');
  const unsigned = negative ? value.slice(1) : value;
  const [integer, fraction = ''] = unsigned.split('.');
  return {
    coefficient: BigInt(`${integer}${fraction}`) * (negative ? -1n : 1n),
    scale: fraction.length,
  };
}

function add(left: Decimal, right: Decimal): Decimal {
  const scale = Math.max(left.scale, right.scale);
  return {
    coefficient:
      left.coefficient * 10n ** BigInt(scale - left.scale) + right.coefficient * 10n ** BigInt(scale - right.scale),
    scale,
  };
}

/** Verify the optional breakdown without changing aggregate-only adjustments. */
export function validReportingMediaBuyDeltas(adjustment: ReportingAdjustment, revision: ReportingRevision): boolean {
  const breakdown = (adjustment as ReportingAdjustmentWithMediaBuyDeltas).media_buy_deltas;
  if (breakdown === undefined) return true;
  if (!Array.isArray(breakdown) || breakdown.length < 1 || breakdown.length > 1000) return false;
  if (
    !isReportingControlTotals(adjustment.control_total_deltas) ||
    adjustment.control_total_deltas.some(total => total.value.length > 255)
  ) {
    return false;
  }
  const allowedBuys = new Set(revision.media_buy_ids);
  const allowedPackages = new Set(revision.coverage.covered_package_ids);
  const aggregate = new Map(adjustment.control_total_deltas.map(total => [total.name, total]));
  const sums = new Map<string, Decimal>();
  const seen = new Set<string>();
  let packageQualified: boolean | undefined;

  for (const entry of breakdown) {
    if (!entry || typeof entry !== 'object' || typeof entry.media_buy_id !== 'string') return false;
    if (!allowedBuys.has(entry.media_buy_id)) return false;
    const hasPackageId = entry.package_id !== undefined;
    if (packageQualified !== undefined && packageQualified !== hasPackageId) return false;
    packageQualified = hasPackageId;
    if (
      entry.package_id !== undefined &&
      (typeof entry.package_id !== 'string' || !allowedPackages.has(entry.package_id))
    ) {
      return false;
    }
    const key = JSON.stringify([entry.media_buy_id, entry.package_id ?? null]);
    if (seen.has(key)) return false;
    seen.add(key);
    if (
      !Array.isArray(entry.control_total_deltas) ||
      entry.control_total_deltas.length < 1 ||
      entry.control_total_deltas.length > 100 ||
      !isReportingControlTotals(entry.control_total_deltas) ||
      entry.control_total_deltas.some(total => total.value.length > 255)
    ) {
      return false;
    }
    for (const delta of entry.control_total_deltas) {
      const total = aggregate.get(delta.name);
      if (!total || total.value_type !== delta.value_type || total.unit !== delta.unit) return false;
      sums.set(delta.name, add(sums.get(delta.name) ?? { coefficient: 0n, scale: 0 }, decimal(delta.value)));
    }
  }

  for (const total of adjustment.control_total_deltas) {
    const sum = sums.get(total.name);
    const expected = decimal(total.value);
    if (!sum || add(sum, { coefficient: -expected.coefficient, scale: expected.scale }).coefficient !== 0n) {
      return false;
    }
  }
  return true;
}
