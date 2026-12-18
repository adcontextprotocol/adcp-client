/**
 * Webhook-assertion pseudo-tasks.
 *
 * Four step `task` values graded by observing the runner's webhook
 * receiver rather than by calling the agent:
 *
 *   - `expect_webhook`
 *       Assert at least one matching webhook arrived carrying a
 *       well-formed `idempotency_key`. Optional: body-schema validation and
 *       max-deliveries-per-logical-event cap (catches duplicate-side-effect
 *       bugs on replay).
 *
 *   - `expect_no_webhook`
 *       Assert that no matching webhook arrives during the observation
 *       window. Resolves as soon as an unexpected delivery is observed.
 *
 *   - `expect_webhook_retry_keys_stable`
 *       Configure the receiver to reject the first N deliveries with 5xx so
 *       the sender retries, then assert every delivery within the window
 *       carries the byte-identical `idempotency_key` (a key rotation across
 *       retries breaks at-least-once delivery semantics).
 *
 *   - `expect_webhook_signature_valid`
 *       Verify the captured delivery under the selected webhook signing profile.
 *
 * Spec: adcontextprotocol/adcp#2431 (storyboard-schema.yaml webhook section).
 */

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { webhookObservationKeys } from './webhook-receiver';
import { injectContext, type RunnerVariables } from './context';
import type {
  HttpProbeResult,
  RunnerExtractionRecord,
  RunnerRequestRecord,
  SchemaValidationError,
  Storyboard,
  StoryboardContext,
  StoryboardRunOptions,
  StoryboardStep,
  StoryboardStepPreview,
  StoryboardStepResult,
  ValidationResult,
  WebhookAssertionErrorCode,
} from './types';
import { WEBHOOK_IDEMPOTENCY_KEY_PATTERN } from './types';
import type { CapturedWebhook, RetryReplayPolicy, WebhookFilter, WebhookReceiver } from './webhook-receiver';
import { verifyWebhookSignature } from '../../signing/webhook-verifier';
import { WebhookSignatureError } from '../../signing/errors';
import { canonicalAgentOrigin } from '../../signing/agent-resolver/canonicalize';
import { selectSignatureProfile, verifyWebBotAuth, WEB_BOT_AUTH_PROFILE } from '../../signing/web-bot-auth';
import { InMemoryReplayStore, type ReplayStore } from '../../signing/replay';
import { InMemoryRevocationStore, type RevocationStore } from '../../signing/revocation';
import type { RequestLike } from '../../signing/canonicalize';
import { getSchemaDocumentByRef, getSchemaValidatorByRef } from '../../validation/schema-loader';
import { ADCP_VERSION } from '../../version';
import { ConfigurationError } from '../../errors';
import type { AgentProfile } from '../types';
import { isAdcpVersionAtLeast } from '../../utils/adcp-version-config';

const RUN_STATE_REPLAY_KEY = '__webhook_signing_replay_store';
const RUN_STATE_REVOCATION_KEY = '__webhook_signing_revocation_store';
const SCHEMA_URL_BASE = 'https://adcontextprotocol.org';

/**
 * Return a replay store that's shared for the rest of this run, so a
 * replayed `(keyid, nonce)` across two deliveries of the same event is
 * detected. Lazy-constructed on first use so runs without signature
 * assertions pay zero cost. Explicit caller-supplied stores take
 * precedence — operators who want durable cross-run detection wire their
 * own store via `options.webhook_signing.replayStore`.
 */
function getSharedReplayStore(runnerVars: RunnerVariables, override: ReplayStore | undefined): ReplayStore {
  if (override) return override;
  const existing = runnerVars.runState.get(RUN_STATE_REPLAY_KEY);
  if (existing) return existing as ReplayStore;
  const store = new InMemoryReplayStore();
  runnerVars.runState.set(RUN_STATE_REPLAY_KEY, store);
  return store;
}

function getSharedRevocationStore(runnerVars: RunnerVariables, override: RevocationStore | undefined): RevocationStore {
  if (override) return override;
  const existing = runnerVars.runState.get(RUN_STATE_REVOCATION_KEY);
  if (existing) return existing as RevocationStore;
  const store = new InMemoryRevocationStore();
  runnerVars.runState.set(RUN_STATE_REVOCATION_KEY, store);
  return store;
}

export const WEBHOOK_ASSERTION_TASKS: Set<string> = new Set([
  'expect_webhook',
  'expect_no_webhook',
  'expect_webhook_retry_keys_stable',
  'expect_webhook_signature_valid',
]);

const DEFAULT_TIMEOUT_SECONDS = 30;
const DEFAULT_NO_WEBHOOK_TIMEOUT_SECONDS = 5;
// Leave enough headroom for setup/report serialization inside the documented
// 120-second isolated-run budget, even when a remote receiver is unreachable.
const DEFAULT_RETRY_REPLAY_TIMEOUT_SECONDS = 60;
const DEFAULT_RETRY_COUNT = 3;
const DEFAULT_RETRY_HTTP_STATUS = 503;
const DEFAULT_MIN_DELIVERIES = 2;

function webhookTimeoutDetail(receiver: WebhookReceiver, base: string): string {
  if (receiver.all().length > 0 || receiver.challenges().length > 0) return base;
  const bindHost = receiver.bind_host ?? 'the configured local address';
  if (receiver.mode === 'loopback_mock') {
    return `${base} No request reached the receiver bound to ${bindHost}; an out-of-process agent must use webhook_receiver.mode="proxy_url".`;
  }
  return `${base} No request reached the receiver bound to ${bindHost}; verify that the advertised callback URL routes to this container and bind address.`;
}
const DEFAULT_WEBHOOK_SIGNING_TAG = 'adcp/webhook-signing/v1';

/**
 * Caps on storyboard-declared knobs. Storyboards are data; treat their
 * fields as untrusted when they drive network behavior against a real
 * seller. A typo'd `retry_trigger.count: 1_000_000` would otherwise turn
 * the runner into a DoS amplifier; a `timeout_seconds: 86400` would wedge
 * CI for a day. Clamps here fail-safe (use the max, don't reject) so a
 * compliance run never dies on a storyboard author's fat-fingered YAML.
 */
const MAX_RETRY_REPLAY_COUNT = 10;
const MAX_TIMEOUT_SECONDS = 300;
/** HTTP statuses the retry-replay policy may return. 429 + 5xx are the
 * shapes any conformant at-least-once sender treats as retryable. */
