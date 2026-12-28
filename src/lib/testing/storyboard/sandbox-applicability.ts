/**
 * Sandbox-account applicability.
 *
 * A seller advertises sandbox support with `account.sandbox` in
 * `get_adcp_capabilities`. When it declares `account.sandbox: false` it has
 * told the buyer it has no sandbox accounts: a correct production seller
 * refuses `sync_accounts` with `sandbox: true`, a natural-key account carrying
 * `sandbox: true`, and every `comply_test_controller` call (the controller's
 * sandbox gate applies to every scenario). Running a storyboard that needs a
 * sandbox account against that seller and grading the refusal as a failure
 * grades correct behavior as wrong, so such storyboards and phases are graded
 * `not_applicable` instead.
 *
 * Only an explicit `false` gates. An agent that declares `account.sandbox:
 * true`, or does not declare the field at all, runs exactly as before. The
 * schema documents `default: false` and the sandbox guide reads an undeclared
 * field as "not supported", but treating absence as a refusal would take
 * most of the suite away from every agent that simply never filled in the
 * `account` block; that decision is deliberately left out of this gate.
 *
 * "Needs a sandbox account" is decided from what the storyboard authors, so a
 * verdict never depends on a seller response:
 *
 *   - `fixtures.accounts[]` declaring `sandbox: true` (bare or under
 *     `fixture`). Fixtures are storyboard-wide setup, so the whole storyboard
 *     is not applicable.
 *   - a step whose `sample_request` (or `rate_limit_trip` target request)
 *     carries `sandbox: true` anywhere: `account.sandbox`,
 *     `sync_accounts.accounts[].sandbox`, the `list_accounts` /
 *     `request_account` top-level `sandbox`, a controller `params.fixture`.
 *     `sandbox` is only ever the sandbox-account selector in AdCP requests.
 *   - any `comply_test_controller` step: the runner always sends it a sandbox
 *     account, and the seller MUST refuse one it has not recorded as sandbox.
 *
 * A phase containing such a step is not applicable, and so is every
 * executable phase after it: later phases build on the account, media buy or
 * seeded state the skipped phase would have produced, and running them
 * against state that was never created turns a correct refusal into a
 * cascade of failures. When every executable phase is gated the storyboard
 * itself is not applicable.
 */
import type { Storyboard, StoryboardPhase, StoryboardStep } from './types';

/** The step task whose every call targets a sandbox account. */
const SANDBOX_ONLY_TASK = 'comply_test_controller';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** True when `value` carries a `sandbox: true` key at any depth. */
function carriesSandboxTrue(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (Array.isArray(value)) return value.some(entry => carriesSandboxTrue(entry, depth + 1));
  if (!isPlainRecord(value)) return false;
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'sandbox' && entry === true) return true;
    if (carriesSandboxTrue(entry, depth + 1)) return true;
  }
  return false;
}

/**
 * True when the agent's raw `get_adcp_capabilities` response explicitly
 * declares `account.sandbox: false`. Absent, non-boolean or `true` values
 * return false.
 */
export function agentDeclaresNoSandbox(rawCapabilities: unknown): boolean {
  if (!isPlainRecord(rawCapabilities)) return false;
  const account = rawCapabilities.account;
  return isPlainRecord(account) && account.sandbox === false;
}

/** True when this step, as authored, targets or provisions a sandbox account. */
export function stepNeedsSandboxAccount(step: StoryboardStep): boolean {
  if (step.task === SANDBOX_ONLY_TASK) return true;
  if (carriesSandboxTrue(step.sample_request)) return true;
  const trip = step.rate_limit_trip as { trip_target_sample_request?: unknown } | undefined;
  return carriesSandboxTrue(trip?.trip_target_sample_request);
}

/** True when `fixtures.accounts[]` declares a sandbox account. */
export function storyboardFixturesNeedSandboxAccount(storyboard: Storyboard): boolean {
  const accounts = storyboard.fixtures?.accounts;
  if (!Array.isArray(accounts)) return false;
  return accounts.some(entry => {
    if (!isPlainRecord(entry)) return false;
    const fixture = isPlainRecord(entry.fixture) ? entry.fixture : entry;
    return fixture.sandbox === true;
  });
}

/**
 * Callers include the exported bundle grader, which accepts caller-built
 * storyboards, so a phase without `steps` (or a storyboard without `phases`)
 * reads as empty rather than throwing.
 */
function stepsOf(phase: StoryboardPhase): StoryboardStep[] {
  return Array.isArray(phase.steps) ? phase.steps : [];
}

function phasesOf(storyboard: Storyboard): StoryboardPhase[] {
  return Array.isArray(storyboard.phases) ? storyboard.phases : [];
}

