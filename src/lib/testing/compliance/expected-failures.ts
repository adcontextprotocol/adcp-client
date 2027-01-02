/**
 * Expected-failure gate for compliance runs.
 *
 * An agent that does not pass every storyboard yet still wants the full suite
 * in CI. Running it with `--soft-fail` hides regressions, and running a
 * hand-picked subset hides everything outside the subset. This gate takes the
 * third route: list the failures you know about, run everything, and fail the
 * job when the result differs from the list in either direction.
 *
 *   - a failure that is not listed is a regression
 *   - a listed failure that did not happen is stale: the step now passes (so
 *     remove the line and keep the gain) or stopped running (so the line
 *     covers nothing)
 *   - a pass count below the minimum means steps went from passing to skipped,
 *     which no failure list can see
 *
 * The approach comes from the Prebid Sales Agent's storyboard suite
 * (prebid/salesagent, `tests/storyboard/`, Apache-2.0).
 */

import type { ComplianceSummaryArtifact } from './summary';

export interface ExpectedFailuresOptions {
  /** `storyboard_id/step_id` keys, as printed on `STORYBOARD-FAIL` lines. */
  expectedFailures: readonly string[];
  /** Fewest passed steps the run may have. Default 1: a run that passed nothing proves nothing. */
  minPassed?: number;
}

export interface ExpectedFailuresEvaluation {
  /** True when the run failed exactly where expected and passed enough steps. */
  met: boolean;
  /** Listed failures that happened. */
  expected: string[];
  /** Failures that are not listed. */
  unexpected: string[];
  /** Listed failures that did not happen. */
  stale: string[];
  passed: number;
  min_passed: number;
  /** Why the run cannot be judged against the list, whatever the list says. */
  blockers: string[];
}

/** The key that identifies one failure in an expected-failures list. */
export function complianceFailureKey(failure: { storyboard_id: string; step_id: string }): string {
  return `${failure.storyboard_id}/${failure.step_id}`;
}

/**
 * Parse an expected-failures list: one `storyboard_id/step_id` per line. Blank
 * lines are ignored, and so is anything from a `#` at the start of a line or
 * after whitespace.
 *
 * Throws on a line that is not a key and on a repeated key. A malformed line
 * would otherwise surface as one stale and one unexpected failure.
 */
export function parseExpectedFailures(text: string): string[] {
  const keys = new Set<string>();
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const comment = raw.search(/(?:^|\s)#/);
    const line = (comment === -1 ? raw : raw.slice(0, comment)).trim();
    if (!line) continue;
    if (!/^[^\s/]+(\/[^\s/]+)+$/.test(line)) {
      throw new Error(`line ${index + 1}: expected "storyboard_id/step_id", got ${JSON.stringify(line)}`);
    }
    if (keys.has(line)) {
      throw new Error(`line ${index + 1}: ${JSON.stringify(line)} is listed twice`);
    }
    keys.add(line);
  }
  return [...keys];
}

/**
 * Compare a run with the failures expected of it.
 *
 * A step can fail for more than one reason and appear in `failures` more than
 * once. It counts once here, because the list names steps.
 */
export function evaluateExpectedFailures(
  summary: ComplianceSummaryArtifact,
  options: ExpectedFailuresOptions
): ExpectedFailuresEvaluation {
  const minPassed = options.minPassed ?? 1;
  if (!Number.isInteger(minPassed) || minPassed < 1) {
    throw new RangeError(`minPassed must be a positive integer, got ${minPassed}`);
  }

  const listed = new Set(options.expectedFailures);
  const actual = new Set(summary.failures.map(complianceFailureKey));

  const blockers: string[] = [];
  if (summary.overall_status === 'unreachable' || summary.overall_status === 'auth_required') {
    blockers.push(`the run ended ${summary.overall_status}`);
  }
  if (summary.completeness === 'timed_out') {
    blockers.push('the run timed out before every selected storyboard ran');
  }
  // A failing grade with no step behind it cannot be listed, so it cannot be
  // expected either.
  if (actual.size === 0 && (summary.overall_status === 'failing' || summary.failed > 0)) {
    blockers.push('the run failed without naming a failed step');
  }

  const expected = [...actual].filter(key => listed.has(key)).sort();
  const unexpected = [...actual].filter(key => !listed.has(key)).sort();
  const stale = [...listed].filter(key => !actual.has(key)).sort();

  return {
    met: blockers.length === 0 && unexpected.length === 0 && stale.length === 0 && summary.passed >= minPassed,
    expected,
    unexpected,
    stale,
    passed: summary.passed,
    min_passed: minPassed,
    blockers,
  };
}

/** Text block for stderr. The first line is greppable: `STORYBOARD-EXPECTATIONS met` or `… not met`. */
export function formatExpectedFailuresText(evaluation: ExpectedFailuresEvaluation): string {
  const counts = `${evaluation.passed} passed (minimum ${evaluation.min_passed}), ${evaluation.expected.length} expected failure(s)`;
  const lines = [`STORYBOARD-EXPECTATIONS ${evaluation.met ? 'met' : 'not met'}: ${counts}`];
  for (const blocker of evaluation.blockers) lines.push(`  Cannot compare: ${blocker}`);
  if (evaluation.unexpected.length > 0) {
    lines.push(`  ${evaluation.unexpected.length} failure(s) not on the list:`);
    for (const key of evaluation.unexpected) lines.push(`    + ${key}`);
  }
  if (evaluation.stale.length > 0) {
    lines.push(`  ${evaluation.stale.length} listed failure(s) did not happen. Remove each one that now passes:`);
    for (const key of evaluation.stale) lines.push(`    - ${key}`);
  }
  if (evaluation.passed < evaluation.min_passed) {
    lines.push(`  ${evaluation.min_passed - evaluation.passed} fewer step(s) passed than the minimum`);
  }
  return `${lines.join('\n')}\n`;
}
