/**
 * Types for AdCP Agent E2E Testing
 */

import type { FormatReferenceStructuredObject as FormatID } from '../types/core.generated';
import type { ControllerDetection } from './test-controller';
import type { WebhookReceiver } from './storyboard/webhook-receiver';
import type { AdcpVersion } from '../version';
import type { TransportOptions, VersionEnvelopeMode } from '../protocols';
import type { AgentRequestSigningConfig } from '../types/adcp';
import type {
  RunnerRequestRecord,
  RunnerResponseRecord,
  RunnerExtractionRecord,
  StoryboardVerdictContributor,
  StoryboardVerdictReason,
} from './storyboard/types';
import type { AuthorizationRequirements } from '../auth/oauth/authorization-required';

// Test scenarios that can be run
export type TestScenario =
  | 'health_check' // Just check if agent responds
  | 'discovery' // get_products, list_creative_formats, list_authorized_properties
  | 'create_media_buy' // Discovery + create a test media buy
  | 'full_sales_flow' // Full lifecycle: discovery -> create -> update -> delivery
  | 'reporting_flow' // Dedicated: create media buy -> get_media_buy_delivery validation
  | 'creative_sync' // Test sync_creatives flow
  | 'creative_inline' // Test inline creatives in create_media_buy
  | 'creative_reference' // Build -> sync -> reference a creative via creative_ids
  | 'pricing_models' // Test different pricing models the agent supports
  | 'creative_flow' // Creative agent: list_formats -> build -> preview
  | 'creative_lifecycle' // Creative agent: formats -> sync multiple -> list with/without snapshot -> build/preview
  | 'signals_flow' // Signals agent: get_signals -> activate
  // Edge case testing scenarios
  | 'error_handling' // Test agent returns proper error responses
  | 'validation' // Test schema validation (invalid inputs should be rejected)
  | 'pricing_edge_cases' // Test auction vs fixed pricing, min spend, bid_price requirements
  | 'temporal_validation' // Test date/time ordering and format validation
  // Behavioral analysis scenarios
  | 'behavior_analysis' // Analyze agent behavior: auth requirements, brief relevance, filtering
  // Response consistency scenarios
  | 'response_consistency' // Check for schema errors, pagination bugs, data mismatches
  // v3 Governance protocol scenarios
  | 'governance_property_lists' // Property list CRUD operations
  | 'governance_content_standards' // Content standards lifecycle
  | 'property_list_filters' // Property list filter round-trip: GARM, MFA, custom_tags, feature_requirements
  // v3 Campaign governance scenarios
  | 'campaign_governance' // Full lifecycle: sync_plans -> check -> execute -> report outcome
  | 'campaign_governance_denied' // Denied flow: over-budget, unauthorized market
  | 'campaign_governance_conditions' // Conditions flow: apply conditions -> re-check
  | 'campaign_governance_delivery' // Delivery monitoring with drift detection
  | 'seller_governance_context' // Seller persistence of governance_context
  // v3 SI (Sponsored Intelligence) protocol scenarios
  | 'si_session_lifecycle' // Full SI session: initiate -> messages -> terminate
  | 'si_availability' // Check SI offering availability
  | 'si_handoff' // ACP handoff flow: initiate -> purchase intent -> terminate with handoff_transaction
  // v3 Capability discovery
  | 'capability_discovery' // Verify get_adcp_capabilities response
  // Schema compliance
  | 'schema_compliance' // Validate v3 channel enum, pricing field names, format assets structure
  // Audience management
  | 'sync_audiences' // Test CRM audience sync flow
  // State machine compliance
  | 'media_buy_lifecycle' // Pause -> resume -> cancel state transitions
  | 'terminal_state_enforcement' // Verify agents reject updates to terminal-state media buys
  | 'package_lifecycle' // Package-level pause/resume independent of media buy status
  // Error compliance (transport error mapping spec)
  | 'error_codes' // Validate standard AdCP error codes in responses
  | 'error_structure' // Validate error JSON structure against error.json schema
  | 'error_transport' // Validate transport binding (structuredContent, text fallback)
  // Deterministic state machine scenarios (require comply_test_controller)
  | 'deterministic_creative' // Force creative status transitions via test controller
  | 'deterministic_media_buy' // Force media buy status transitions via test controller
  | 'deterministic_account' // Force account status transitions + operation gates
  | 'deterministic_session' // Force SI session timeout/termination
  | 'deterministic_delivery' // Simulate delivery data and verify reporting
  | 'deterministic_budget' // Simulate budget spend and verify financials
  | 'controller_validation' // Validate the test controller itself (error codes, edge cases)
  // Brand rights protocol scenarios
  | 'brand_identity' // Brand identity discovery (public and authorized access tiers)
  | 'brand_rights_flow' // Brand rights: get_rights -> acquire_rights lifecycle
  | 'creative_approval'; // Creative approval workflow for brand compliance

