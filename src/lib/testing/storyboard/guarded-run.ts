/**
 * How the runner applies the sandbox account guard to a storyboard run.
 *
 * Spec: runner-output-contract.yaml > sandbox_account_guard (DR-0041).
 */
import { withToolCallGuard } from '../../protocols/tool-call-guard';
import type { TestClient } from '../client';
import { accountAtPath } from './account-evidence';
import { confirmProvisionedAccounts } from './account-resolution';
import {
  isPlainObject,
  referenceIdentifiesFixture,
  requiresAccountResolution,
  storyboardAccountFixtures,
} from './account-fixtures';
import { resolveTaskName } from './agent-routing';
import { applyContextInputs, injectContext, type RunnerVariables } from './context';
import { BRAND_FROM_ACCOUNT_TASKS, type FixtureBindingRegistry } from './fixture-resolution';
import {
  activeSandboxAccountGuard,
  isReadOnlyProbe,
  SandboxAccountGuard,
  type SandboxGuardIncident,
} from './sandbox-account-guard';
import { VALIDATION_ONLY_TASK } from './loader';
import { isRunnerOwnedTask, REPLAY_WEBHOOK_VECTOR_TASK } from './runner-owned-task';
import { WEBHOOK_ASSERTION_TASKS } from './webhook-assertions';
import type { WebhookReceiver } from './webhook-receiver';
import type {
  RunnerNotice,
  Storyboard,
  StoryboardContext,
  StoryboardPhase,
  StoryboardResult,
  StoryboardRunOptions,
  StoryboardStep,
  StoryboardStepResult,
  ValidationResult,
} from './types';

/** Tasks whose own rules decide the account, so `context.account` is not added. */
const OWN_ACCOUNT_RULES: ReadonlySet<string> = new Set(['list_accounts', 'sync_accounts', 'comply_test_controller']);

/** Why this run can't use account resolution at all. Checked before the seller is contacted. */
export function accountResolutionConflict(options: StoryboardRunOptions): string | undefined {
  if (options.disable_sandbox === true || options.sandbox === false) {
    return 'This storyboard only runs against sandbox accounts, and this run asks the seller to leave its sandbox.';
  }
  if (options.agents) {
    return 'Account resolution binds the accounts of one agent, and this run routes steps to several.';
  }
  return undefined;
}

/** Run `body` under a guard when the storyboard requires one. */
export async function withStoryboardAccountGuard<T>(
  storyboard: Storyboard,
  body: () => Promise<T>,
  redact: (result: T, guard: SandboxAccountGuard) => T
): Promise<T> {
  if (!requiresAccountResolution(storyboard)) return body();
  const guard = new SandboxAccountGuard(storyboardAccountFixtures(storyboard), storyboard);
  guardForBindings.set(guard.bindings, guard);
  return withToolCallGuard(guard, async () => redact(await body(), guard));
}

/** The guard that filled a registry, so a prepared run also inherits which accounts to keep out of evidence. */
const guardForBindings = new WeakMap<FixtureBindingRegistry, SandboxAccountGuard>();

/** Give the guard what a prepared run already knows: the seller and the accounts preparation bound. */
export function adoptPreparedAccounts(
  bindings: FixtureBindingRegistry | undefined,
  options: StoryboardRunOptions
): void {
  const guard = activeSandboxAccountGuard();
  if (!guard) return;
  noteGuardedSeller(guard, options);
  const earlier = bindings && guardForBindings.get(bindings);
  if (earlier) guard.adopt(earlier);
  const bound = new Set(guard.bindings.accountBindings().map(({ fixture }) => fixture.handle));
  for (const binding of bindings?.accountBindings() ?? []) {
    if (!bound.has(binding.fixture.handle)) guard.bind(binding);
  }
}

export function noteGuardedSeller(guard: SandboxAccountGuard, options: StoryboardRunOptions): void {
  guard.noteSeller({
    tools: options.agentTools ?? options._profile?.tools,
    capabilities: options._profile?.raw_capabilities,
  });
}

/**
 * Put back the account and brand the storyboard authored.
 *
 * Request builders fill gaps from the run's brand. Here that would name an
 * account nobody confirmed, so a gap stays a gap unless `context.account` fills it.
 */