const ALLOWED_RETRY_HTTP_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);

function clampTimeoutSeconds(raw: number | undefined, fallback: number): number {
  const resolved = typeof raw === 'number' && raw > 0 ? raw : fallback;
  return Math.min(resolved, MAX_TIMEOUT_SECONDS);
}

function clampRetryPolicy(spec: { count?: number; http_status?: number } | undefined): {
  count: number;
  http_status: number;
} {
  const requestedCount = spec?.count ?? DEFAULT_RETRY_COUNT;
  const count = Math.max(1, Math.min(requestedCount, MAX_RETRY_REPLAY_COUNT));
  const requestedStatus = spec?.http_status ?? DEFAULT_RETRY_HTTP_STATUS;
  const http_status = ALLOWED_RETRY_HTTP_STATUSES.has(requestedStatus) ? requestedStatus : DEFAULT_RETRY_HTTP_STATUS;
  return { count, http_status };
}

interface WebhookAssertionRunState {
  stepRequestStarts?: Map<string, string>;
  contributions: Set<string>;
  priorStepResults: Map<string, StoryboardStepResult>;
  priorProbes: Map<string, HttpProbeResult>;
  agentUrl: string;
  agentProfile?: AgentProfile;
  webhookReceiver?: WebhookReceiver;
  runnerVars?: RunnerVariables;
}

interface FlatStep {
  step: StoryboardStep;
  phaseId: string;
  globalIndex: number;
}

function collectNotificationConfigs(
  value: unknown,
  configs: Record<string, unknown>[] = []
): Record<string, unknown>[] {
  if (!value || typeof value !== 'object') return configs;
  if (Array.isArray(value)) {
    for (const item of value) collectNotificationConfigs(item, configs);
    return configs;
  }
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.notification_configs)) {
    for (const config of record.notification_configs) {
      if (config && typeof config === 'object' && !Array.isArray(config)) {
        const account = record.account as Record<string, unknown> | undefined;
        configs.push({ ...(config as Record<string, unknown>), account_id: account?.account_id });
      }
    }
  }
  for (const nested of Object.values(record)) collectNotificationConfigs(nested, configs);
  return configs;
}

interface NotificationRegistrationGroup {
  scope: string;
  accountId?: string;
  agentLevel: boolean;
  configs: Record<string, unknown>[];
}

/** Actual wire registration groups; clearing a group shadows its older subscribers. */
function notificationRegistrationGroups(task: string, value: unknown): NotificationRegistrationGroup[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const payload = value as Record<string, unknown>;
  const groups: NotificationRegistrationGroup[] = [];
  const add = (value: unknown, agentLevel: boolean) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const record = value as Record<string, unknown>;
    if (!Array.isArray(record.notification_configs)) return;
    const account =
      record.account && typeof record.account === 'object' && !Array.isArray(record.account)
        ? (record.account as Record<string, unknown>)
        : record;
    const accountId = account.account_id;
    const brand = account.brand ?? payload.brand;
    const brandDomain = brand && typeof brand === 'object' ? (brand as Record<string, unknown>).domain : brand;
    const countries = brand && typeof brand === 'object' ? (brand as Record<string, unknown>).countries : undefined;
    const unit = account.operator_unit;
    const unitId = unit && typeof unit === 'object' ? (unit as Record<string, unknown>).id : unit;
    const scope = agentLevel
      ? 'agent'
      : typeof accountId === 'string'
        ? JSON.stringify(['account', accountId])
        : JSON.stringify([
            'account',
            typeof brandDomain === 'string' ? brandDomain.toLowerCase() : null,
            brand && typeof brand === 'object' ? ((brand as Record<string, unknown>).brand_id ?? null) : null,
            Array.isArray(countries) ? [...(countries as string[])].sort() : null,
            typeof account.operator === 'string' ? account.operator.toLowerCase() : null,
            unitId ?? null,
            account.currency ?? null,
            account.timezone ?? null,
            account.sandbox ?? false,
          ]);
    groups.push({
      scope,
      ...(typeof accountId === 'string' && { accountId }),
      agentLevel,
      configs: record.notification_configs.filter(
        (config): config is Record<string, unknown> => !!config && typeof config === 'object' && !Array.isArray(config)
      ),
    });
  };
  if (task === 'sync_agent_notification_configs') add(payload, true);
  else if (task === 'sync_accounts') {
    if (Array.isArray(payload.accounts)) for (const account of payload.accounts) add(account, false);
    else add(payload, false);
  }
  return groups;
}

function registeredNotificationConfig(
  priors: Iterable<StoryboardStepResult>,
  subscriberId: string,
  accountId: unknown
): { config?: Record<string, unknown>; known: boolean } {
  const replaced = new Set<string>();
  let known = false;
  for (const prior of [...priors].reverse()) {
    if (!prior.passed || prior.skipped || prior.expect_error || prior.adcp_error) continue;
    const payload = prior.request?.payload as Record<string, unknown> | undefined;
    const response =
      prior.response && typeof prior.response === 'object' ? (prior.response as Record<string, unknown>) : undefined;
    if (
      payload?.dry_run === true ||
      response?.dry_run === true ||
      response?.adcp_error ||
      (prior.task === 'sync_accounts' &&
        !Array.isArray(response?.accounts) &&
        Array.isArray(response?.errors) &&
        response.errors.length > 0) ||
      response?.success === false ||
      response?.action === 'failed' ||
      response?.action === 'error'
    )
      continue;
    for (const group of notificationRegistrationGroups(prior.task, payload)) {
      const scopes = [group.scope];
      if (!group.agentLevel && Array.isArray(response?.accounts)) {
        const results = response.accounts.filter(
          (value): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
        );
        const result = results.find(value =>
          notificationRegistrationGroups('sync_accounts', {
            accounts: [
              {
                ...value,
                ...(!group.accountId && { account: value.account ?? { ...value, account_id: undefined } }),
                notification_configs: [],
              },
            ],
          }).some(candidate => candidate.scope === group.scope)
        );
        const failed = (value: Record<string, unknown>) =>
          value.action === 'error' ||
          value.action === 'failed' ||
          (Array.isArray(value.errors) && value.errors.length > 0);
        if (result && failed(result)) continue;
        if (typeof result?.account_id === 'string') {
          group.accountId ??= result.account_id;
          scopes.push(JSON.stringify(['account', result.account_id]));
        }
        // An ambiguous partial batch cannot prove this replacement persisted.
        // Shadow its old state rather than resurrecting an earlier subscriber.
        if (!result && results.some(failed)) {
          replaced.add(group.scope);
          continue;
        }
      }
      const config = group.configs.find(
        candidate =>
          candidate.subscriber_id === subscriberId &&
          (accountId === undefined || group.agentLevel || group.accountId === accountId)
      );
      if (config) known = true;
      if (scopes.some(scope => replaced.has(scope))) continue;
      for (const scope of scopes) replaced.add(scope);
      if (config) return { config, known: true };
    }
  }
  return { known };
}

