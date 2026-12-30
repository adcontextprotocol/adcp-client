/**
 * Test Controller Client — comply_test_controller integration
 *
 * Encapsulates all interaction with the comply_test_controller tool.
 * Handles detection, scenario discovery, and typed invocations.
 */

import type { TestClient } from './client';
import { getLogger, resolveAccount } from './client';
import { ProtocolFeatureUnsupportedError } from '../errors';
import { activeSandboxAccountGuard } from './storyboard/sandbox-account-guard';
import type { AgentProfile, TaskResult, TestOptions } from './types';
import type { RecordedCall } from '../upstream-recorder/types';
import type {
  ComplyTestControllerResponse,
  ListScenariosSuccess,
  StateTransitionSuccess,
  SimulationSuccess,
  ControllerError,
} from '../types/tools.generated';

/** Known canonical scenarios, retained as an autocomplete convenience. */
export type ControllerScenario =
  | 'force_creative_status'
  | 'force_account_status'
  | 'force_media_buy_status'
  | 'force_session_status'
  | 'force_create_media_buy_arm'
  | 'force_get_products_arm'
  | 'force_get_signals_arm'
  | 'force_task_completion'
  | 'reset_state'
  | 'simulate_delivery'
  | 'simulate_budget_spend'
  /**
   * Returns outbound HTTP calls the agent has made since session start
   * (or since a caller-supplied timestamp). Backs the `upstream_traffic`
   * storyboard validation — adopters who advertise this scenario opt into
   * the upstream-traffic conformance contract. Spec:
   * runner-output-contract.yaml v2.0.0, comply-test-controller-request.json.
   */
  | 'query_upstream_traffic';

export type { DigestRecordedCall, RawRecordedCall, RecordedCall } from '../upstream-recorder/types';

/** What capabilities the seller's test controller exposes */
export interface ControllerCapabilities {
  detected: true;
  /**
   * Scenario names are an open protocol extension point. Keep
   * `ControllerScenario` for autocomplete of canonical names, but accept and
   * preserve names introduced by newer or vendor-specific controllers.
   */
  scenarios: string[];
}

/** No test controller available */
export interface NoController {
  detected: false;
}

export type ControllerDetection = ControllerCapabilities | NoController;

const TOOL_NAME = 'comply_test_controller';

/** Fallback sandbox account when no options are available (detection phase) */
const DEFAULT_SANDBOX_ACCOUNT = { brand: { domain: 'test.example' }, operator: 'test.example', sandbox: true };

/**
 * Build the account ref for controller calls.
 * Uses the same resolution as test scenarios so entities are in the same session.
 */
function buildAccount(options?: TestOptions): Record<string, unknown> {
  // The run's own brand names an account nobody confirmed. The seller checks
  // the sandbox flag, which is all these calls need.
  if (activeSandboxAccountGuard()) return { sandbox: true };
  if (options) {
    const account = resolveAccount(options);
    // Ensure sandbox is set — controller requires it
    return { ...account, sandbox: true };
  }
  return DEFAULT_SANDBOX_ACCOUNT;
}

/**
 * Call executeTask on the test client and parse the MCP content envelope.
 * executeTask returns { success, data: { content: [{ type: 'text', text: '...' }] } }
 * where the text is the JSON-serialized tool response. This helper extracts and parses it.
 */
async function callController(
  client: TestClient,
  params: Record<string, unknown>,
  options?: TestOptions
): Promise<TaskResult> {
  const withAccount = { account: buildAccount(options), ...params };
  const raw = await (
    client as unknown as { executeTask(name: string, params: Record<string, unknown>): Promise<TaskResult> }
  ).executeTask(TOOL_NAME, withAccount);

  // Parse the MCP content envelope to extract the JSON response.
  // Success responses come as { content: [{ type: 'text', text: '...' }] }.
  // Error responses are already parsed by the client (data has the fields directly).
  if (raw.data) {
    const data = raw.data as Record<string, unknown>;
    const content = data.content as Array<{ type: string; text?: string }> | undefined;
    if (content?.[0]?.text) {
      try {
        return { success: true, data: JSON.parse(content[0].text) };
      } catch {
        // Fall through to return raw
      }
    }
    // Error responses: data is already the parsed controller response
    if (data.error && data.success === false) {
      return { success: true, data };
    }
  }

  return raw;
}

/** Public wrapper for scenarios that need raw controller access (e.g., controller validation) */
export async function callControllerRaw(
  client: TestClient,
  params: Record<string, unknown>,
  options?: TestOptions
): Promise<TaskResult> {
  return callController(client, params, options);
}

/** Check if the agent exposes comply_test_controller */
export function hasTestController(profile: AgentProfile): boolean {
  return profile.tools.includes(TOOL_NAME);
}

/**
 * Detect the test controller and discover supported scenarios.
 * Returns ControllerCapabilities if the tool is present and list_scenarios succeeds.
 */