export function restoreAuthoredAccount(
  request: Record<string, unknown>,
  step: StoryboardStep,
  taskName: string,
  context: StoryboardContext,
  options: StoryboardRunOptions,
  runnerVars: RunnerVariables | undefined,
  acceptsAccount: boolean
): Record<string, unknown> {
  const source = options.request ?? step.sample_request ?? {};
  const authored = injectContext(
    {
      ...(Object.hasOwn(source, 'account') && { account: source.account }),
      ...(Object.hasOwn(source, 'brand') && { brand: source.brand }),
    },
    context,
    runnerVars
  );
  const { account: _account, brand: _brand, ...rest } = request;
  const restored = { ...rest, ...authored };
  const result = step.context_inputs?.length ? applyContextInputs(restored, step.context_inputs, context) : restored;
  if (taskName === 'comply_test_controller' && !Object.hasOwn(result, 'account')) {
    return { ...result, account: { sandbox: true } };
  }
  const mayInherit = acceptsAccount && !step.expect_error && !step.omit_account && !OWN_ACCOUNT_RULES.has(taskName);
  const inherits = mayInherit && !Object.hasOwn(result, 'account') && isPlainObject(context.account);
  const final: Record<string, unknown> = inherits ? { ...result, account: context.account } : result;
  // The reference `context.account` had before it was replaced by an ID also named the brand.
  const fromContext = inherits || source.account === '$context.account';
  const reference = fromContext && isPlainObject(final.account) ? final.account : undefined;
  const brand = activeSandboxAccountGuard()?.inheritedBrand(reference?.account_id);
  return brand && final.brand === undefined && BRAND_FROM_ACCOUNT_TASKS.has(taskName) ? { ...final, brand } : final;
}

/** A runner task that would reach the seller outside the guarded tool-call path. */
export function unguardedProbe(step: StoryboardStep, options: StoryboardRunOptions): string | undefined {
  if (step.validations?.some(validation => validation.check === 'property_list_reference')) {
    return 'property_list_reference';
  }
  // A test kit can resolve `$test_kit.auth.probe_task` to a runner probe.
  const task = resolveTaskName(step, options) ?? step.task;
  if (!isRunnerOwnedTask(task)) return undefined;
  const sendsNothing =
    task === VALIDATION_ONLY_TASK ||
    task === REPLAY_WEBHOOK_VECTOR_TASK ||
    WEBHOOK_ASSERTION_TASKS.has(task) ||
    isReadOnlyProbe(task);
  // This burst goes through the ordinary guarded client.
  return sendsNothing || task === 'expect_rate_limit_not_replayed' ? undefined : task;
}

/** Context for a dry build: a value a later step captures counts as present. */
export function contextWithPlaceholders(step: StoryboardStep, context: StoryboardContext): StoryboardContext {
  const missing = (step.context_inputs ?? []).filter(input => !Object.hasOwn(context, input.key));
  return { ...context, ...Object.fromEntries(missing.map(input => [input.key, `$context.${input.key}`])) };
}

export function unresolvedAccountValidation(description: string, expected: unknown): ValidationResult {
  return {
    check: 'unresolved_substitution',
    passed: false,
    description,
    json_pointer: null,
    expected,
    actual: null,
    schema_id: null,
    schema_url: null,
  };
}

const INCIDENT_ACTUAL = {
  revoked: 'an account that is not a sandbox account',
  response_account: 'another account',
  unchecked: 'a response that could not be checked',
};

/** The validation a guard incident adds to its step. */
export function incidentValidation(incident: SandboxGuardIncident): ValidationResult {
  if (incident.kind === 'blocked') return unresolvedAccountValidation(incident.detail, incident.expected);
  return {
    check: 'sandbox_account_guard',
    passed: false,
    description: incident.detail,
    json_pointer: null,
    expected: 'only confirmed sandbox accounts',
    actual: INCIDENT_ACTUAL[incident.kind],
    schema_id: null,
    schema_url: null,
  };
}

/** One notice for each account a provisioning request may have opened outside the sandbox. */
export function takeProvisioningNotices(guard: SandboxAccountGuard, storyboardId: string): RunnerNotice[] {
  return guard.takeProvisioningProblems().map(problem => {
    const party = problem.party ? ` (${problem.party})` : '';
    const account = problem.accountId ? `account ${problem.accountId}` : `an account with no known ID${party}`;
    const fixture = problem.handle ? ` for fixture ${problem.handle}` : '';
    return {
      severity: 'info',
      code: 'production_account_may_have_been_opened',
      message: `A production account may have been opened${fixture}: ${problem.detail}. Check ${account} with the seller.`,
      subject: problem.accountId ?? problem.handle ?? problem.party ?? storyboardId,
      storyboard_ids: [storyboardId],
    };
  });
}