function notificationSetupMatchesAssertion(setup: StoryboardStep, assertion: StoryboardStep): boolean {
  const configs = collectNotificationConfigs(setup.sample_request);
  if (configs.length === 0) return false;
  const filter =
    assertion.filter && typeof assertion.filter === 'object'
      ? (assertion.filter as Record<string, unknown>)
      : undefined;
  const body = filter?.body && typeof filter.body === 'object' ? (filter.body as Record<string, unknown>) : undefined;
  const subscriberId = filter?.subscriber_id ?? body?.subscriber_id;
  const eventType = filter?.notification_type ?? body?.notification_type ?? filter?.event ?? body?.event;

  // A setup failure is only an implicit prerequisite when the assertion names
  // a subscriber or event configured by that setup. Other webhook assertions
  // retain their own trigger dependency and cannot be masked by an unrelated
  // failed registration elsewhere in the storyboard.
  if (typeof subscriberId !== 'string' && typeof eventType !== 'string') return false;
  return configs.some(config => {
    const subscriberMatches = typeof subscriberId !== 'string' || config.subscriber_id === subscriberId;
    const eventMatches =
      typeof eventType !== 'string' || (Array.isArray(config.event_types) && config.event_types.includes(eventType));
    return subscriberMatches && eventMatches;
  });
}

function failedNotificationSetup(
  step: StoryboardStep,
  allSteps: FlatStep[],
  priorStepResults: Map<string, StoryboardStepResult>
): StoryboardStepResult | undefined {
  const currentIndex = allSteps.find(entry => entry.step.id === step.id)?.globalIndex ?? Number.POSITIVE_INFINITY;
  const setup = [...allSteps]
    .reverse()
    .find(
      entry =>
        entry.globalIndex < currentIndex &&
        (entry.step.task === 'sync_accounts' || entry.step.task === 'sync_agent_notification_configs') &&
        notificationSetupMatchesAssertion(entry.step, step)
    );
  if (!setup) return undefined;
  const result = priorStepResults.get(setup.step.id);
  return result && (result.skipped || !result.passed) ? result : undefined;
}

type GetNextPreview = (currentStepId: string) => StoryboardStepPreview | undefined;

/**
 * Pre-mint operation ids and install retry-replay policies for every
 * `expect_webhook_retry_keys_stable` step declared by the storyboard.
 *
 * Called once at runStoryboard init — ordering matters: the receiver must
 * be armed BEFORE the triggering step runs or the first delivery will be
 * accepted and the sender won't retry.
 */
export function armWebhookAssertions(
  storyboard: Storyboard,
  runnerVars: RunnerVariables,
  receiver: WebhookReceiver
): void {
  for (const phase of storyboard.phases) {
    for (const step of phase.steps) {
      if (step.task !== 'expect_webhook_retry_keys_stable') continue;
      if (!step.triggered_by) continue;

      // Pre-mint operation_id so the triggering step's {{runner.webhook_url:<id>}}
      // expansion matches the retry-policy key here.
      let opId = runnerVars.stepOperationIds.get(step.triggered_by);
      if (!opId) {
        opId = randomUUID();
        runnerVars.stepOperationIds.set(step.triggered_by, opId);
      }
      const policy: RetryReplayPolicy = clampRetryPolicy(step.retry_trigger);
      receiver.set_retry_replay({ step_id: step.triggered_by, operation_id: opId }, policy);
    }
  }
}

/**
 * Dispatch any of the four webhook-assertion pseudo-tasks.
 *
 * Called by runner.executeStep when the step's `task` is in
 * `WEBHOOK_ASSERTION_TASKS`. Every path returns a `StoryboardStepResult`
 * with validations that carry the spec error codes in `actual.code`.
 */