export async function detectController(
  client: TestClient,
  profile: AgentProfile,
  options?: TestOptions
): Promise<ControllerDetection> {
  if (!hasTestController(profile)) {
    return { detected: false };
  }

  try {
    const result = await callController(client, { scenario: 'list_scenarios' }, options);

    if (!result.success || !result.data) {
      getLogger().warn({ tool: TOOL_NAME }, 'comply_test_controller exists but list_scenarios returned no data');
      return { detected: false };
    }

    const data = result.data as Record<string, unknown>;
    if (data.success && data.scenarios) {
      // Handle both array format (spec) and object format (training agent returns scenario descriptions)
      const scenarios = Array.isArray(data.scenarios) ? (data.scenarios as string[]) : Object.keys(data.scenarios);
      return {
        detected: true,
        scenarios,
      };
    }

    return { detected: false };
  } catch (error) {
    // A refused protocol pin invalidates the run, rather than establishing
    // that an advertised controller is unavailable.
    if (error instanceof ProtocolFeatureUnsupportedError && error.adcpError.details?.feature === 'adcp_version')
      throw error;
    getLogger().warn(
      { tool: TOOL_NAME, error: error instanceof Error ? error.message : String(error) },
      'comply_test_controller list_scenarios failed — treating as unavailable'
    );
    return { detected: false };
  }
}

/** Check if a specific scenario is supported */
export function supportsScenario(controller: ControllerDetection, scenario: string): boolean {
  return controller.detected && controller.scenarios.includes(scenario);
}

/**
 * Call a force_* scenario on the test controller.
 * Returns the typed response or a ControllerError on transport failure.
 */
export async function forceStatus(
  client: TestClient,
  scenario: 'force_creative_status' | 'force_account_status' | 'force_media_buy_status' | 'force_session_status',
  params: Record<string, unknown>,
  options?: TestOptions
): Promise<StateTransitionSuccess | ControllerError> {
  const result = await callController(client, { scenario, params }, options);

  if (!result.success || !result.data) {
    return {
      success: false,
      error: 'INTERNAL_ERROR',
      error_detail: result.error || 'Controller call failed',
    } as ControllerError;
  }

  return result.data as StateTransitionSuccess | ControllerError;
}

/**
 * Call a simulate_* scenario on the test controller.
 */
export async function simulate(
  client: TestClient,
  scenario: 'simulate_delivery' | 'simulate_budget_spend',
  params: Record<string, unknown>,
  options?: TestOptions
): Promise<SimulationSuccess | ControllerError> {
  const result = await callController(client, { scenario, params }, options);

  if (!result.success || !result.data) {
    return {
      success: false,
      error: 'INTERNAL_ERROR',
      error_detail: result.error || 'Controller call failed',
    } as ControllerError;
  }

  return result.data as SimulationSuccess | ControllerError;
}

/**
 * Per spec PRs adcontextprotocol/adcp#3816 (initial restriction) and
 * adcp#3987 (RFC 6839 §3.1 pin): `payload_must_contain` JSONPath is
 * valid only when `content_type` is `application/json` or any
 * structured-syntax-suffix `*\/*+json` (e.g., `application/vnd.api+json`,
 * `application/scim+json`). Newline-delimited JSON formats
 * (`application/json-seq`, `application/jsonl`) take the non-JSON path —
 * they don't carry JSON-document semantics that path matching depends
 * on. All other types (form-urlencoded, multipart, plain text) likewise
 * take the non-JSON path.
 */
export function isJsonContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const base = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return base === 'application/json' || /\+json$/.test(base);
}

export interface UpstreamTrafficSuccess {
  success: true;
  recorded_calls: RecordedCall[];
  total_count: number;
  truncated?: boolean;
  since_timestamp?: string;
}

export interface UpstreamTrafficQueryParams {
  /** ISO 8601 lower bound for recorded calls. */
  since_timestamp?: string;
  /** Glob matched against each recorded call's `<METHOD> <URL>` endpoint. */
  endpoint_pattern?: string;
  /** Maximum recorded calls to return. */
  limit?: number;
  /**
   * Requested per-call response shape. `raw` returns redacted payloads;
   * `digest` returns payload digests plus optional identifier proofs.
   */
  attestation_mode?: 'raw' | 'digest';
  /**
   * Lowercase-hex SHA-256 digests of string identifier values the controller
   * should prove in digest mode. Non-string vectors cannot be represented by
   * this field and grade not_applicable when only digest attestations are
   * available.
   */
  identifier_value_digests?: string[];
}

/**
 * Call the controller's `query_upstream_traffic` scenario. Returns the
 * typed success branch on success, or a `ControllerError` on transport /
 * controller-side failure. The runner uses this to back the
 * `upstream_traffic` storyboard validation.
 */
export async function queryUpstreamTraffic(
  client: TestClient,
  params: UpstreamTrafficQueryParams,
  options?: TestOptions
): Promise<UpstreamTrafficSuccess | ControllerError> {
  const result = await callController(client, { scenario: 'query_upstream_traffic', params }, options);
  if (!result.success || !result.data) {
    return {
      success: false,
      error: 'INTERNAL_ERROR',
      error_detail: result.error || 'query_upstream_traffic call failed',
    } as ControllerError;
  }
  return result.data as UpstreamTrafficSuccess | ControllerError;
}

/** Type guard: is the response a success? */
export function isSuccess(
  response: ComplyTestControllerResponse
): response is ComplyTestControllerResponse & (StateTransitionSuccess | SimulationSuccess | ListScenariosSuccess) {
  return (response as { success?: boolean }).success === true;
}

/** Type guard: is the response an error? */
export function isControllerError(
  response: ComplyTestControllerResponse
): response is ComplyTestControllerResponse & ControllerError {
  return (response as { success?: boolean }).success === false;
}