/** Credential block of a test kit (`test_kit.auth`), also the shape of `TestOptions.test_kit_auth`. */
export interface TestKitAuth {
  /** API key the runner presents on API-key probes. */
  api_key?: string;
  /** HTTP Basic credential the runner presents on Basic-auth probes. */
  basic?: {
    /** Username portion of the Basic credential. */
    username?: string;
    /** Password portion of the Basic credential. */
    password?: string;
    /** Unencoded `username:password` pair. */
    credentials?: string;
  };
  /**
   * Auth-required, read-only tool the runner uses for unauth + invalid-key probes.
   * Required whenever `auth` is declared — no default is substituted. Must be one of
   * the values in `PROBE_TASK_ALLOWLIST`. Kits that miss this or pick a task outside
   * the allowlist fail at `comply()` / `runStoryboard()` entry with
   * `TestKitValidationError`.
   */
  probe_task: string;
}

export interface TestOptions {
  // Protocol to use for testing (default: 'mcp')
  protocol?: 'mcp' | 'a2a';
  /** Optional cancellation signal for discovery and storyboard helper calls. */
  signal?: AbortSignal;
  /**
   * Runtime-only transport configuration for discovery and every storyboard
   * or compliance tool call. In particular, `fetchFn` lets hosted runners
   * enforce a request-scoped network policy without replacing global fetch.
   */
  transport?: TransportOptions;
  /**
   * RFC 9421 identity used for ordinary functional test/storyboard calls.
   * Distinct from `StoryboardRunOptions.request_signing`, which configures
   * the dedicated verifier-vector grader. Compliance runners populate this
   * automatically from `signed-requests-runner.yaml > functional_dispatch`
   * only for sandbox runs; callers may provide their own key/provider for a
   * different trusted environment.
   */
  functional_request_signing?: AgentRequestSigningConfig;
  /**
   * AdCP protocol version the test client should speak. Storyboard runners
   * set this from the compliance cache version instead of relying on the
   * installed package default.
   */
  adcpVersion?: AdcpVersion | (string & {});
  /**
   * Route compact media-buy storyboard steps through the SDK compatibility
   * coordinator. This lets the same compact-first storyboard exercise native
   * 3.2 sellers and established AdCP 3.0–3.2 sellers without task-name branching.
   * Mutating guarantee losses remain fail-closed unless named here.
   */
  mediaBuyLifecycleCompatibility?: import('../media-buy/compatibility').MediaBuyLifecycleCoordinatorOptions;
  /**
   * Optional wire-only AdCP version envelope override. Validation and schema
   * selection continue to use `adcpVersion`; request envelopes use this value.
   * Intended for hosted stable-line badges backed by prerelease caches.
   */
  wireAdcpVersion?: AdcpVersion | (string & {});
  /**
   * Version-envelope emission mode. Defaults to `auto`; 3.0 storyboards emit
   * the legacy major marker only, while 3.1 storyboards also emit the exact
   * `adcp_version` marker. Compliance discovery may negotiate `major-only`
   * for strict pre-3.1 agents.
   */
  versionEnvelope?: VersionEnvelopeMode;
  /**
   * External schema bundle root used for request/response validation during
   * storyboard and compliance runs. The root is registered against
   * `adcpVersion` (or the storyboard/compliance version when omitted) and is
   * authoritative over the SDK's generated Zod snapshot for the run.
   */
  schemaRoot?: string;
  /**
   * Schema roots for releases the agent may echo in its
   * `get_adcp_capabilities` response, keyed by AdCP version (`'3.2'`,
   * `'3.2.5'`, `'3.3.0-rc.3'`). Values are schema-data roots in the same
   * shape as `schemaRoot`.
   *
   * A 3.0 pin sends only `adcp_major_version`, so an agent may serve and echo
   * a newer release in the same major (versioning spec, "Server echoes").
   * The SDK validates that capabilities response against the echoed release
   * when the echo is the pin's major, is listed in the response's
   * `adcp.supported_versions`, and has a schema root: an entry here, an
   * external root registered for it, or the SDK's bundled schemas. That
   * applies to discovery's capability notices, `getAdcpCapabilities()` and
   * storyboard `response_schema` checks on `get_adcp_capabilities`, including
   * when `schemaRoot` is set for the pin. Otherwise validation stays on the
   * pin.
   *
   * Entries are used for that capabilities validation only. Every other
   * task's response, storyboard selection and grading stay on the pin. Each
   * root is checked against its key once per process; a malformed map throws
   * before the run starts. Honored by `comply()`, `runStoryboard()` and
   * `runStoryboardStep()`; other callers can use `withServedReleaseSchemaRoots`.
   * The echo is compared with the run's pin, so storyboard checks apply it
   * only when the run has one (`adcpVersion`, or the storyboard or compliance
   * bundle's `adcp_version`); `comply()` always does.
   *
   * @example
   * ```ts
   * await comply(agentUrl, {
   *   complianceDir: hosted30.complianceDir,
   *   schemaRoot: hosted30.schemaRoot,
   *   servedReleaseSchemaRoots: {
   *     '3.1.29': hosted31.schemaRoot,
   *     '3.2.5': hosted32.schemaRoot,
   *   },
   * });
   * ```
   */
  servedReleaseSchemaRoots?: Readonly<Record<string, string>>;
  /**
   * Whether strict AJV response-schema failures contribute to storyboard
   * grading. Defaults to `true`, matching the hosted compliance grader.
   *
   * Set to `false` only for packaged-schema diagnostic migrations that need
   * the historical lenient-Zod grade while inspecting
   * `strict_validation_summary` and the per-validation `strict` verdicts.
   * Strict validation still runs in that mode; it is informational rather
   * than grading. An explicit external `schemaRoot` remains authoritative.
   */
  strictResponseSchemaValidation?: boolean;
  /** Custom User-Agent string sent with all outbound requests */
  userAgent?: string;
  // Brand reference for product discovery (preferred over brand_manifest)
  brand?: { domain: string; brand_id?: string };
  // Custom brief for product discovery
  brief?: string;
  // Budget for test media buy (default: 1000)
  budget?: number;
  // Specific format IDs to test
  format_ids?: string[];
  // Test session ID for isolation
  test_session_id?: string;
  // Channels to focus on (if not specified, tests all agent supports)
  channels?: string[];
  // Specific pricing models to test
  pricing_models?: string[];
  /**
   * Authentication for agents that require it.
   *
   * - `bearer`: raw token sent as `Authorization: Bearer <token>`.
   * - `basic`: cleartext `username` and `password`, encoded internally.
   * - `oauth`: saved OAuth tokens (access_token + refresh_token). MCP only.
   *   The library auto-refreshes on 401. Obtain tokens interactively via
   *   `adcp --save-auth <alias> <url> --oauth`, then pass the saved blob here for
   *   non-interactive reuse.
   * - `oauth_client_credentials`: RFC 6749 §4.4 machine-to-machine flow.
   *   The library exchanges the secret for a fresh access token before each
   *   call (cached while valid). Supply `tokens` to seed the cache; omit to
   *   exchange on first call.
   */
  auth?:
    | { type: 'bearer'; token: string }
    | { type: 'basic'; username: string; password: string }
    | {
        type: 'oauth';
        tokens: import('../types/adcp').AgentOAuthTokens;
        client?: import('../types/adcp').AgentOAuthClient;
        /**
         * Trusted runtime storage for refreshed OAuth configuration. Bound before
         * client normalization; never sent to the agent. The adapter receives
         * the testing client's ID (`test`), so capture any database context or
         * tenant identity in the adapter itself. Shared clients require the
         * same adapter object. Persistence alone does not coordinate concurrent
         * refreshes of a rotating grant.
         */
        storage?: import('../auth/oauth/types').OAuthConfigStorage;
      }
    | {
        type: 'oauth_client_credentials';
        credentials: import('../types/adcp').AgentOAuthClientCredentials;
        tokens?: import('../types/adcp').AgentOAuthTokens;
      };
  /**
   * Extra HTTP headers applied to every outbound request to the agent.
   * Forwarded into `AgentConfig.headers`, so MCP and A2A transports both
   * see them. `Authorization` and `x-adcp-auth` are reserved — auth wins.
   *
   * Typical use: tenant-routing headers (`x-adcp-tenant`, `Apx-Incoming-Host`)
   * for multi-tenant agents fronted by a reverse proxy. The CLI exposes these
   * via `-H KEY=VALUE` (repeatable) and persists them in `~/.adcp/config.json`.
   */
  headers?: Record<string, string>;
  // Brand manifest for creative testing
  brand_manifest?: {
    name: string;
    url?: string;
    tagline?: string;
    logos?: Array<{
      url: string;
      orientation?: 'square' | 'horizontal' | 'vertical' | 'stacked';
      background?: 'dark-bg' | 'light-bg' | 'transparent-bg';
      variant?: 'primary' | 'secondary' | 'icon' | 'wordmark' | 'full-lockup';
      tags?: string[];
      usage?: string;
      width?: number;
      height?: number;
    }>;
    colors?: Record<string, string>;
    tone?: {
      voice?: string;
      attributes?: string[];
      dos?: string[];
      donts?: string[];
    };
    assets?: Array<{
      asset_id: string;
      asset_type: string;
      url: string;
      width?: number;
      height?: number;
      tags?: string[];
    }>;
  };
  // For creative testing: test multiple formats programmatically
  test_all_formats?: boolean;
  // For creative testing: max formats to test when test_all_formats is true
  max_formats_to_test?: number;
  // For signals testing: specific signal types to test
  signal_types?: string[];
  // For governance testing: name for test property list
  property_list_name?: string;
  // For governance testing: specific content standards to test
  content_standards_id?: string;
  // For SI testing: specific offering ID to test
  si_offering_id?: string;
  // For SI testing: initial conversation context
  si_context?: string;
  /**
   * Shared explicit account id for test scenarios that need an account-scoped
   * request. Domain-specific account ids below take precedence when provided.
   */
  account_id?: string;
  /**
   * For media-buy testing: account ID to use with get_products,
   * create_media_buy, sync_creatives, and related media-buy flows.
   */
  media_buy_account_id?: string;
  // For audience testing: account ID to use with sync_audiences
  audience_account_id?: string;
  // When true, use sandbox mode. For implicit accounts, uses the natural key with
  // sandbox: true. For explicit accounts, discovers sandbox accounts via list_accounts.
  sandbox?: boolean;
  /**
   * When true, the runner injects `ext.adcp.disable_sandbox: true` on every
   * outgoing request, signaling the agent under test to bypass any internal
   * sandbox routing (env-var fallbacks, brand-domain heuristics, fixture
   * substitutes) and exercise its real adapter path. Distinct from `sandbox`
   * (which sets `account.sandbox: false` — a value, not a routing hint).
   *
   * Honored by adopters who explicitly read `ext.adcp.disable_sandbox`.
   * Agents that don't recognize the field ignore it (per spec, `ext` is
   * accepted-without-error). The pair (sandbox=false + disable_sandbox=true)
   * is the strongest "production path only" signal the runner can send;
   * `--no-sandbox` on `adcp storyboard run` sets both. Issue #841.
   */
  disable_sandbox?: boolean;
  /**
   * Fictional-entity test-kit data loaded from `test-kits/<name>.yaml`.
   * Storyboard phases may skip based on fields here (e.g. `skip_if: "!test_kit.auth.api_key"`).
   * Guards are evaluated together with the accumulated storyboard `context.*`
   * at each phase boundary.
   */
  test_kit?: {
    auth?: TestKitAuth;
    [key: string]: unknown;
  };
  /**
   * Credential laid over each storyboard's declared test kit
   * (`prerequisites.test_kit`), for callers that grade with their own
   * credential but still need every storyboard's own kit fixtures. A
   * run-level `test_kit` replaces all declared kits instead.
   *
   * Per storyboard, the runner loads the declared kit and replaces its whole
   * `auth` block with this value when the kit declares `sandbox: true` or
   * carries no credential of its own. A kit with `sandbox: false`, or one
   * that carries a credential without declaring `sandbox: true`, keeps its
   * own `auth`: it may be a live-mode principal. A storyboard that declares
   * no kit gets `{ auth: test_kit_auth }`. A declared kit that cannot be
   * loaded (no compliance root, or no such file) gets no overlay, so its
   * `from_test_kit` steps fail as a configuration error instead of sending
   * this credential where the kit may name a different principal.
   *
   * Same shape and rules as `test_kit.auth`: `probe_task` is required and
   * must be in `PROBE_TASK_ALLOWLIST`. Cannot be combined with `test_kit`;
   * `comply()` and `runStoryboard()` throw `TestKitValidationError` when both
   * are set.
   */
  test_kit_auth?: TestKitAuth;
  /** @internal Pre-created client from comply() — avoids per-scenario MCP reconnection */
  _client?: unknown;
  /** @internal Bound failed discovery retries to one attempt per storyboard. */
  _discoveryPass?: object;
  /**
   * @internal Pre-discovered profile from comply() — skips per-scenario discovery.
   * @deprecated Use `StoryboardRunOptions.profile` for storyboard profile reuse.
   */
  _profile?: AgentProfile;
  /** @internal Schema-invalid successes remain diagnostic-only when no capability gate consumes them. */
  _requireValidCapabilityEvidence?: boolean;
  /** @internal Ungated capability diagnostics may grade the advertised capability response itself. */
  _allowCapabilityDiagnostic?: boolean;
  /**
   * @internal Server-declared AdCP version learned during capability discovery.
   * Storyboard response validation uses this for version-skew compatibility
   * without forcing the transport client to pin a schema bundle that may not
   * ship with the installed SDK.
   */
  _serverAdcpVersion?: string;
  /** @internal Test controller capabilities from comply() — set when comply_test_controller detected */
  _controllerCapabilities?: ControllerDetection;
  /** @internal Pre-created webhook receiver, used for unit-test injection. When
   *  present, the runner skips creating its own listener and does NOT close
   *  the receiver after the run (caller-owned). Production callers pass
   *  `webhook_receiver` instead. */
  _webhookReceiver?: WebhookReceiver;
}