/** Whether a missing controller skips only the steps that need it (`controller_step_cascade_exemption`). */
export function exemptsControllerSteps(storyboard: Storyboard): boolean {
  return requiresAccountResolution(storyboard) && !storyboard.requires?.includes('controller');
}

/** Phases that skip whole because they depend on a phase with a controller step. */
export function phasesNeedingController(storyboard: Storyboard): ReadonlySet<string> {
  const needing = new Set<string>();
  const hasControllerStep = (phase: StoryboardPhase) =>
    phase.steps.some(step => step.requires_tool === 'comply_test_controller');
  const direct = new Set(storyboard.phases.filter(hasControllerStep).map(phase => phase.id));
  for (let grew = true; grew; ) {
    grew = false;
    for (const phase of storyboard.phases) {
      if (needing.has(phase.id) || !phase.depends_on?.some(id => direct.has(id) || needing.has(id))) continue;
      needing.add(phase.id);
      grew = true;
    }
  }
  return needing;
}

/** Remember which captured values came from inside an account record: a number can't be recognised later. */
function noteCaptures(
  guard: SandboxAccountGuard,
  step: StoryboardStep,
  before: StoryboardContext,
  { context, response }: StoryboardStepResult
): void {
  for (const { key, path } of step.context_outputs ?? []) {
    if (path && context[key] !== before[key]) guard.noteCapture(key, accountAtPath(response, path), context[key]);
  }
}

/**
 * Later steps inherit `context.account`, which a `sync_accounts` step sets from
 * its first row. The row's fields need not match any reference the guard knows:
 * a seller fills in a default currency. So the account goes in by ID, and only
 * once it is confirmed.
 */
function inheritConfirmedAccount(
  guard: SandboxAccountGuard,
  step: StoryboardStep,
  before: StoryboardContext,
  { context, response }: StoryboardStepResult
): void {
  if (context.account === before.account || step.context_outputs?.some(({ key }) => key === 'account')) return;
  const id = accountAtPath(response, 'accounts[0].account_id');
  const { account: earlier } = before;
  const same = guard.bindings
    .accountBindings()
    .some(({ fixture, accountId }) => accountId === id && referenceIdentifiesFixture(earlier, fixture));
  if (id !== undefined && guard.isConfirmed(id) && !same) {
    guard.noteInheritedBrand(id, context.account);
    Reflect.set(context, 'account', { account_id: id });
  } else if (earlier !== undefined) {
    Reflect.set(context, 'account', earlier);
  } else {
    Reflect.deleteProperty(context, 'account');
  }
}

function noteReceived(guard: SandboxAccountGuard, receiver: WebhookReceiver): void {
  const received = [...receiver.all(), ...receiver.challenges(), ...(receiver.refused?.() ?? [])];
  guard.noteWebhooks(received, receiver.dropped?.());
}

/** Webhooks that arrived after the last step. Nothing more is sent, but the run still answers for them. */
export function checkLateWebhooks(result: StoryboardResult, receiver: WebhookReceiver): StoryboardResult {
  const guard = activeSandboxAccountGuard();
  if (!guard) return result;
  noteReceived(guard, receiver);
  const incidents = guard.takeIncidents();
  if (incidents.length === 0) return result;
  const id = 'sandbox_account_guard';
  const step: StoryboardStepResult = {
    storyboard_id: result.storyboard_id,
    step_id: id,
    phase_id: id,
    title: 'Use only confirmed sandbox accounts',
    task: incidents[0]!.toolName,
    passed: false,
    duration_ms: 0,
    validations: incidents.map(incidentValidation),
    context: {},
    extraction: { path: 'none' },
    error: incidents.map(incident => incident.detail).join('; '),
  };
  const phase = { phase_id: id, phase_title: 'Webhooks received after the last step', passed: false, duration_ms: 0 };
  return {
    ...result,
    overall_passed: false,
    failed_count: result.failed_count + 1,
    phases: [...result.phases, { ...phase, steps: [step] }],
  };
}

/**
 * Run one step under the guard.
 *
 * An incident fails the step whatever it was graded, and nothing it produced
 * reaches a later step: an ID from another account could otherwise be used
 * with the sandbox account.
 */
