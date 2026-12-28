/**
 * Why a compliance track graded `skip`, for the summary headline and the
 * `skipped_tracks` entries.
 *
 * A track grades `skip` when nothing in it ran: every step was skipped, or no
 * storyboard produced results for it. The headline used to count only the
 * tracks that ran, so a run where most of the suite was graded not
 * applicable (for example every storyboard needing a sandbox account, for an
 * agent declaring `account.sandbox: false`) read as a small clean run. These
 * helpers name the reason a skipped track did not run, so the headline can
 * say how many tracks were not applicable or skipped, and why.
 */
import { DETAILED_SKIP_TO_CANONICAL } from '../storyboard/types';
import type { RunnerDetailedSkipReason } from '../storyboard/types';
import type { TrackResult } from './types';

/** Reason recorded for a skipped track that has no skipped step to read a reason from. */
export const NO_RESULTS_TRACK_SKIP_REASON = 'no_results';

/**
 * Short, human-readable cause for a track-level skip reason, phrased to
 * follow "N not applicable (…)". `undefined` when the reason is too generic
 * to say anything useful (the canonical `not_applicable`), so the headline
 * reports the count without a cause.
 */
const TRACK_SKIP_REASON_LABELS: Readonly<Record<string, string>> = {
  sandbox_unsupported: 'the agent declares no sandbox accounts',
  capability_unsupported: 'the agent declares the capability unsupported',
  capability_prerequisite_unavailable: 'a capability the agent does not declare was a prerequisite',
  [NO_RESULTS_TRACK_SKIP_REASON]: 'no storyboards produced results',
  missing_tool: 'the agent does not advertise the required tools',
  missing_test_controller: 'the agent does not expose comply_test_controller',
  controller_seeding_failed: 'pre-flight controller seeding failed',
  needs_credentials: 'the agent refused calls made without credentials',
  requirement_unmet: 'a runtime requirement is not available on this run',
  prerequisite_failed: 'a prerequisite step did not pass',
  unsatisfied_contract: 'the test-kit contract is out of scope',
  fixture_unavailable: 'the runner fixtures cannot satisfy the seller-declared contract',
  fixture_unsatisfied: 'the runner fixtures cannot satisfy the seller-declared contract',
  fixture_seed_unsupported: "the agent's controller cannot seed the storyboard fixtures",
  no_phases: 'the storyboards have no executable phases',
};

export interface SkippedTrackReason {
  /**
   * Detailed skip reason most of the track's skipped scenarios share (e.g.
   * `sandbox_unsupported`), or `no_results` when the track has no skipped
   * step to read one from.
   */
  reason: string;
  /** True when the reason means the track does not apply to this agent. */
  not_applicable: boolean;
}

function canonicalSkipReason(reason: string): string {
  return DETAILED_SKIP_TO_CANONICAL[reason as RunnerDetailedSkipReason] ?? reason;
}

/** Most frequent key, first-seen wins on a tie. `undefined` for an empty list. */
function plurality(values: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: string | undefined;
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

/**
 * The reason a `skip` track did not run. Each scenario votes with the reason
 * most of its skipped steps carry, so a storyboard skipped at the root (one
 * synthetic step) weighs the same as one skipped phase by phase.
 */
export function skippedTrackReason(track: Pick<TrackResult, 'scenarios'>): SkippedTrackReason {
  const scenarioReasons: string[] = [];
  for (const scenario of track.scenarios ?? []) {
    const stepReasons = (scenario.steps ?? [])
      .filter(step => step.skipped && !step.selection_reason)
      .map(step => step.skip_reason ?? 'unknown');
    const reason = plurality(stepReasons);
    if (reason !== undefined) scenarioReasons.push(reason);
  }
  const reason = plurality(scenarioReasons) ?? NO_RESULTS_TRACK_SKIP_REASON;
  return {
    reason,
    not_applicable: reason === NO_RESULTS_TRACK_SKIP_REASON || canonicalSkipReason(reason) === 'not_applicable',
  };
}

/** Human-readable cause for a track skip reason, or `undefined` when it is generic. */
export function trackSkipReasonLabel(reason: string): string | undefined {
  return TRACK_SKIP_REASON_LABELS[reason];
}

/**
 * `"6 not applicable (the agent declares no sandbox accounts)"`: the count,
 * plus the cause when one reason is dominant. Every track sharing it gives
 * `(cause)`; a strict majority gives `(5 because cause)`. No dominant or no
 * describable reason gives the count alone.
 */
export function describeSkippedTrackGroup(noun: string, reasons: readonly string[]): string {
  const base = `${reasons.length} ${noun}`;
  const dominant = plurality(reasons);
  if (dominant === undefined) return base;
  const label = trackSkipReasonLabel(dominant);
  if (label === undefined) return base;
  const count = reasons.filter(reason => reason === dominant).length;
  if (count === reasons.length) return `${base} (${label})`;
  if (count * 2 > reasons.length) return `${base} (${count} because ${label})`;
  return base;
}

export interface SkippedTrackHeadline {
  /** Headline fragments, e.g. `["6 not applicable (…)", "1 skipped (…)"]`. Empty when no track was skipped. */
  parts: string[];
  /** Skipped tracks whose reason means "not applicable to this agent". */
  notApplicable: number;
  /** Skipped tracks counted by their {@link SkippedTrackReason.reason}. */
  byReason: Record<string, number>;
}

/** Summarize the `skip` tracks for the compliance summary. */
export function summarizeSkippedTracks(tracks: readonly TrackResult[]): SkippedTrackHeadline {
  const notApplicableReasons: string[] = [];
  const skippedReasons: string[] = [];
  const byReason: Record<string, number> = {};
  for (const track of tracks) {
    if (track.status !== 'skip') continue;
    const { reason, not_applicable } = skippedTrackReason(track);
    byReason[reason] = (byReason[reason] ?? 0) + 1;
    (not_applicable ? notApplicableReasons : skippedReasons).push(reason);
  }
  const parts: string[] = [];
  if (notApplicableReasons.length > 0) parts.push(describeSkippedTrackGroup('not applicable', notApplicableReasons));
  if (skippedReasons.length > 0) parts.push(describeSkippedTrackGroup('skipped', skippedReasons));
  return { parts, notApplicable: notApplicableReasons.length, byReason };
}