export async function executeWebhookAssertionStep(
  step: StoryboardStep,
  phaseId: string,
  context: StoryboardContext,
  allSteps: FlatStep[],
  options: StoryboardRunOptions,
  runState: WebhookAssertionRunState,
  getNextPreview?: GetNextPreview
): Promise<StoryboardStepResult> {
  const start = Date.now();
  const next = getNextPreview?.(step.id);
  const requestRecord: RunnerRequestRecord = {
    transport: 'http',
    operation: step.task,
    payload: null,
  };
  const extraction: RunnerExtractionRecord = { path: 'none', note: 'webhook-assertion step' };

  // `requires_contract` skip — assertion opts out cleanly when the harness
  // contract the author depended on isn't configured on this runner.
  if (step.requires_contract) {
    const contracts = new Set(options.contracts ?? []);
    if (!contracts.has(step.requires_contract)) {
      return skippedResult(step, phaseId, context, start, {
        skip_reason: 'unsatisfied_contract',
        detail: `Test-kit contract "${step.requires_contract}" is not configured on this runner.`,
        ...(step.task === 'expect_webhook_signature_valid' &&
          step.requires_contract === 'webhook_receiver_runner' && { requirement: 'webhook_receiver' }),
        extraction,
        request: requestRecord,
        next,
      });
    }
  }

  if (!runState.webhookReceiver || !runState.runnerVars) {
    // Webhook receiver isn't enabled — equivalent to "contract not in scope"
    // for compliance reports. Grade as not_applicable, not fail.
    return skippedResult(step, phaseId, context, start, {
      skip_reason: 'unsatisfied_contract',
      detail:
        `Step "${step.task}" requires an ephemeral webhook receiver. Pass ` +
        '`webhook_receiver` on runStoryboard options or use `--webhook-receiver` on the CLI.',
      ...(step.task === 'expect_webhook_signature_valid' && { requirement: 'webhook_receiver' }),
      extraction,
      request: requestRecord,
      next,
    });
  }

  const failedSetup = failedNotificationSetup(step, allSteps, runState.priorStepResults);
  if (failedSetup) {
    return skippedResult(step, phaseId, context, start, {
      skip_reason: 'prerequisite_failed',
      detail: `Notification setup step "${failedSetup.step_id}" did not complete successfully.`,
      extraction,
      request: requestRecord,
      next,
    });
  }

  // If the triggering step failed or was skipped, there's no webhook to
  // observe — surface as prerequisite_failed rather than timing out.
  if (step.triggered_by) {
    const prior = runState.priorStepResults.get(step.triggered_by);
    if (!prior || prior.skipped || !prior.passed) {
      return skippedResult(step, phaseId, context, start, {
        skip_reason: 'prerequisite_failed',
        detail: prior
          ? `Triggering step "${step.triggered_by}" did not complete successfully.`
          : `Triggering step "${step.triggered_by}" has no prior result.`,
        extraction,
        request: requestRecord,
        next,
      });
    }
  }

  const receiver = runState.webhookReceiver;
  const runnerVars = runState.runnerVars;
  const filter = buildFilter(step, context, runnerVars);
  let observedChanges: Set<string> | undefined;
  let subscriptionFailure: ReturnType<typeof singleFailure> | undefined;
  const subscription =
    typeof filter.body?.subscriber_id === 'string'
      ? registeredNotificationConfig(
          runState.priorStepResults.values(),
          filter.body.subscriber_id,
          filter.body.account_id
        )
      : { known: false, config: undefined };
  const assertionIndex = allSteps.find(entry => entry.step.id === step.id)?.globalIndex ?? Number.POSITIVE_INFINITY;
  const declaredRegistration = allSteps.some(
    entry =>
      entry.globalIndex < assertionIndex &&
      (entry.step.task === 'sync_accounts' || entry.step.task === 'sync_agent_notification_configs') &&
      notificationSetupMatchesAssertion(entry.step, step)
  );
  const consumesObservation =
    step.task === 'expect_webhook' && step.expect_max_deliveries_per_logical_event === undefined;
  if (
    (step.task === 'expect_webhook' || step.task === 'expect_no_webhook') &&
    typeof filter.body?.notification_type === 'string' &&
    typeof filter.body.subscriber_id === 'string' &&
    filter.body.subscriber_id.length > 0 &&
    (subscription.known || declaredRegistration || filter.body.notification_type === 'account.change_recorded')
  ) {
    const config = subscription.config;
    const base = receiver.base_url.replace(/\/$/, '');
    if (step.task === 'expect_no_webhook') {
      // Watch every receiver path, including obsolete URLs after replacement or
      // clear. Preserve payload and trigger-time filters; consume no evidence.
    } else if (
      typeof config?.url !== 'string' ||
      config.active === false ||
      !Array.isArray(config.event_types) ||
      !config.event_types.includes(filter.body.notification_type) ||
      !config.url.startsWith(`${base}/step/`)
    ) {
      subscriptionFailure = singleFailure(
        step,
        'no_webhook_received',
        'No successful notification registration targets this receiver for the selected subscriber and event.',
        'registered subscriber URL',
        null
      );
    } else {
      const registered = new URL(config.url);
      const receiverUrl = new URL(base);
      if (
        registered.origin !== receiverUrl.origin ||
        !registered.pathname.startsWith(`${receiverUrl.pathname.replace(/\/$/, '')}/step/`) ||
        registered.hash
      ) {
        subscriptionFailure = singleFailure(
          step,
          'no_webhook_received',
          'The registered notification URL does not target this receiver.',
          'registered subscriber URL',
          null
        );
      } else
        filter.path = registered.pathname.slice(receiverUrl.pathname.replace(/\/$/, '').length) + registered.search;
    }
    delete filter.step_id;
    if (step.filter?.operation_id === undefined) delete filter.operation_id;
    if (step.triggered_by) {
      const started = runState.stepRequestStarts?.get(step.triggered_by);
      const boundary = started === undefined ? NaN : Date.parse(started);
      if (!Number.isFinite(boundary)) {
        subscriptionFailure = singleFailure(
          step,
          'no_webhook_received',
          'The triggering request has no recorded observation boundary.',
          'trigger request start',
          null
        );
      } else filter.received_at_or_after = boundary;
    }
    if (consumesObservation && filter.body.notification_type === 'account.change_recorded') {
      const key = `account-change-observations:${String(filter.body.subscriber_id)}`;
      observedChanges = runnerVars.runState.get(key) as Set<string> | undefined;
      if (!observedChanges) runnerVars.runState.set(key, (observedChanges = new Set()));
      filter.exclude_account_changes = observedChanges;
    }
  }

  const observationKey = 'webhook-positive-observations';
  const observedNotifications =
    (runnerVars.runState.get(observationKey) as Set<string> | undefined) ?? new Set<string>();
  runnerVars.runState.set(observationKey, observedNotifications);
  if (consumesObservation) filter.exclude_notifications = observedNotifications;

  let validations: ValidationResult[];
  let passed: boolean;

  if (subscriptionFailure) {
    validations = subscriptionFailure.validations;
    passed = false;
  } else
    switch (step.task) {
      case 'expect_webhook': {
        const outcome = await runExpectWebhook(step, filter, receiver, options.adcpVersion ?? ADCP_VERSION);
        validations = outcome.validations;
        passed = outcome.passed;
        let changeKey: string | undefined;
        if (passed && observedChanges && outcome.webhook) {
          const body = outcome.webhook.body as { account_id: string; change_id: string };
          if (
            typeof body?.account_id !== 'string' ||
            !body.account_id ||
            typeof body?.change_id !== 'string' ||
            !body.change_id
          ) {
            passed = false;
            validations.push(
              ...singleFailure(
                step,
                'schema_violation',
                'Account-change observations require account_id and change_id.',
                'logical account/change identity',
                null
              ).validations
            );
          } else changeKey = JSON.stringify([body.account_id, body.change_id]);
        }
        if (passed && outcome.webhook) {
          const keys = webhookObservationKeys(outcome.webhook);
          if (
            (changeKey !== undefined && observedChanges?.has(changeKey)) ||
            (filter.exclude_notifications && keys.some(key => observedNotifications.has(key)))
          ) {
            passed = false;
            validations.push(
              ...singleFailure(
                step,
                'no_webhook_received',
                'This logical webhook delivery was already used by an earlier assertion.',
                'a new webhook delivery',
                null
              ).validations
            );
          } else {
            if (changeKey !== undefined) observedChanges!.add(changeKey);
            for (const key of keys) observedNotifications.add(key);
          }
        }
        break;
      }
      case 'expect_no_webhook': {
        const outcome = await runExpectNoWebhook(step, filter, receiver);
        validations = outcome.validations;
        passed = outcome.passed;
        break;
      }
      case 'expect_webhook_retry_keys_stable': {
        const outcome = await runExpectRetryKeysStable(step, filter, receiver);
        validations = outcome.validations;
        passed = outcome.passed;
        break;
      }
      case 'expect_webhook_signature_valid': {
        const outcome = await runExpectSignatureValid(step, filter, receiver, options, runState, runnerVars);
        validations = outcome.validations;
        passed = outcome.passed;
        // When the verifier isn't configured, the spec says not_applicable
        // rather than fail. Return the skipped shape.
        if (outcome.skipped) {
          return skippedResult(step, phaseId, context, start, {
            skip_reason: 'unsatisfied_contract',
            detail: outcome.skipReason ?? 'Signature verifier not configured.',
            requirement: 'webhook_signing',
            extraction,
            request: requestRecord,
            next,
          });
        }
        break;
      }
      default: {
        // Defensive — this function is only called for tasks in WEBHOOK_ASSERTION_TASKS.
        validations = [];
        passed = false;
      }
    }

  return {
    step_id: step.id,
    phase_id: phaseId,
    title: step.title,
    task: step.task,
    passed,
    expect_error: step.expect_error,
    duration_ms: Date.now() - start,
    validations,
    context,
    ...(next && { next }),
    request: requestRecord,
    extraction,
  };
}