export interface TestStepResult {
  step: string;
  /** Authored storyboard step identifier, independent of the display title. */
  step_id?: string;
  task?: string;
  passed: boolean;
  duration_ms: number;
  /** Number of requests the step sent, when the runner counted them. */
  request_count?: number;
  /** Duration of the slowest of those requests. Set together with `request_count`. */
  max_request_duration_ms?: number;
  details?: string;
  /**
   * Compact runner verdicts; excludes request/response payloads and diagnostic values.
   * Skipped steps are not observable even when their retained validations have verdicts.
   */
  validations?: Array<{
    id?: string;
    check: string;
    passed: boolean;
    severity?: 'required' | 'advisory';
    not_applicable?: boolean;
    severity_promoted_from_advisory?: boolean;
  }>;
  error?: string;
  response_preview?: string;
  /** Observed discovery exchange, retained when preflight fails. */
  request?: RunnerRequestRecord;
  response_record?: RunnerResponseRecord;
  /**
   * HTTP status of the transport response, when the transport surfaced one
   * (the storyboard step's `http_status`). Lets a consumer tell an HTTP
   * 401/403 refusal from a 500 without parsing `error`.
   */
  http_status?: number;
  extraction?: RunnerExtractionRecord;
  adcp_error?: import('../core/ConversationTypes').AdcpErrorInfo;
  /** Validated MCP OAuth discovery metadata for an interactive authorization prompt. */
  authorization_required?: AuthorizationRequirements;
  // Structured data for collectObservations() — decoupled from response_preview display
  observation_data?: Record<string, unknown>;
  // For tracking what was created (for cleanup or follow-up)
  created_id?: string;
  // Deprecation or other warnings
  warnings?: string[];
  /** True when the step was skipped (including re-graded branch-set peers). */
  skipped?: boolean;
  /** Seed scenario that blocked setup when skip_reason is fixture_seed_unsupported. */
  unsupported_seed_scenario?: string;
  /** Canonical skip reason when `skipped` is true; maps to `RunnerSkipReason`. */
  skip_reason?: string;
  /**
   * Selection reason when a skipped-looking step was intentionally outside
   * the caller's requested run. Summary artifacts use this to keep
   * not-selected steps out of actionable skip-cause rollups.
   */
  selection_reason?: string;
  /**
   * Names the unmet runtime requirement when `skip_reason` is
   * `'requirement_unmet'` (per adcp-client#1626). Carries the same value
   * the storyboard authored in `Storyboard.requires`. Lets skip-cause
   * aggregators sub-group not-applicable scenarios per-requirement
   * without parsing the warning text. `'credentials'` on a
   * `needs_credentials` skip, whose canonical reason is `requirement_unmet`.
   * Absent for every other skip reason.
   */
  requirement?: string;
}

