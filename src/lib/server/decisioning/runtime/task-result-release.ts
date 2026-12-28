/**
 * Convert a task's terminal result from the server's release down to the
 * release its request was served at (DR-0024). The in-process task webhook and
 * the bound push settlement a worker runs both use this, so a buyer's terminal
 * webhook has the same shape whichever path settles the task.
 */
import { isAdcp4OrLater, responseInServedRelease, type VersionDrift } from '../../../adapters/version';
import { translationSteps } from '../../../adapters/version/translate';
import type { WithheldNotice } from '../../../adapters/version/withheld-notice';
import { projectErrorsForRelease } from '../../error-release-projection';
import { hasSchemaBundle } from '../../../validation/schema-loader';
import { projectPlatformIdsForRelease, toolHasPlatformIdRows } from '../../../utils/platform-id';

/** How a task ended, and what decides the form its result has for one caller. */
export interface TaskResultContext {
  /** The task's own status. Only a completed task can turn out to have nothing its caller can read. */
  status: string;
  /** The releases the seller serves for the task type, when known. */
  servedReleases?: readonly string[];
}

/**
 * Convert `result` for task type `tool` from `fromVersion` (the server's
 * release) to `toVersion` (the served release). The errors of a failed or
 * rejected result also go through `core/error.json`, which covers a task type
 * whose schema has no Error arm. The input is never mutated. `refused` is the
 * error that `data` starts with when a completed task's result cannot be read
 * at the served release: draft proposals it has no form for. The task then
 * reads as failed to that caller. A task that did fail, or was rejected, keeps
 * its status and its reason.
 */
export function projectTaskResultForRelease(
  tool: string,
  result: unknown,
  range: { fromVersion: string; toVersion: string },
  { status, servedReleases }: TaskResultContext = { status: 'completed' }
): { data: unknown; drifts: VersionDrift[]; refused?: WithheldNotice } {
  const converted = responseInServedRelease(tool, result, {
    serverVersion: range.fromVersion,
    servedVersion: range.toVersion,
    failed: status !== 'completed',
    ...(servedReleases && { servedReleases }),
  });
  const errors = projectErrorsForRelease(converted.data, { toolName: tool, ...range });
  return {
    data: platformIdsFor(tool, errors.data, range.toVersion),
    drifts: [...converted.drifts, ...errors.drifts],
    ...(converted.refused && { refused: converted.refused[0]! }),
  };
}

/**
 * Convert a bound task's result for its webhook, from the server's release
 * recorded at handoff to the served release. The settling worker may run a
 * later SDK than the one that bound the task. Previews are not additive over
 * each other and the SDK packages one per minor line, so a result shaped by a
 * preview this SDK no longer packages has no faithful conversion: another
 * release's schemas would keep a field the preview later withdrew. Throws
 * when any release the conversion needs is not packaged, rather than return a
 * result the served release cannot express. A stable release resolves to its
 * minor line's packaged bundle.
 */
export function projectBoundTaskResultForRelease(
  tool: string,
  result: unknown,
  recordedServerVersion: string,
  servedVersion: string,
  context?: TaskResultContext
): { data: unknown; refused?: WithheldNotice } {
  const steps = translationSteps(recordedServerVersion, servedVersion);
  if (steps.length === 0 && !isAdcp4OrLater(servedVersion)) {
    return { data: platformIdsFor(tool, result, servedVersion) };
  }
  for (const step of steps) {
    for (const version of [step.upper, step.lower]) {
      if (!hasSchemaBundle(version)) throw new Error(`AdCP ${version} schemas are not packaged in this SDK`);
    }
  }
  return projectTaskResultForRelease(
    tool,
    result,
    { fromVersion: recordedServerVersion, toVersion: servedVersion },
    context
  );
}

const storedResults = new WeakMap<object, unknown>();

/**
 * Note the stored result of a polled task. What the caller can read of it
 * decides the task's status, also in a poll that does not ask for it.
 */
export function noteStoredTaskResult<T extends object>(response: T, result: unknown): T {
  storedResults.set(response, result);
  return response;
}

export function storedTaskResultOf(response: object): unknown {
  return storedResults.get(response);
}

/**
 * AdCP 3.3 renamed the platform identifier on sync_event_sources and
 * sync_audiences rows to platform_id and kept seller_id as an alias. A result
 * is stored as the seller wrote it; each reader gets both names at 3.3 and
 * later and seller_id alone below 3.3.
 */
function platformIdsFor(tool: string, result: unknown, servedVersion: string): unknown {
  return toolHasPlatformIdRows(tool) ? projectPlatformIdsForRelease(result, servedVersion) : result;
}