// ────────────────────────────────────────────────────────────
// Filter construction
// ────────────────────────────────────────────────────────────

function buildFilter(step: StoryboardStep, context: StoryboardContext, runnerVars: RunnerVariables): WebhookFilter {
  const filter: WebhookFilter = {};

  // Default: scope to the triggering step's URL. Authors can override via
  // an explicit `filter.operation_id` (useful for fan-in tests). Persistent
  // account subscriptions use their registered URL, not the mutation's URL.
  // triggered_by still gates on successful execution above.
  if (step.triggered_by) {
    filter.step_id = step.triggered_by;
    const priorOpId = runnerVars.stepOperationIds.get(step.triggered_by);
    if (priorOpId) filter.operation_id = priorOpId;
  }

  if (step.filter) {
    // Resolve any `{{prior_step.<id>.operation_id}}` / `$context.*` tokens
    // before matching — the storyboard may author operation_id this way.
    const resolved = injectContext({ __f: { ...step.filter } }, context, runnerVars).__f as Record<string, unknown>;
    if (resolved && typeof resolved === 'object') {
      if (typeof resolved.operation_id === 'string') {
        filter.operation_id = resolved.operation_id;
      }
      const flat = Object.fromEntries(
        Object.entries(resolved).filter(([key]) => key !== 'operation_id' && key !== 'body')
      );
      if (step.task === 'expect_no_webhook' && Object.keys(flat).length > 0)
        throw new ConfigurationError(
          'Flat payload selectors are not supported for expect_no_webhook; use filter.body.',
          'filter'
        );
      if (
        resolved.body !== undefined &&
        (!resolved.body || typeof resolved.body !== 'object' || Array.isArray(resolved.body))
      )
        throw new ConfigurationError('Webhook filter.body must be an object.', 'filter.body');
      const body = (resolved.body ?? {}) as Record<string, unknown>;
      if (Object.keys(flat).some(key => Object.hasOwn(body, key) && !isDeepStrictEqual(body[key], flat[key])))
        throw new ConfigurationError('Conflicting flat and nested webhook selectors.', 'filter');
      filter.body = { ...body, ...flat };
      if (
        filter.body.notification_type === 'account.change_recorded' &&
        flat.change_id === '*' &&
        !Object.hasOwn(body, 'change_id')
      ) {
        filter.present = ['change_id'];
        delete filter.body.change_id;
      }
    }
  }
  if (
    step.task === 'expect_webhook' &&
    filter.body?.notification_type === 'account.change_recorded' &&
    typeof filter.body.subscriber_id === 'string' &&
    filter.body.subscriber_id.length > 0
  ) {
    delete filter.step_id;
    if (step.filter?.operation_id === undefined) delete filter.operation_id;
  }
  return filter;
}

// ────────────────────────────────────────────────────────────
// expect_no_webhook
// ────────────────────────────────────────────────────────────

async function runExpectNoWebhook(
  step: StoryboardStep,
  filter: WebhookFilter,
  receiver: WebhookReceiver
): Promise<{ validations: ValidationResult[]; passed: boolean }> {
  const timeoutMs = clampTimeoutSeconds(step.timeout_seconds, DEFAULT_NO_WEBHOOK_TIMEOUT_SECONDS) * 1000;
  const outcome = await receiver.wait(filter, timeoutMs);

  if (!outcome.timed_out && outcome.webhook) {
    const matches = receiver.matching(filter);
    const webhook = outcome.webhook;
    return singleFailure(
      step,
      'unexpected_webhook_received',
      `Observed ${matches.length} webhook ${matches.length === 1 ? 'delivery' : 'deliveries'} matching the filter; expected none.`,
      'zero webhook deliveries matching filter',
      {
        count: matches.length,
        first_delivery: {
          id: webhook.id,
          step_id: webhook.step_id,
          operation_id: webhook.operation_id,
          delivery_index: webhook.delivery_index,
          received_at: webhook.received_at,
        },
      },
      null
    );
  }

  return {
    validations: [
      {
        check: 'expect_no_webhook',
        passed: true,
        description: `No webhook matching the filter arrived within ${timeoutMs}ms.`,
        json_pointer: null,
      },
    ],
    passed: true,
  };
}

// ────────────────────────────────────────────────────────────
// expect_webhook
// ────────────────────────────────────────────────────────────