export interface AgentProfile {
  name: string;
  tools: string[];
  channels?: string[];
  pricing_models?: string[];
  format_ids?: string[];
  delivery_types?: string[];
  // For creative agents
  supported_formats?: Array<{
    format_id: FormatID;
    name?: string;
    required_assets?: string[];
    optional_assets?: string[];
  }>;
  // For signals agents
  supported_signals?: Array<{
    signal_id: string;
    name?: string;
    type?: string;
  }>;
  // v3 capabilities
  adcp_version?: 'v2' | 'v3';
  /**
   * AdCP major versions the agent declared in `get_adcp_capabilities.adcp.major_versions`.
   * Drives version-gated storyboard filtering so a v3.0 agent isn't failed against a
   * storyboard introduced in a later minor version.
   */
  adcp_major_versions?: number[];
  /**
   * Exact/release-precision versions from
   * `get_adcp_capabilities.adcp.supported_versions`.
   */
  adcp_supported_versions?: string[];
  /**
   * Seller's full AdCP build version from
   * `get_adcp_capabilities.adcp.build_version`.
   */
  adcp_build_version?: string;
  supported_protocols?: string[];
  /** Specialism claims from get_adcp_capabilities.specialisms */
  specialisms?: string[];
  supports_governance?: boolean;
  supports_si?: boolean;
  /**
   * Populated when the agent advertises `get_adcp_capabilities` but the call failed
   * or returned no data. Signals the compliance runner that the universal-only
   * result is due to a broken caps probe, not an agent that lacks v3 support.
   */
  capabilities_probe_error?: string;
  /** Original failed capability probe, including its redacted exchange when available. */
  capabilities_failure?: TestStepResult;
  /**
   * Schema violations found during the preflight `get_adcp_capabilities`
   * call. Kept separately from `capabilities_probe_error`: an invalid
   * response is still available for best-effort storyboard selection, while
   * the runner surfaces each violation as a structured notice.
   */
  capabilities_schema_issues?: Array<{
    /** RFC 6901 pointer into the capabilities response. */
    pointer: string;
    /** Validator-authored explanation of the violation. */
    message: string;
  }>;
  /**
   * Raw `get_adcp_capabilities` response body. Used by the storyboard runner to
   * evaluate `requires_capability` predicates (e.g. `adcp.idempotency.supported`)
   * that reference fields not extracted into the normalised profile shape above.
   */
  raw_capabilities?: unknown;
  /**
   * SDK version string the agent self-reported in `get_adcp_capabilities`, e.g.
   * `"@adcp/client@5.14.0"`. Populated opportunistically — absent for hand-rolled
   * agents that don't emit the field. Used by the storyboard runner to suffix
   * shape-drift hints when the reported version predates the recommended helper.
   */
  library_version?: string;
}

