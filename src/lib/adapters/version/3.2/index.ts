import { syncAudiencesAdapter, syncEventSourcesAdapter } from './platform-ids';
import { isRecord } from '../renames';
import type { VersionAdapter } from '../types';

/**
 * Why a plan failed. A plan in AdCP 3.0 to 3.2 takes no `errors`, but the
 * answer takes other fields, so they move to its `errors`, where `field` says
 * which plan each is about.
 */
const syncPlansAdapter: VersionAdapter = {
  toolName: 'sync_plans',
  downgradeResponse(data) {
    if (!isRecord(data) || !Array.isArray(data.plans)) return { data };
    const errors: unknown[] = [];
    const movedFields: Array<{ from: string; to: string }> = [];
    const first = Array.isArray(data.errors) ? data.errors.length : 0;
    const plans = data.plans.map((plan: unknown, index) => {
      if (!isRecord(plan) || !Array.isArray(plan.errors)) return plan;
      const { errors: reasons, ...rest } = plan;
      for (const [position, reason] of reasons.entries()) {
        movedFields.push({
          from: `plans[${index}].errors[${position}]`,
          to: `errors[${first + errors.length}]`,
        });
        errors.push(isRecord(reason) ? { ...reason, field: planField(index, reason.field) } : reason);
      }
      return rest;
    });
    if (plans.every((plan, index) => plan === (data.plans as unknown[])[index])) return { data };
    return {
      data: {
        ...data,
        plans,
        ...(errors.length > 0 && { errors: [...(Array.isArray(data.errors) ? data.errors : []), ...errors] }),
      },
      drift: {
        type: 'plan_errors_moved',
        message: 'sync_plans: AdCP 3.2 takes no errors on a plan; they were moved to the errors of the answer.',
        movedFields,
      },
    };
  },
};

/** `plans[1]`, or the field an error already names, under it. */
function planField(index: number, field: unknown): string {
  if (typeof field !== 'string' || field === '') return `plans[${index}]`;
  return /^plans\b/.test(field) ? field : `plans[${index}].${field}`;
}

/** Adapters between AdCP 3.3 (next minor) and AdCP 3.2 (this key). */
export const v32Adapters: ReadonlyArray<VersionAdapter> = [
  syncEventSourcesAdapter,
  syncAudiencesAdapter,
  syncPlansAdapter,
];