async function runExpectWebhook(
  step: StoryboardStep,
  filter: WebhookFilter,
  receiver: WebhookReceiver,
  adcpVersion: string
): Promise<{ validations: ValidationResult[]; passed: boolean; webhook?: CapturedWebhook }> {
  const timeoutMs = clampTimeoutSeconds(step.timeout_seconds, DEFAULT_TIMEOUT_SECONDS) * 1000;
  const checkIdempotency = step.expect_idempotency_key !== false;
  const capCount = step.expect_max_deliveries_per_logical_event;

  // When we're asserting a cap (e.g., "at most 1 logical event on replay"),
  // wait the full window to let any duplicate delivery arrive before judging.
  // When we just need ≥1 delivery, resolve on first match.
  let matches: CapturedWebhook[];
  if (typeof capCount === 'number') {
    matches = await receiver.wait_all(filter, timeoutMs);
  } else {
    const first = await receiver.wait(filter, timeoutMs);
    matches = first.webhook ? [first.webhook] : [];
  }

  if (matches.length === 0) {
    return singleFailure(
      step,
      'no_webhook_received',
      webhookTimeoutDetail(receiver, `No webhook matching filter arrived within ${timeoutMs}ms.`),
      'webhook delivery matching filter',
      null
    );
  }

  const first = matches[0]!;
  if (first.parse_error !== undefined) {
    return singleFailure(
      step,
      'schema_violation',
      `Webhook body was not valid JSON: ${first.parse_error}`,
      'JSON object body',
      first.raw_body.slice(0, 256)
    );
  }

  const schemaCheck = validateWebhookPayloadSchema(step, first, adcpVersion);
  if (schemaCheck && !schemaCheck.passed) return { validations: [schemaCheck], passed: false };

  if (checkIdempotency) {
    const idempotencyCheck = assertIdempotencyKey(first);
    if (idempotencyCheck) return { validations: [idempotencyCheck], passed: false };
  }

  if (typeof capCount === 'number') {
    const distinctKeys = new Set(matches.map(m => extractIdempotencyKey(m)).filter((k): k is string => !!k));
    if (distinctKeys.size > capCount) {
      return singleFailure(
        step,
        'duplicate_webhook_on_replay',
        `Observed ${distinctKeys.size} distinct logical events in the window (idempotency_keys); expected ≤ ${capCount}.`,
        `≤ ${capCount} distinct idempotency_keys`,
        Array.from(distinctKeys)
      );
    }
  }

  return {
    validations: [
      ...(schemaCheck ? [schemaCheck] : []),
      {
        check: 'expect_webhook',
        passed: true,
        description: `Webhook arrived at ${filter.step_id ?? 'receiver'} with valid idempotency_key.`,
        json_pointer: '/idempotency_key',
      },
    ],
    passed: true,
    webhook: first,
  };
}

// ────────────────────────────────────────────────────────────
// expect_webhook_retry_keys_stable
// ────────────────────────────────────────────────────────────

async function runExpectRetryKeysStable(
  step: StoryboardStep,
  filter: WebhookFilter,
  receiver: WebhookReceiver
): Promise<{ validations: ValidationResult[]; passed: boolean }> {
  const timeoutMs = clampTimeoutSeconds(step.timeout_seconds, DEFAULT_RETRY_REPLAY_TIMEOUT_SECONDS) * 1000;
  const minDeliveries = step.expect_min_deliveries ?? DEFAULT_MIN_DELIVERIES;

  const matches = await receiver.wait_all(filter, timeoutMs);

  if (matches.length < minDeliveries) {
    return singleFailure(
      step,
      'insufficient_retries',
      webhookTimeoutDetail(
        receiver,
        `Observed ${matches.length} deliveries; expected at least ${minDeliveries}. ` +
          'The sender may not be retrying on 5xx responses.'
      ),
      `≥ ${minDeliveries} deliveries`,
      matches.length
    );
  }

  const keys = matches.map(m => extractIdempotencyKey(m));
  const missingKey = matches.find((_, i) => !keys[i]);
  if (missingKey) {
    return singleFailure(
      step,
      'missing_idempotency_key',
      `Delivery ${missingKey.delivery_index} carried no idempotency_key.`,
      'every delivery carries idempotency_key',
      null
    );
  }

  const firstKey = keys[0]!;
  const formatValid = keys.every(k => k && WEBHOOK_IDEMPOTENCY_KEY_PATTERN.test(k));
  if (!formatValid) {
    const bad = keys.find(k => !k || !WEBHOOK_IDEMPOTENCY_KEY_PATTERN.test(k));
    return singleFailure(
      step,
      'idempotency_key_format_changed',
      `One or more deliveries carried a malformed idempotency_key. Required pattern: ${WEBHOOK_IDEMPOTENCY_KEY_PATTERN.source}`,
      WEBHOOK_IDEMPOTENCY_KEY_PATTERN.source,
      bad ?? null
    );
  }

  const rotated = keys.some(k => k !== firstKey);
  if (rotated) {
    return singleFailure(
      step,
      'idempotency_key_rotated',
      "idempotency_key rotated across retries. Senders MUST reuse the first delivery's key for every retry of the same logical event.",
      'byte-identical idempotency_key on every delivery',
      keys
    );
  }

  return {
    validations: [
      {
        check: 'expect_webhook_retry_keys_stable',
        passed: true,
        description: `${matches.length} deliveries observed; all carried byte-identical idempotency_key.`,
        json_pointer: '/idempotency_key',
      },
    ],
    passed: true,
  };
}

// ────────────────────────────────────────────────────────────
// expect_webhook_signature_valid
// ────────────────────────────────────────────────────────────