function phaseNeedsSandboxAccount(phase: StoryboardPhase): StoryboardStep | undefined {
  return stepsOf(phase).find(stepNeedsSandboxAccount);
}

function describeStep(phase: StoryboardPhase, step: StoryboardStep): string {
  if (step.task === SANDBOX_ONLY_TASK) {
    return `step "${step.id}" in phase "${phase.id}" calls comply_test_controller, which only operates on sandbox accounts`;
  }
  return `step "${step.id}" (${step.task}) in phase "${phase.id}" targets a sandbox account (sandbox: true)`;
}

const DECLARATION = 'the agent declares account.sandbox: false in get_adcp_capabilities';

/** Every not-applicable detail this module produces starts with this text. */
const SANDBOX_GATE_DETAIL_PREFIX = `Not applicable: ${DECLARATION}`;

/**
 * True when `detail` is a not-applicable detail produced by this sandbox
 * gate, so the runner can report the skip as `sandbox_unsupported` rather
 * than `capability_unsupported`. Details are only ever built here, so the
 * prefix is exact; a combined detail that also names an authored capability
 * predicate does not match and keeps the capability reason.
 */
export function isSandboxGateDetail(detail: unknown): boolean {
  return typeof detail === 'string' && detail.startsWith(SANDBOX_GATE_DETAIL_PREFIX);
}

/**
 * Static analysis: which phases need a sandbox account (directly, or because
 * an earlier phase did), with a human-readable reason for each. Independent of
 * the agent's declaration; callers gate on {@link agentDeclaresNoSandbox}.
 */
export function collectSandboxDependentPhases(storyboard: Storyboard): Map<string, string> {
  const gated = new Map<string, string>();
  let cause: string | undefined;
  for (const phase of phasesOf(storyboard)) {
    if (stepsOf(phase).length === 0) continue;
    const step = phaseNeedsSandboxAccount(phase);
    if (step) {
      const reason = describeStep(phase, step);
      gated.set(
        phase.id,
        `${SANDBOX_GATE_DETAIL_PREFIX}, and ${reason}. ` +
          'A seller without sandbox accounts correctly refuses that request.'
      );
      cause ??= `phase "${phase.id}"`;
      continue;
    }
    if (cause !== undefined) {
      gated.set(
        phase.id,
        `${SANDBOX_GATE_DETAIL_PREFIX}, and this phase builds on ${cause}, which needs a sandbox account.`
      );
    }
  }
  return gated;
}

/**
 * Static root verdict reason: why the whole storyboard needs a sandbox
 * account, or `null` when at most some phases do.
 */
export function storyboardRootSandboxReason(storyboard: Storyboard): string | null {
  if (storyboardFixturesNeedSandboxAccount(storyboard)) {
    return (
      `${SANDBOX_GATE_DETAIL_PREFIX}, and this storyboard's fixtures provision a sandbox account ` +
      '(fixtures.accounts[] with sandbox: true). A seller without sandbox accounts correctly refuses it.'
    );
  }
  const executable = phasesOf(storyboard).filter(phase => stepsOf(phase).length > 0);
  if (executable.length === 0) return null;
  const gated = collectSandboxDependentPhases(storyboard);
  if (!executable.every(phase => gated.has(phase.id))) return null;
  const first = executable.find(phase => phaseNeedsSandboxAccount(phase) !== undefined)!;
  return (
    `${SANDBOX_GATE_DETAIL_PREFIX}, and every phase of this storyboard needs a sandbox account ` +
    `(${describeStep(first, phaseNeedsSandboxAccount(first)!)}). A seller without sandbox accounts correctly refuses it.`
  );
}

/** True when the storyboard has any sandbox-dependent phase or fixture. */
export function storyboardNeedsSandboxAccount(storyboard: Storyboard): boolean {
  return storyboardFixturesNeedSandboxAccount(storyboard) || collectSandboxDependentPhases(storyboard).size > 0;
}

/**
 * Root gate: the not-applicable detail for a storyboard the declared
 * `account.sandbox: false` takes out of scope, or `null` to run it.
 */
export function evaluateStoryboardSandboxGate(storyboard: Storyboard, rawCapabilities: unknown): string | null {
  if (!agentDeclaresNoSandbox(rawCapabilities)) return null;
  return storyboardRootSandboxReason(storyboard);
}

/**
 * Phase gate: per-phase not-applicable details under a declared
 * `account.sandbox: false`. Empty when the agent did not declare `false`.
 */
export function collectPhaseSandboxSkipDetails(storyboard: Storyboard, rawCapabilities: unknown): Map<string, string> {
  if (!agentDeclaresNoSandbox(rawCapabilities)) return new Map();
  return collectSandboxDependentPhases(storyboard);
}