export interface TestResult {
  agent_url: string;
  scenario: TestScenario;
  overall_passed: boolean;
  steps?: TestStepResult[];
  summary: string;
  total_duration_ms: number;
  tested_at: string;
  // Agent profile discovered during testing
  agent_profile?: AgentProfile;
  /**
   * Storyboard-level verdict explanation (adcp#8576). Set only on the
   * synthetic `<storyboard_id>/storyboard` scenario that `comply()` emits
   * when a storyboard fails without a counted failed step. Mirrors
   * `StoryboardResult.verdict_reason` / `verdict_detail` /
   * `verdict_contributing`.
   */
  verdict_reason?: StoryboardVerdictReason;
  verdict_detail?: string;
  verdict_contributing?: StoryboardVerdictContributor[];
}

export interface SuiteResult {
  agent_url: string;
  agent_profile: AgentProfile;
  /** Scenarios that were run */
  scenarios_run: TestScenario[];
  /** Scenarios skipped because the agent does not advertise the required tools */
  scenarios_skipped: TestScenario[];
  results: TestResult[];
  /**
   * True only when at least one scenario ran and none failed.
   * False for both "all failed" and "no applicable scenarios found".
   */
  overall_passed: boolean;
  passed_count: number;
  failed_count: number;
  /** Wall-clock time including capability discovery and all scenario runs */
  total_duration_ms: number;
  tested_at: string;
}

// Generic task result from executeTask
export interface TaskResult {
  success: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- response shape varies by tool; typed per-access in scenarios
  data?: any;
  error?: string;
  /** Structured AdCP error forwarded from the transport layer. Mirrors `TaskResultFailure.adcpError`. */
  adcp_error?: import('../core/ConversationTypes').AdcpErrorInfo;
  /**
   * HTTP status of the transport response behind a failed call, when the
   * transport reported one. Mirrors `TaskResultFailure.httpStatus`.
   */
  http_status?: number;
  /**
   * Internal: which MCP extraction path produced `data`. Set by the response
   * unwrapper and the raw MCP probe so the storyboard runner can surface it
   * in its output contract. Consumers outside the runner should treat this
   * as implementation detail — it's NOT part of the public `AdCPResponse`.
   */
  _extraction_path?: 'structured_content' | 'text_fallback' | 'error' | 'none';
}

// Logger interface for library use
export interface Logger {
  info: (context: object, message: string) => void;
  error: (context: object, message: string) => void;
  warn: (context: object, message: string) => void;
  debug: (context: object, message: string) => void;
}