export async function runGuardedStep(
  guard: SandboxAccountGuard,
  step: StoryboardStep,
  run: {
    client: TestClient;
    storyboardId: string;
    phaseId: string;
    context: StoryboardContext;
    contextProvenance?: Map<string, unknown>;
    options: StoryboardRunOptions;
    webhookReceiver?: WebhookReceiver;
    /** The next step as it looks with the context that is left. */
    preview: (context: StoryboardContext) => StoryboardStepResult['next'];
  },
  execute: () => Promise<StoryboardStepResult>
): Promise<StoryboardStepResult> {
  const { context, contextProvenance, storyboardId } = run;
  const base: StoryboardStepResult = {
    storyboard_id: storyboardId,
    step_id: step.id,
    phase_id: run.phaseId,
    title: step.title,
    task: step.task,
    passed: false,
    duration_ms: 0,
    validations: [],
    context,
    extraction: { path: 'none' },
  };
  const noteWebhooks = () => {
    if (run.webhookReceiver) noteReceived(guard, run.webhookReceiver);
  };
  // One may have arrived since the last step and named another account.
  noteWebhooks();
  const late = guard.takeIncidents();
  if (late.length > 0) {
    const error = late.map(incident => incident.detail).join('; ');
    return { ...base, validations: late.map(incidentValidation), error };
  }
  if (guard.stopped) {
    const detail = `Skipped: nothing more is sent for this storyboard. ${guard.stopped}.`;
    return {
      ...base,
      skipped: true,
      skip_reason: 'prerequisite_failed',
      skip: { reason: 'prerequisite_failed', detail },
      error: detail,
    };
  }
  const probe = unguardedProbe(step, run.options);
  if (probe) {
    const detail = `${probe} was not sent: the runner cannot tie this check to a confirmed sandbox account`;
    return { ...base, validations: [unresolvedAccountValidation(detail, 'account')], error: detail };
  }

  const before = { ...context };
  const provenanceBefore = new Map(contextProvenance);
  guard.takeOtherAccountInError();
  const result = await execute();
  const errorNamesOther = guard.takeOtherAccountInError();
  noteWebhooks();
  await confirmProvisionedAccounts(run.client, run.options, guard);
  const notices = takeProvisioningNotices(guard, storyboardId);
  const reported = notices.length > 0 ? { ...result, notices: [...(result.notices ?? []), ...notices] } : result;
  const incidents = guard.takeIncidents();
  const restore = (target: StoryboardContext, key: string): void => {
    if (!Object.hasOwn(before, key)) Reflect.deleteProperty(target, key);
    else if (target[key] !== before[key]) Reflect.set(target, key, before[key]);
    if (provenanceBefore.has(key)) contextProvenance?.set(key, provenanceBefore.get(key));
    else contextProvenance?.delete(key);
  };
  if (incidents.length === 0) {
    noteCaptures(guard, step, before, result);
    // An expected error can carry an ID from the account it names. That must not reach a later request.
    if (errorNamesOther) {
      const generated = new Set((step.context_outputs ?? []).filter(({ path }) => !path).map(({ key }) => key));
      for (const key of new Set([...Object.keys(before), ...Object.keys(result.context)])) {
        if (!generated.has(key)) restore(result.context, key);
      }
      return { ...reported, ...(reported.next && { next: run.preview(result.context) }) };
    }
    if (step.task === 'sync_accounts') inheritConfirmedAccount(guard, step, before, result);
    return reported;
  }

  const changed = [context, before].flatMap(Object.keys);
  for (const key of [...changed, ...provenanceBefore.keys(), ...(contextProvenance?.keys() ?? [])]) {
    restore(context, key);
  }
  // What the step took from the response can only be shown when every account in it is known.
  const shown = guard.missesAccounts
    ? { ...base, duration_ms: result.duration_ms, ...(notices.length > 0 && { notices }) }
    : reported;
  const { skipped: _skipped, skip_reason: _skipReason, skip: _skip, ...graded } = shown;
  return {
    ...graded,
    passed: false,
    context,
    ...(reported.next && { next: run.preview(context) }),
    extraction: { path: 'none' },
    validations: [...graded.validations, ...incidents.map(incidentValidation)],
    error: incidents.map(incident => incident.detail).join('; '),
  };
}