async function runExpectSignatureValid(
  step: StoryboardStep,
  filter: WebhookFilter,
  receiver: WebhookReceiver,
  options: StoryboardRunOptions,
  runState: WebhookAssertionRunState,
  runnerVars: RunnerVariables
): Promise<{ validations: ValidationResult[]; passed: boolean; skipped?: boolean; skipReason?: string }> {
  const config = options.webhook_signing;
  const pinnedTag = step.require_tag ?? config?.required_tag;
  if (!config || (pinnedTag === WEB_BOT_AUTH_PROFILE && !config.webBotAuth)) {
    return {
      validations: [],
      passed: true,
      skipped: true,
      skipReason:
        pinnedTag === WEB_BOT_AUTH_PROFILE
          ? 'Web Bot Auth grading requires a signature directory. Use automatic discovery with `--webhook-receiver` ' +
            'or configure `webhook_signing.webBotAuth` on runStoryboard options.'
          : '`expect_webhook_signature_valid` requires `webhook_signing` on runStoryboard options. On the CLI, ' +
            'use `--webhook-receiver` for single-agent discovery or configure `--webhook-signing-jwks-url` ' +
            'or `--webhook-signing-jwks-file` with a receiver.',
    };
  }

  const timeoutMs = clampTimeoutSeconds(step.timeout_seconds, DEFAULT_TIMEOUT_SECONDS) * 1000;
  const wait = await receiver.wait(filter, timeoutMs);
  if (wait.timed_out || !wait.webhook) {
    return singleFailure(
      step,
      'no_webhook_received',
      webhookTimeoutDetail(receiver, `No webhook matching filter arrived within ${timeoutMs}ms.`),
      'signed webhook delivery matching filter',
      null
    );
  }

  const webhook = wait.webhook;
  const requestLike = toRequestLike(webhook, receiver);
  const profile = runState.agentProfile ?? options._profile;
  const advertised = (profile?.raw_capabilities as { webhook_signing?: { supported?: unknown; profiles?: unknown } })
    ?.webhook_signing;
  const wireVersion = options.wireAdcpVersion ?? options._serverAdcpVersion ?? options.adcpVersion;
  const versions = wireVersion ? [wireVersion] : (profile?.adcp_supported_versions ?? [profile?.adcp_build_version]);
  const useWebBotAuth =
    pinnedTag === WEB_BOT_AUTH_PROFILE ||
    (pinnedTag === undefined &&
      config.webBotAuth !== undefined &&
      advertised?.supported === true &&
      Array.isArray(advertised.profiles) &&
      advertised.profiles.includes(WEB_BOT_AUTH_PROFILE) &&
      versions.some(version => isAdcpVersionAtLeast(version, '3.3.0')) &&
      selectSignatureProfile(requestLike) === WEB_BOT_AUTH_PROFILE);
  const requiredTag = useWebBotAuth ? WEB_BOT_AUTH_PROFILE : (pinnedTag ?? DEFAULT_WEBHOOK_SIGNING_TAG);
  const replayStore = getSharedReplayStore(runnerVars, config.replayStore);

  try {
    if (useWebBotAuth && config.webBotAuth) {
      const triggeringAgent = step.triggered_by && runState.priorStepResults.get(step.triggered_by)?.agent_url;
      const [signer] = await verifyWebBotAuth(requestLike, {
        directory: config.webBotAuth.directory,
        expectedSignerOrigin: canonicalAgentOrigin(triggeringAgent || runState.agentUrl),
        replayStore,
      });
      const status = await config.webBotAuth.revocation.status(signer!.origin, signer!.keyid);
      if (status === 'revoked' || status === 'unknown') {
        throw new WebhookSignatureError(
          status === 'revoked' ? 'webhook_signature_key_revoked' : 'webhook_signature_revocation_stale',
          9,
          `Web Bot Auth signing key revocation status is ${status}.`
        );
      }
    } else {
      await verifyWebhookSignature(requestLike, {
        jwks: config.jwks,
        replayStore,
        revocationStore: getSharedRevocationStore(runnerVars, config.revocationStore),
        requiredTag,
      });
    }
  } catch (err) {
    if (err instanceof WebhookSignatureError) {
      return singleFailure(
        step,
        mapSignatureErrorCode(err.code),
        err.message,
        `checklist step ${err.failedStep} passes`,
        { code: err.code, step: err.failedStep }
      );
    }
    return singleFailure(
      step,
      'signature_invalid',
      err instanceof Error ? err.message : String(err),
      `Webhook signature verification under ${requiredTag}`,
      null
    );
  }

  return {
    validations: [
      {
        check: 'expect_webhook_signature_valid',
        passed: true,
        description: `Webhook signature verified under ${requiredTag}.`,
      },
    ],
    passed: true,
  };
}

/**
 * Translate a captured webhook into the `RequestLike` shape the shared
 * canonicalizer expects. The receiver's `base_url` plus `step_id` /
 * `operation_id` reconstruct the `@target-uri` the publisher signed.
 */
function toRequestLike(webhook: CapturedWebhook, receiver: WebhookReceiver): RequestLike {
  const url = `${receiver.base_url}/step/${webhook.step_id}/${webhook.operation_id}`;
  return {
    method: webhook.method,
    url,
    headers: webhook.headers,
    body: webhook.raw_body,
  };
}

/**
 * Map the verifier's `webhook_signature_*` error codes to the storyboard-side
 * `signature_*` codes defined by adcontextprotocol/adcp#2431. Exhaustive so
 * that adding a new verifier code without a mapping is a TS compile error
 * rather than a silent collapse onto `signature_invalid` — distinct
 * remediation paths deserve distinct codes (a revoked key needs rotation,
 * a malformed window is a signer bug, etc.).
 */
function mapSignatureErrorCode(
  code: import('../../signing/errors').WebhookSignatureErrorCode
): WebhookAssertionErrorCode {
  switch (code) {
    case 'webhook_signature_header_malformed':
      return 'signature_header_malformed';
    case 'webhook_signature_params_incomplete':
      return 'signature_params_incomplete';
    case 'webhook_signature_tag_invalid':
      return 'signature_tag_invalid';
    case 'webhook_signature_alg_not_allowed':
      return 'signature_alg_not_allowed';
    case 'webhook_signature_window_invalid':
      return 'signature_window_invalid';
    case 'webhook_signature_components_incomplete':
      return 'signature_components_incomplete';
    case 'webhook_signature_key_unknown':
      return 'signature_key_unknown';
    case 'webhook_signature_key_purpose_invalid':
      return 'signature_key_purpose_invalid';
    case 'webhook_mode_mismatch':
      return 'signature_mode_mismatch';
    case 'webhook_target_uri_malformed':
      return 'signature_target_uri_malformed';
    case 'webhook_signature_key_revoked':
      return 'signature_key_revoked';
    case 'webhook_signature_revocation_stale':
      return 'signature_revocation_stale';
    case 'webhook_signature_rate_abuse':
      return 'signature_rate_abuse';
    case 'webhook_signature_digest_mismatch':
      return 'signature_digest_mismatch';
    case 'webhook_signature_replayed':
      return 'signature_replayed';
    case 'webhook_body_malformed':
      // The signature authenticated the bytes; their JSON payload is invalid.
      return 'schema_violation';
    case 'webhook_signature_invalid':
      return 'signature_invalid';
    default: {
      // Exhaustiveness: any unhandled code is a compile error.
      const _exhaustive: never = code;
      void _exhaustive;
      return 'signature_invalid';
    }
  }
}

// ────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────

function validateWebhookPayloadSchema(
  step: StoryboardStep,
  webhook: CapturedWebhook,
  adcpVersion: string
): ValidationResult | undefined {
  const schemaRef = step.webhook_payload_schema_ref ?? step.response_schema_webhook_ref;
  if (!schemaRef) return undefined;

  // The harness selects the contract; webhook body metadata is untrusted.
  const { schema_id, schema_url } = resolveWebhookSchemaIdentity(schemaRef, adcpVersion);
  const validator = getSchemaValidatorByRef(schemaRef, adcpVersion);
  if (!validator) {
    return {
      check: 'expect_webhook',
      passed: false,
      description: 'Webhook payload schema validation failed.',
      error: `No webhook payload schema found for ${schemaRef}.`,
      json_pointer: null,
      expected: schema_id,
      actual: { code: 'schema_violation', reason: 'schema_not_found', schema_ref: schemaRef },
      schema_id,
      schema_url,
    };
  }

  const body = webhook.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return {
      check: 'expect_webhook',
      passed: false,
      description: 'Webhook payload schema validation failed.',
      error: 'Webhook body was not a JSON object.',
      json_pointer: null,
      expected: schema_id,
      actual: { code: 'schema_violation', reason: 'non_object_body', body },
      schema_id,
      schema_url,
    };
  }

  const passed = validator(body);
  if (passed) {
    return {
      check: 'expect_webhook',
      passed: true,
      description: `Webhook payload validates against ${schemaRef}.`,
      json_pointer: null,
      expected: schema_id,
      actual: 'schema_valid',
      schema_id,
      schema_url,
    };
  }

  const issues = (validator.errors ?? []).map(ajvErrorToSchemaError);
  const firstIssue = issues[0];
  return {
    check: 'expect_webhook',
    passed: false,
    description: 'Webhook payload schema validation failed.',
    error: firstIssue?.message ?? `Webhook body failed ${schemaRef}.`,
    json_pointer: firstIssue?.instance_path ?? null,
    expected: schema_id,
    actual: { code: 'schema_violation', issues },
    schema_id,
    schema_url,
  };
}

function resolveWebhookSchemaIdentity(
  schemaRef: string,
  adcpVersion: string
): { schema_id: string; schema_url: string } {
  const document = getSchemaDocumentByRef(schemaRef, adcpVersion);
  const ref = document?.schemaRef ?? schemaRef.replace(/^\/+/, '');
  const schemaId = `/schemas/${document?.resolvedVersion ?? adcpVersion}/${ref}`;
  return { schema_id: schemaId, schema_url: `${SCHEMA_URL_BASE}${schemaId}` };
}

function ajvErrorToSchemaError(error: {
  instancePath?: string;
  schemaPath?: string;
  keyword?: string;
  message?: string;
}): SchemaValidationError {
  return {
    instance_path: error.instancePath || '/',
    schema_path: error.schemaPath || '#',
    keyword: error.keyword || 'schema',
    message: error.message || 'Webhook payload failed schema validation.',
  };
}

function extractIdempotencyKey(webhook: CapturedWebhook): string | undefined {
  const body = webhook.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const key = (body as Record<string, unknown>).idempotency_key;
  return typeof key === 'string' ? key : undefined;
}

function assertIdempotencyKey(webhook: CapturedWebhook): ValidationResult | undefined {
  const body = webhook.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return failure('schema_violation', 'Webhook body was not a JSON object.', 'JSON object body', null);
  }
  const key = (body as Record<string, unknown>).idempotency_key;
  if (typeof key !== 'string' || key.length === 0) {
    return failure(
      'missing_idempotency_key',
      'Webhook body is missing a non-empty `idempotency_key` — required by AdCP 3.0.',
      'non-empty string',
      key ?? null
    );
  }
  if (!WEBHOOK_IDEMPOTENCY_KEY_PATTERN.test(key)) {
    return failure(
      'invalid_idempotency_key_format',
      `idempotency_key "${key}" does not match required pattern ${WEBHOOK_IDEMPOTENCY_KEY_PATTERN.source}.`,
      WEBHOOK_IDEMPOTENCY_KEY_PATTERN.source,
      key
    );
  }
  return undefined;
}

function failure(
  code: WebhookAssertionErrorCode,
  message: string,
  expected: unknown,
  actual: unknown
): ValidationResult {
  return {
    check: 'expect_webhook',
    passed: false,
    description: 'Webhook conformance assertion failed.',
    error: message,
    json_pointer: '/idempotency_key',
    expected,
    actual: { code, actual },
  };
}

function singleFailure(
  step: StoryboardStep,
  code: WebhookAssertionErrorCode,
  message: string,
  expected: unknown,
  actual: unknown,
  jsonPointer: string | null = '/idempotency_key'
): { validations: ValidationResult[]; passed: boolean } {
  return {
    validations: [
      {
        check: step.task,
        passed: false,
        description: step.expected ?? step.title,
        error: message,
        json_pointer: jsonPointer,
        expected,
        actual: { code, actual },
      },
    ],
    passed: false,
  };
}

function skippedResult(
  step: StoryboardStep,
  phaseId: string,
  context: StoryboardContext,
  start: number,
  opts: {
    skip_reason: 'unsatisfied_contract' | 'prerequisite_failed';
    detail: string;
    requirement?: 'webhook_receiver' | 'webhook_signing';
    extraction: RunnerExtractionRecord;
    request: RunnerRequestRecord;
    next?: StoryboardStepPreview;
  }
): StoryboardStepResult {
  return {
    step_id: step.id,
    phase_id: phaseId,
    title: step.title,
    task: step.task,
    passed: true,
    skipped: true,
    skip_reason: opts.skip_reason,
    skip: { reason: opts.skip_reason, detail: opts.detail, ...(opts.requirement && { requirement: opts.requirement }) },
    duration_ms: Date.now() - start,
    validations: [],
    context,
    error: opts.detail,
    ...(opts.next && { next: opts.next }),
    request: opts.request,
    extraction: opts.extraction,
  };
}
